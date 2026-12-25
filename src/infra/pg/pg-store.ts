import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Pool, type PoolClient } from 'pg';
import {
  LEGAL_TRANSITIONS,
  type Assignment,
  type DispatchOffer,
  type GeoPoint,
  type IdempotencyRecord,
  type Order,
  type OrderItem,
  type OrderStatus,
  type OrderStatusEvent,
  type PaymentEvent,
  type PaymentStatus,
  type Restaurant,
  type Rider,
  type Role,
  type User,
} from '../../types/domain.js';
import { generateId } from '../../utils/crypto.js';
import type {
  AcceptOfferResult,
  CreateOrderIdempotentResult,
  IDataStore,
  RecordPaymentResult,
  RejectOfferResult,
  RiderDispatchCandidate,
  TransitionOrderFailure,
  TransitionOrderResult,
} from '../interfaces.js';

const { Pool: PgPool } = pg;

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toIsoOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return toIso(v);
}

function mapUser(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name),
    role: r.role as Role,
    password_hash: String(r.password_hash),
    created_at: toIso(r.created_at),
  };
}

function mapRestaurant(r: Record<string, unknown>): Restaurant {
  return {
    id: String(r.id),
    owner_user_id: String(r.owner_user_id),
    name: String(r.name),
    location: { lat: Number(r.lat), lng: Number(r.lng) },
    ...(r.address ? { address: String(r.address) } : {}),
    created_at: toIso(r.created_at),
  };
}

function mapRider(r: Record<string, unknown>): Rider {
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    name: String(r.name),
    capacity: Number(r.capacity),
    active_load: Number(r.active_load),
    online: Boolean(r.online),
    last_location:
      r.last_lat !== null && r.last_lng !== null
        ? { lat: Number(r.last_lat), lng: Number(r.last_lng) }
        : null,
    last_ping_at: toIsoOrNull(r.last_ping_at),
    last_ping_ms: r.last_ping_ms !== null && r.last_ping_ms !== undefined ? Number(r.last_ping_ms) : null,
    created_at: toIso(r.created_at),
  };
}

function mapOrder(r: Record<string, unknown>): Order {
  return {
    id: String(r.id),
    customer_id: String(r.customer_id),
    restaurant_id: String(r.restaurant_id),
    rider_id: r.rider_id ? String(r.rider_id) : null,
    status: r.status as OrderStatus,
    payment_status: r.payment_status as PaymentStatus,
    items: (r.items as OrderItem[]) ?? [],
    subtotal: Number(r.subtotal),
    surge_fee: Number(r.surge_fee),
    surge_multiplier: Number(r.surge_multiplier),
    total: Number(r.total),
    pickup_location: { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) },
    dropoff_location: { lat: Number(r.dropoff_lat), lng: Number(r.dropoff_lng) },
    ...(r.delivery_address ? { delivery_address: String(r.delivery_address) } : {}),
    batch_id: r.batch_id ? String(r.batch_id) : null,
    eta_seconds: r.eta_seconds !== null && r.eta_seconds !== undefined ? Number(r.eta_seconds) : null,
    distance_remaining_km:
      r.distance_remaining_km !== null && r.distance_remaining_km !== undefined
        ? Number(r.distance_remaining_km)
        : null,
    idempotency_key: r.idempotency_key ? String(r.idempotency_key) : null,
    idempotency_hash: r.idempotency_hash ? String(r.idempotency_hash) : null,
    placed_at: toIso(r.placed_at),
    paid_at: toIsoOrNull(r.paid_at),
    accepted_at: toIsoOrNull(r.accepted_at),
    ready_at: toIsoOrNull(r.ready_at),
    assigned_at: toIsoOrNull(r.assigned_at),
    picked_up_at: toIsoOrNull(r.picked_up_at),
    delivered_at: toIsoOrNull(r.delivered_at),
    cancelled_at: toIsoOrNull(r.cancelled_at),
    cancellation_reason: r.cancellation_reason ? String(r.cancellation_reason) : null,
    status_history: (r.status_history as OrderStatusEvent[]) ?? [],
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapOffer(r: Record<string, unknown>): DispatchOffer {
  return {
    id: String(r.id),
    order_id: String(r.order_id),
    rider_id: String(r.rider_id),
    status: r.status as DispatchOffer['status'],
    distance_km: Number(r.distance_km),
    score: Number(r.score),
    is_batched: Boolean(r.is_batched),
    batch_id: r.batch_id ? String(r.batch_id) : null,
    expires_at: toIso(r.expires_at),
    expires_at_ms: Number(r.expires_at_ms),
    responded_at: toIsoOrNull(r.responded_at),
    created_at: toIso(r.created_at),
  };
}

function mapAssignment(r: Record<string, unknown>): Assignment {
  return {
    id: String(r.id),
    order_id: String(r.order_id),
    rider_id: String(r.rider_id),
    offer_id: String(r.offer_id),
    batch_id: r.batch_id ? String(r.batch_id) : null,
    status: r.status as Assignment['status'],
    assigned_at: toIso(r.assigned_at),
    ended_at: toIsoOrNull(r.ended_at),
  };
}

function mapPaymentEvent(r: Record<string, unknown>): PaymentEvent {
  return {
    id: String(r.id),
    order_id: String(r.order_id),
    event_type: String(r.event_type),
    amount: Number(r.amount),
    signature_timestamp: Number(r.signature_timestamp),
    raw_payload: String(r.raw_payload),
    processed_at: toIso(r.processed_at),
  };
}

export class PostgresDataStore implements IDataStore {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new PgPool({
      connectionString: databaseUrl,
      max: 25,
      idleTimeoutMillis: 30_000,
    });
  }

  async init(): Promise<void> {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const schemaPath = path.join(dir, 'schema.sql');
    const sql = await fs.readFile(schemaPath, 'utf8');
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // --- Users ---
  async createUser(user: User): Promise<User> {
    try {
      const res = await this.pool.query(
        `INSERT INTO users (id, email, name, role, password_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [user.id, user.email.toLowerCase(), user.name, user.role, user.password_hash, user.created_at]
      );
      return mapUser(res.rows[0]);
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw new Error('DUPLICATE_EMAIL');
      }
      throw err;
    }
  }

  async getUserById(id: string): Promise<User | null> {
    const res = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const res = await this.pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  // --- Restaurants ---
  async createRestaurant(restaurant: Restaurant): Promise<Restaurant> {
    const res = await this.pool.query(
      `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, address, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        restaurant.id,
        restaurant.owner_user_id,
        restaurant.name,
        restaurant.location.lat,
        restaurant.location.lng,
        restaurant.address ?? null,
        restaurant.created_at,
      ]
    );
    return mapRestaurant(res.rows[0]);
  }

  async getRestaurantById(id: string): Promise<Restaurant | null> {
    const res = await this.pool.query('SELECT * FROM restaurants WHERE id = $1', [id]);
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async getRestaurantByOwnerUserId(userId: string): Promise<Restaurant | null> {
    const res = await this.pool.query(
      'SELECT * FROM restaurants WHERE owner_user_id = $1 LIMIT 1',
      [userId]
    );
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async listRestaurants(): Promise<Restaurant[]> {
    const res = await this.pool.query('SELECT * FROM restaurants ORDER BY created_at DESC');
    return res.rows.map(mapRestaurant);
  }

  // --- Riders ---
  async createRider(rider: Rider): Promise<Rider> {
    const res = await this.pool.query(
      `INSERT INTO riders (id, user_id, name, capacity, active_load, online, last_lat, last_lng, last_ping_at, last_ping_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        rider.id,
        rider.user_id,
        rider.name,
        rider.capacity,
        rider.active_load,
        rider.online,
        rider.last_location?.lat ?? null,
        rider.last_location?.lng ?? null,
        rider.last_ping_at,
        rider.last_ping_ms,
        rider.created_at,
      ]
    );
    return mapRider(res.rows[0]);
  }

  async getRiderById(id: string): Promise<Rider | null> {
    const res = await this.pool.query('SELECT * FROM riders WHERE id = $1', [id]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async getRiderByUserId(userId: string): Promise<Rider | null> {
    const res = await this.pool.query('SELECT * FROM riders WHERE user_id = $1 LIMIT 1', [userId]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async listRiders(): Promise<Rider[]> {
    const res = await this.pool.query('SELECT * FROM riders ORDER BY created_at DESC');
    return res.rows.map(mapRider);
  }

  async updateRiderPing(
    riderId: string,
    point: GeoPoint,
    nowMs: number,
    nowIso: string
  ): Promise<{ rider: Rider; wasOffline: boolean } | null> {
    const res = await this.pool.query(
      `WITH prev AS (
         SELECT online FROM riders WHERE id = $1
       )
       UPDATE riders
       SET last_lat = $2, last_lng = $3, last_ping_at = $4, last_ping_ms = $5, online = TRUE
       WHERE id = $1
       RETURNING *, COALESCE((SELECT NOT online FROM prev), FALSE) AS was_offline`,
      [riderId, point.lat, point.lng, nowIso, nowMs]
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0] as Record<string, unknown>;
    return {
      rider: mapRider(row),
      wasOffline: Boolean(row.was_offline),
    };
  }

  async markRidersOffline(riderIds: string[], cutoffMs?: number): Promise<string[]> {
    if (riderIds.length === 0) return [];
    const res =
      cutoffMs !== undefined
        ? await this.pool.query(
            `UPDATE riders SET online = FALSE
             WHERE id = ANY($1::text[])
               AND online = TRUE
               AND (last_ping_ms IS NULL OR last_ping_ms <= $2)
             RETURNING id`,
            [riderIds, cutoffMs]
          )
        : await this.pool.query(
            `UPDATE riders SET online = FALSE
             WHERE id = ANY($1::text[]) AND online = TRUE
             RETURNING id`,
            [riderIds]
          );
    return res.rows.map((r) => String(r.id));
  }

  // --- Orders ---
  async createOrderIdempotent(params: {
    order: Order;
    scope: string;
    key: string;
    requestHash: string;
  }): Promise<CreateOrderIdempotentResult> {
    return this.withTx(async (client) => {
      // Advisory transaction lock serializes concurrent identical idempotency keys.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `${params.scope}::${params.key}`,
      ]);

      const existing = await client.query(
        `SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2`,
        [params.scope, params.key]
      );
      if (existing.rows[0]) {
        const row = existing.rows[0];
        const ordRes = await client.query('SELECT * FROM orders WHERE id = $1', [row.order_id]);
        return {
          order: mapOrder(ordRes.rows[0]),
          replayed: true,
          conflict: String(row.request_hash) !== params.requestHash,
        };
      }

      const o = params.order;
      const inserted = await client.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          items, subtotal, surge_fee, surge_multiplier, total,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, delivery_address,
          batch_id, eta_seconds, distance_remaining_km,
          idempotency_key, idempotency_hash,
          placed_at, status_history, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7::jsonb, $8, $9, $10, $11,
          $12, $13, $14, $15, $16,
          $17, $18, $19,
          $20, $21,
          $22, $23::jsonb, $24, $25
        ) RETURNING *`,
        [
          o.id,
          o.customer_id,
          o.restaurant_id,
          o.rider_id,
          o.status,
          o.payment_status,
          JSON.stringify(o.items),
          o.subtotal,
          o.surge_fee,
          o.surge_multiplier,
          o.total,
          o.pickup_location.lat,
          o.pickup_location.lng,
          o.dropoff_location.lat,
          o.dropoff_location.lng,
          o.delivery_address ?? null,
          o.batch_id,
          o.eta_seconds,
          o.distance_remaining_km,
          params.key,
          params.requestHash,
          o.placed_at,
          JSON.stringify(o.status_history),
          o.created_at,
          o.updated_at,
        ]
      );

      await client.query(
        `INSERT INTO idempotency_keys (scope, key, request_hash, order_id, status_code, created_at)
         VALUES ($1, $2, $3, $4, 201, $5)`,
        [params.scope, params.key, params.requestHash, o.id, o.created_at]
      );

      return { order: mapOrder(inserted.rows[0]), replayed: false, conflict: false };
    });
  }

  async getIdempotencyRecord(scope: string, key: string): Promise<IdempotencyRecord | null> {
    const res = await this.pool.query(
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [scope, key]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      scope: String(r.scope),
      key: String(r.key),
      request_hash: String(r.request_hash),
      order_id: String(r.order_id),
      status_code: Number(r.status_code),
      created_at: toIso(r.created_at),
    };
  }

  async getOrderById(id: string): Promise<Order | null> {
    const res = await this.pool.query('SELECT * FROM orders WHERE id = $1', [id]);
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async listOrders(filter?: {
    customer_id?: string;
    restaurant_id?: string;
    rider_id?: string;
    statuses?: OrderStatus[];
  }): Promise<Order[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    if (filter?.customer_id) {
      vals.push(filter.customer_id);
      conds.push(`customer_id = $${vals.length}`);
    }
    if (filter?.restaurant_id) {
      vals.push(filter.restaurant_id);
      conds.push(`restaurant_id = $${vals.length}`);
    }
    if (filter?.rider_id) {
      vals.push(filter.rider_id);
      conds.push(`rider_id = $${vals.length}`);
    }
    if (filter?.statuses && filter.statuses.length > 0) {
      vals.push(filter.statuses);
      conds.push(`status = ANY($${vals.length}::text[])`);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const res = await this.pool.query(`SELECT * FROM orders ${where} ORDER BY created_at DESC`, vals);
    return res.rows.map(mapOrder);
  }

  async updateOrderEta(
    orderId: string,
    etaSeconds: number,
    distanceRemainingKm: number
  ): Promise<Order | null> {
    const res = await this.pool.query(
      `UPDATE orders SET eta_seconds = $2, distance_remaining_km = $3, updated_at = NOW()
       WHERE id = $1 AND status IN ('READY', 'PICKED_UP')
       RETURNING *`,
      [orderId, etaSeconds, distanceRemainingKm]
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async transitionOrderStatusAtomic(params: {
    orderId: string;
    targetStatus: OrderStatus;
    actorId: string;
    actorRole: Role | 'system';
    reason?: string;
    nowIso: string;
    requirePaidForAccept?: boolean;
  }): Promise<TransitionOrderResult | TransitionOrderFailure> {
    return this.withTx(async (client) => {
      const ordRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        params.orderId,
      ]);
      if (!ordRes.rows[0]) {
        return { ok: false, code: 'ORDER_NOT_FOUND', message: `Order ${params.orderId} not found` };
      }

      const order = mapOrder(ordRes.rows[0]);
      const allowed = LEGAL_TRANSITIONS[order.status];
      if (!allowed.includes(params.targetStatus)) {
        return {
          ok: false,
          code: 'INVALID_STATE_TRANSITION',
          message: `Cannot transition order from ${order.status} to ${params.targetStatus}`,
          details: { from: order.status, to: params.targetStatus, allowed },
        };
      }

      if (
        params.targetStatus === 'ACCEPTED' &&
        (params.requirePaidForAccept ?? true) &&
        order.payment_status !== 'PAID'
      ) {
        return {
          ok: false,
          code: 'PAYMENT_REQUIRED',
          message: 'Order cannot be accepted before payment succeeds',
          details: { payment_status: order.payment_status },
        };
      }

      if (
        (params.targetStatus === 'PICKED_UP' || params.targetStatus === 'DELIVERED') &&
        !order.rider_id
      ) {
        return {
          ok: false,
          code: 'RIDER_NOT_ASSIGNED',
          message: `Cannot mark order ${params.targetStatus} without an assigned rider`,
        };
      }

      const history: OrderStatusEvent[] = [
        ...order.status_history,
        {
          from: order.status,
          to: params.targetStatus,
          actor_id: params.actorId,
          actor_role: params.actorRole,
          ...(params.reason ? { reason: params.reason } : {}),
          at: params.nowIso,
        },
      ];

      let releasedRiderId: string | null = null;
      let cancelledOfferIds: string[] = [];

      if (params.targetStatus === 'DELIVERED' || params.targetStatus === 'CANCELLED') {
        const endStatus = params.targetStatus === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED';
        const asgRes = await client.query(
          `UPDATE assignments SET status = $2, ended_at = $3
           WHERE order_id = $1 AND status = 'ACTIVE' RETURNING rider_id`,
          [order.id, endStatus, params.nowIso]
        );
        if (asgRes.rows[0]) {
          releasedRiderId = String(asgRes.rows[0].rider_id);
          await client.query(
            `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
            [releasedRiderId]
          );
        }

        if (params.targetStatus === 'CANCELLED') {
          const canRes = await client.query(
            `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $2
             WHERE order_id = $1 AND status = 'PENDING' RETURNING id`,
            [order.id, params.nowIso]
          );
          cancelledOfferIds = canRes.rows.map((r) => String(r.id));
        }
      }

      const setCols = ['status = $2', 'status_history = $3::jsonb', 'updated_at = $4'];
      const vals: unknown[] = [order.id, params.targetStatus, JSON.stringify(history), params.nowIso];

      if (params.targetStatus === 'ACCEPTED') {
        vals.push(params.nowIso);
        setCols.push(`accepted_at = $${vals.length}`);
      } else if (params.targetStatus === 'READY') {
        vals.push(params.nowIso);
        setCols.push(`ready_at = $${vals.length}`);
      } else if (params.targetStatus === 'PICKED_UP') {
        vals.push(params.nowIso);
        setCols.push(`picked_up_at = $${vals.length}`);
      } else if (params.targetStatus === 'DELIVERED') {
        vals.push(params.nowIso);
        setCols.push(`delivered_at = $${vals.length}`, 'eta_seconds = 0', 'distance_remaining_km = 0');
      } else if (params.targetStatus === 'CANCELLED') {
        vals.push(params.nowIso, params.reason ?? null);
        setCols.push(
          `cancelled_at = $${vals.length - 1}`,
          `cancellation_reason = $${vals.length}`,
          'eta_seconds = NULL'
        );
      }

      const updated = await client.query(
        `UPDATE orders SET ${setCols.join(', ')} WHERE id = $1 RETURNING *`,
        vals
      );

      return {
        ok: true,
        order: mapOrder(updated.rows[0]),
        releasedRiderId,
        cancelledOfferIds,
      };
    });
  }

  // --- Offers & Dispatch ---
  async createOffer(offer: DispatchOffer): Promise<DispatchOffer> {
    const res = await this.pool.query(
      `INSERT INTO dispatch_offers (
        id, order_id, rider_id, status, distance_km, score,
        is_batched, batch_id, expires_at, expires_at_ms, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        offer.id,
        offer.order_id,
        offer.rider_id,
        offer.status,
        offer.distance_km,
        offer.score,
        offer.is_batched,
        offer.batch_id,
        offer.expires_at,
        offer.expires_at_ms,
        offer.created_at,
      ]
    );
    return mapOffer(res.rows[0]);
  }

  async getOfferById(offerId: string): Promise<DispatchOffer | null> {
    const res = await this.pool.query('SELECT * FROM dispatch_offers WHERE id = $1', [offerId]);
    return res.rows[0] ? mapOffer(res.rows[0]) : null;
  }

  async listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at_ms > $2
       ORDER BY expires_at_ms ASC`,
      [riderId, nowMs]
    );
    return res.rows.map(mapOffer);
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY created_at ASC',
      [orderId]
    );
    return res.rows.map(mapOffer);
  }

  async listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at_ms <= $1`,
      [nowMs]
    );
    return res.rows.map(mapOffer);
  }

  async expireOfferAtomic(offerId: string, nowIso: string): Promise<DispatchOffer | null> {
    const res = await this.pool.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $2
       WHERE id = $1 AND status = 'PENDING' RETURNING *`,
      [offerId, nowIso]
    );
    return res.rows[0] ? mapOffer(res.rows[0]) : null;
  }

  async hasPendingOfferForOrder(orderId: string, nowMs: number): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at_ms > $2 LIMIT 1`,
      [orderId, nowMs]
    );
    return res.rowCount !== null && res.rowCount > 0;
  }

  async listPendingOfferOrderIds(orderIds: string[], nowMs: number): Promise<Set<string>> {
    if (orderIds.length === 0) return new Set();
    const res = await this.pool.query(
      `SELECT DISTINCT order_id FROM dispatch_offers
       WHERE order_id = ANY($1::text[]) AND status = 'PENDING' AND expires_at_ms > $2`,
      [orderIds, nowMs]
    );
    return new Set(res.rows.map((r) => String(r.order_id)));
  }

  async getRiderDispatchCandidates(
    riderIds: string[],
    nowMs: number
  ): Promise<Map<string, RiderDispatchCandidate>> {
    const out = new Map<string, RiderDispatchCandidate>();
    if (riderIds.length === 0) return out;

    const [ridersRes, offersRes, ordersRes] = await Promise.all([
      this.pool.query(
        `SELECT * FROM riders
         WHERE id = ANY($1::text[]) AND online = TRUE AND active_load < capacity`,
        [riderIds]
      ),
      this.pool.query(
        `SELECT id, rider_id FROM dispatch_offers
         WHERE rider_id = ANY($1::text[]) AND status = 'PENDING' AND expires_at_ms > $2`,
        [riderIds, nowMs]
      ),
      this.pool.query(
        `SELECT * FROM orders
         WHERE rider_id = ANY($1::text[]) AND status IN ('READY', 'PICKED_UP')`,
        [riderIds]
      ),
    ]);

    const pendingByRider = new Map<string, string[]>();
    for (const row of offersRes.rows) {
      const rid = String(row.rider_id);
      let list = pendingByRider.get(rid);
      if (!list) {
        list = [];
        pendingByRider.set(rid, list);
      }
      list.push(String(row.id));
    }

    const activeOrdersByRider = new Map<string, Order[]>();
    for (const row of ordersRes.rows) {
      const ord = mapOrder(row);
      if (!ord.rider_id) continue;
      let list = activeOrdersByRider.get(ord.rider_id);
      if (!list) {
        list = [];
        activeOrdersByRider.set(ord.rider_id, list);
      }
      list.push(ord);
    }

    for (const row of ridersRes.rows) {
      const rider = mapRider(row);
      out.set(rider.id, {
        rider,
        pendingOfferIds: pendingByRider.get(rider.id) ?? [],
        activeOrders: activeOrdersByRider.get(rider.id) ?? [],
      });
    }

    return out;
  }

  async acceptOfferAtomic(params: {
    offerId: string;
    riderId: string;
    nowMs: number;
    nowIso: string;
    etaSeconds: number;
    distanceRemainingKm: number;
  }): Promise<AcceptOfferResult> {
    return this.withTx(async (client) => {
      const lookup = await client.query('SELECT * FROM dispatch_offers WHERE id = $1', [
        params.offerId,
      ]);
      if (!lookup.rows[0]) return { ok: false, reason: 'OFFER_NOT_FOUND' };
      const orderId = String(lookup.rows[0].order_id);
      if (String(lookup.rows[0].rider_id) !== params.riderId) {
        return { ok: false, reason: 'WRONG_RIDER', offer: mapOffer(lookup.rows[0]) };
      }

      // Canonical lock order: order -> rider -> offer
      const ordRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const ridRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [
        params.riderId,
      ]);
      const offRes = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [
        params.offerId,
      ]);

      if (!offRes.rows[0]) return { ok: false, reason: 'OFFER_NOT_FOUND' };
      const offer = mapOffer(offRes.rows[0]);
      if (offer.rider_id !== params.riderId) return { ok: false, reason: 'WRONG_RIDER', offer };
      if (offer.status !== 'PENDING') return { ok: false, reason: 'OFFER_NOT_PENDING', offer };
      if (params.nowMs > offer.expires_at_ms) {
        const exp = await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $2 WHERE id = $1 RETURNING *`,
          [offer.id, params.nowIso]
        );
        return { ok: false, reason: 'OFFER_EXPIRED', offer: mapOffer(exp.rows[0]), expiredNow: true };
      }

      if (!ordRes.rows[0]) return { ok: false, reason: 'ORDER_NOT_FOUND', offer };
      const order = mapOrder(ordRes.rows[0]);
      if (order.status !== 'READY') {
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $2 WHERE id = $1`,
          [offer.id, params.nowIso]
        );
        return { ok: false, reason: 'ORDER_NOT_READY', offer, order };
      }
      if (order.rider_id !== null) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $2 WHERE id = $1`,
          [offer.id, params.nowIso]
        );
        return { ok: false, reason: 'ORDER_ALREADY_ASSIGNED', offer, order };
      }

      if (!ridRes.rows[0]) return { ok: false, reason: 'RIDER_NOT_FOUND', offer };
      const rider = mapRider(ridRes.rows[0]);
      if (!rider.online) return { ok: false, reason: 'RIDER_OFFLINE', offer, rider };
      if (rider.active_load >= rider.capacity) {
        return { ok: false, reason: 'RIDER_AT_CAPACITY', offer, rider };
      }

      let effectiveBatchId = offer.batch_id;
      if (offer.is_batched && offer.batch_id) {
        const existingBatchRes = await client.query(
          `SELECT batch_id FROM assignments
           WHERE rider_id = $1 AND status = 'ACTIVE' AND batch_id IS NOT NULL
           LIMIT 1`,
          [rider.id]
        );
        if (existingBatchRes.rows[0]?.batch_id) {
          effectiveBatchId = String(existingBatchRes.rows[0].batch_id);
        }
        await client.query(
          `UPDATE assignments SET batch_id = $2
           WHERE rider_id = $1 AND status = 'ACTIVE' AND batch_id IS NULL`,
          [rider.id, effectiveBatchId]
        );
        await client.query(
          `UPDATE orders SET batch_id = $2, updated_at = $3
           WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP') AND batch_id IS NULL`,
          [rider.id, effectiveBatchId, params.nowIso]
        );
      }

      const accOff = await client.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = $2, batch_id = $3
         WHERE id = $1 RETURNING *`,
        [offer.id, params.nowIso, effectiveBatchId]
      );
      const sibRes = await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = $3
         WHERE order_id = $1 AND id <> $2 AND status = 'PENDING' RETURNING id`,
        [order.id, offer.id, params.nowIso]
      );

      // Unique partial index uq_assignments_active_order guarantees zero double assignment.
      const asgRes = await client.query(
        `INSERT INTO assignments (id, order_id, rider_id, offer_id, batch_id, status, assigned_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) RETURNING *`,
        [generateId(), order.id, rider.id, offer.id, effectiveBatchId, params.nowIso]
      );

      const updOrd = await client.query(
        `UPDATE orders
         SET rider_id = $2, assigned_at = $3, batch_id = $4,
             eta_seconds = $5, distance_remaining_km = $6, updated_at = $3
         WHERE id = $1 RETURNING *`,
        [order.id, rider.id, params.nowIso, effectiveBatchId, params.etaSeconds, params.distanceRemainingKm]
      );

      // CHECK (active_load <= capacity) guarantees zero capacity overflow.
      const updRid = await client.query(
        `UPDATE riders SET active_load = active_load + 1 WHERE id = $1 RETURNING *`,
        [rider.id]
      );

      return {
        ok: true,
        order: mapOrder(updOrd.rows[0]),
        rider: mapRider(updRid.rows[0]),
        offer: mapOffer(accOff.rows[0]),
        assignment: mapAssignment(asgRes.rows[0]),
        cancelledSiblingOfferIds: sibRes.rows.map((r) => String(r.id)),
      };
    });
  }

  async rejectOfferAtomic(params: {
    offerId: string;
    riderId: string;
    nowMs: number;
    nowIso: string;
  }): Promise<RejectOfferResult> {
    return this.withTx(async (client) => {
      const offRes = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [
        params.offerId,
      ]);
      if (!offRes.rows[0]) return { ok: false, reason: 'OFFER_NOT_FOUND' };
      const offer = mapOffer(offRes.rows[0]);
      if (offer.rider_id !== params.riderId) return { ok: false, reason: 'WRONG_RIDER', offer };
      if (offer.status !== 'PENDING') return { ok: false, reason: 'OFFER_NOT_PENDING', offer };
      if (params.nowMs > offer.expires_at_ms) {
        const exp = await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $2 WHERE id = $1 RETURNING *`,
          [offer.id, params.nowIso]
        );
        return { ok: false, reason: 'OFFER_EXPIRED', offer: mapOffer(exp.rows[0]) };
      }

      const rej = await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = $2 WHERE id = $1 RETURNING *`,
        [offer.id, params.nowIso]
      );
      const ordRes = await client.query('SELECT * FROM orders WHERE id = $1', [offer.order_id]);
      return { ok: true, offer: mapOffer(rej.rows[0]), order: mapOrder(ordRes.rows[0]) };
    });
  }

  // --- Assignments ---
  async listActiveAssignmentsForRider(riderId: string): Promise<Assignment[]> {
    const res = await this.pool.query(
      `SELECT * FROM assignments WHERE rider_id = $1 AND status = 'ACTIVE'`,
      [riderId]
    );
    return res.rows.map(mapAssignment);
  }

  async listActiveAssignmentsForOrder(orderId: string): Promise<Assignment[]> {
    const res = await this.pool.query(
      `SELECT * FROM assignments WHERE order_id = $1 AND status = 'ACTIVE'`,
      [orderId]
    );
    return res.rows.map(mapAssignment);
  }

  async listAllAssignments(): Promise<Assignment[]> {
    const res = await this.pool.query('SELECT * FROM assignments ORDER BY assigned_at DESC');
    return res.rows.map(mapAssignment);
  }

  // --- Payments ---
  async recordPaymentEventAtomic(params: {
    event: PaymentEvent;
    newPaymentStatus: PaymentStatus;
    nowIso: string;
  }): Promise<RecordPaymentResult> {
    return this.withTx(async (client) => {
      const existing = await client.query('SELECT * FROM payment_events WHERE id = $1', [
        params.event.id,
      ]);
      if (existing.rows[0]) {
        const ordRes = await client.query('SELECT * FROM orders WHERE id = $1', [
          existing.rows[0].order_id,
        ]);
        return {
          duplicate: true,
          event: mapPaymentEvent(existing.rows[0]),
          order: ordRes.rows[0] ? mapOrder(ordRes.rows[0]) : null,
        };
      }

      const ordRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        params.event.order_id,
      ]);
      if (!ordRes.rows[0]) {
        return { duplicate: false, event: params.event, order: null };
      }

      const order = mapOrder(ordRes.rows[0]);
      if (params.newPaymentStatus === 'PAID' && Math.abs(order.total - params.event.amount) > 0.01) {
        return {
          duplicate: false,
          event: params.event,
          order,
          amountMismatch: true,
          expectedAmount: order.total,
        };
      }

      const evRes = await client.query(
        `INSERT INTO payment_events (id, order_id, event_type, amount, signature_timestamp, raw_payload, processed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          params.event.id,
          params.event.order_id,
          params.event.event_type,
          params.event.amount,
          params.event.signature_timestamp,
          params.event.raw_payload,
          params.nowIso,
        ]
      );

      let finalOrder = order;
      if (order.payment_status !== 'PAID') {
        const updOrd = await client.query(
          `UPDATE orders
           SET payment_status = $2,
               paid_at = CASE WHEN $2 = 'PAID' THEN $3 ELSE paid_at END,
               updated_at = $3
           WHERE id = $1 RETURNING *`,
          [order.id, params.newPaymentStatus, params.nowIso]
        );
        finalOrder = mapOrder(updOrd.rows[0]);
      }

      return { duplicate: false, event: mapPaymentEvent(evRes.rows[0]), order: finalOrder };
    });
  }

  async listPaymentEventsForOrder(orderId: string): Promise<PaymentEvent[]> {
    const res = await this.pool.query(
      'SELECT * FROM payment_events WHERE order_id = $1 ORDER BY processed_at ASC',
      [orderId]
    );
    return res.rows.map(mapPaymentEvent);
  }

  async getStats() {
    const res = await this.pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM orders) AS total_orders,
        (SELECT COUNT(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS open_ready_unassigned,
        (SELECT COUNT(*)::int FROM assignments WHERE status = 'ACTIVE') AS active_assignments,
        (SELECT COUNT(*)::int FROM riders WHERE online = TRUE) AS online_riders,
        (SELECT COALESCE(SUM(GREATEST(0, capacity - active_load)), 0)::int FROM riders WHERE online = TRUE) AS available_rider_slots,
        (SELECT COUNT(*)::int FROM (SELECT order_id FROM assignments WHERE status = 'ACTIVE' GROUP BY order_id HAVING COUNT(*) > 1) t) AS double_assigned_orders,
        (SELECT COUNT(*)::int FROM riders WHERE active_load > capacity) AS capacity_overflow_riders
    `);
    return res.rows[0];
  }
}
