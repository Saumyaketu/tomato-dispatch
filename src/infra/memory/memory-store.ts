import {
  LEGAL_TRANSITIONS,
  type Assignment,
  type DispatchOffer,
  type GeoPoint,
  type IdempotencyRecord,
  type Order,
  type OrderStatus,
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

/**
 * Simple async mutex keyed by resource name.
 * Used with canonical lock ordering (order -> rider -> offer) to match
 * PostgreSQL SELECT ... FOR UPDATE row-lock semantics without deadlocks.
 */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async withLocks<T>(keys: string[], fn: () => Promise<T> | T): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    const releases: Array<() => void> = [];

    for (const key of sorted) {
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.tails.set(key, next);
      await prev;
      releases.push(() => {
        release();
        if (this.tails.get(key) === next) {
          this.tails.delete(key);
        }
      });
    }

    try {
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
      }
    }
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryDataStore implements IDataStore {
  private readonly mutex = new KeyedMutex();
  private readonly users = new Map<string, User>();
  private readonly usersByEmail = new Map<string, string>();
  private readonly restaurants = new Map<string, Restaurant>();
  private readonly riders = new Map<string, Rider>();
  private readonly orders = new Map<string, Order>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly offers = new Map<string, DispatchOffer>();
  private readonly offersByOrder = new Map<string, Set<string>>();
  private readonly offersByRider = new Map<string, Set<string>>();
  private readonly assignments = new Map<string, Assignment>();
  private readonly activeAssignmentByOrder = new Map<string, string>(); // enforces UNIQUE (order_id) WHERE ACTIVE
  private readonly paymentEvents = new Map<string, PaymentEvent>();
  private readonly paymentEventsByOrder = new Map<string, Set<string>>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  // --- Users ---
  async createUser(user: User): Promise<User> {
    const emailKey = user.email.toLowerCase();
    return this.mutex.withLocks([`email:${emailKey}`], () => {
      if (this.usersByEmail.has(emailKey)) {
        throw new Error('DUPLICATE_EMAIL');
      }
      const copy = clone(user);
      this.users.set(copy.id, copy);
      this.usersByEmail.set(emailKey, copy.id);
      return clone(copy);
    });
  }

  async getUserById(id: string): Promise<User | null> {
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const id = this.usersByEmail.get(email.toLowerCase());
    if (!id) return null;
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  // --- Restaurants ---
  async createRestaurant(restaurant: Restaurant): Promise<Restaurant> {
    const copy = clone(restaurant);
    this.restaurants.set(copy.id, copy);
    return clone(copy);
  }

  async getRestaurantById(id: string): Promise<Restaurant | null> {
    const r = this.restaurants.get(id);
    return r ? clone(r) : null;
  }

  async getRestaurantByOwnerUserId(userId: string): Promise<Restaurant | null> {
    for (const r of this.restaurants.values()) {
      if (r.owner_user_id === userId) return clone(r);
    }
    return null;
  }

  async listRestaurants(): Promise<Restaurant[]> {
    return [...this.restaurants.values()].map(clone);
  }

  // --- Riders ---
  async createRider(rider: Rider): Promise<Rider> {
    const copy = clone(rider);
    this.riders.set(copy.id, copy);
    return clone(copy);
  }

  async getRiderById(id: string): Promise<Rider | null> {
    const r = this.riders.get(id);
    return r ? clone(r) : null;
  }

  async getRiderByUserId(userId: string): Promise<Rider | null> {
    for (const r of this.riders.values()) {
      if (r.user_id === userId) return clone(r);
    }
    return null;
  }

  async listRiders(): Promise<Rider[]> {
    return [...this.riders.values()].map(clone);
  }

  async updateRiderPing(
    riderId: string,
    point: GeoPoint,
    nowMs: number,
    nowIso: string
  ): Promise<{ rider: Rider; wasOffline: boolean } | null> {
    return this.mutex.withLocks([`rider:${riderId}`], () => {
      const rider = this.riders.get(riderId);
      if (!rider) return null;
      const wasOffline = !rider.online;
      rider.last_location = { lat: point.lat, lng: point.lng };
      rider.last_ping_at = nowIso;
      rider.last_ping_ms = nowMs;
      rider.online = true;
      return { rider: clone(rider), wasOffline };
    });
  }

  async markRidersOffline(riderIds: string[], cutoffMs?: number): Promise<string[]> {
    const changed: string[] = [];
    for (const riderId of riderIds) {
      await this.mutex.withLocks([`rider:${riderId}`], () => {
        const rider = this.riders.get(riderId);
        if (!rider || !rider.online) return;
        if (
          cutoffMs !== undefined &&
          rider.last_ping_ms !== null &&
          rider.last_ping_ms > cutoffMs
        ) {
          return;
        }
        rider.online = false;
        changed.push(riderId);
      });
    }
    return changed;
  }

  // --- Orders ---
  async createOrderIdempotent(params: {
    order: Order;
    scope: string;
    key: string;
    requestHash: string;
  }): Promise<CreateOrderIdempotentResult> {
    const idemId = `${params.scope}::${params.key}`;
    return this.mutex.withLocks([`idem:${idemId}`], () => {
      const existing = this.idempotency.get(idemId);
      if (existing) {
        if (existing.request_hash !== params.requestHash) {
          const order = this.orders.get(existing.order_id)!;
          return { order: clone(order), replayed: true, conflict: true };
        }
        const order = this.orders.get(existing.order_id)!;
        return { order: clone(order), replayed: true, conflict: false };
      }

      const orderCopy = clone(params.order);
      this.orders.set(orderCopy.id, orderCopy);
      this.idempotency.set(idemId, {
        scope: params.scope,
        key: params.key,
        request_hash: params.requestHash,
        order_id: orderCopy.id,
        status_code: 201,
        created_at: orderCopy.created_at,
      });
      return { order: clone(orderCopy), replayed: false, conflict: false };
    });
  }

  async getIdempotencyRecord(scope: string, key: string): Promise<IdempotencyRecord | null> {
    const rec = this.idempotency.get(`${scope}::${key}`);
    return rec ? clone(rec) : null;
  }

  async getOrderById(id: string): Promise<Order | null> {
    const o = this.orders.get(id);
    return o ? clone(o) : null;
  }

  async listOrders(filter?: {
    customer_id?: string;
    restaurant_id?: string;
    rider_id?: string;
    statuses?: OrderStatus[];
  }): Promise<Order[]> {
    const statusSet = filter?.statuses ? new Set(filter.statuses) : null;
    const out: Order[] = [];
    for (const o of this.orders.values()) {
      if (filter?.customer_id && o.customer_id !== filter.customer_id) continue;
      if (filter?.restaurant_id && o.restaurant_id !== filter.restaurant_id) continue;
      if (filter?.rider_id && o.rider_id !== filter.rider_id) continue;
      if (statusSet && !statusSet.has(o.status)) continue;
      out.push(clone(o));
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async updateOrderEta(
    orderId: string,
    etaSeconds: number,
    distanceRemainingKm: number
  ): Promise<Order | null> {
    return this.mutex.withLocks([`order:${orderId}`], () => {
      const order = this.orders.get(orderId);
      if (!order || (order.status !== 'READY' && order.status !== 'PICKED_UP')) {
        return null;
      }
      order.eta_seconds = etaSeconds;
      order.distance_remaining_km = distanceRemainingKm;
      order.updated_at = new Date().toISOString();
      return clone(order);
    });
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
    for (;;) {
      const currentOrder = this.orders.get(params.orderId);
      if (!currentOrder) {
        return { ok: false, code: 'ORDER_NOT_FOUND', message: `Order ${params.orderId} not found` };
      }

      const expectedRiderId = currentOrder.rider_id;
      const locks = [`order:${params.orderId}`];
      if (expectedRiderId) locks.push(`rider:${expectedRiderId}`);

      const outcome = await this.mutex.withLocks(locks, (): {
        retry: boolean;
        result?: TransitionOrderResult | TransitionOrderFailure;
      } => {
        const order = this.orders.get(params.orderId);
        if (!order) {
          return {
            retry: false,
            result: {
              ok: false,
              code: 'ORDER_NOT_FOUND',
              message: `Order ${params.orderId} not found`,
            },
          };
        }
        // Re-acquire with the updated rider lock if rider_id changed while waiting.
        if (order.rider_id !== expectedRiderId) {
          return { retry: true };
        }

        const allowed = LEGAL_TRANSITIONS[order.status];
        if (!allowed.includes(params.targetStatus)) {
          return {
            retry: false,
            result: {
              ok: false,
              code: 'INVALID_STATE_TRANSITION',
              message: `Cannot transition order from ${order.status} to ${params.targetStatus}`,
              details: { from: order.status, to: params.targetStatus, allowed },
            },
          };
        }

        if (
          params.targetStatus === 'ACCEPTED' &&
          (params.requirePaidForAccept ?? true) &&
          order.payment_status !== 'PAID'
        ) {
          return {
            retry: false,
            result: {
              ok: false,
              code: 'PAYMENT_REQUIRED',
              message: 'Order cannot be accepted before payment succeeds',
              details: { payment_status: order.payment_status },
            },
          };
        }

        if (
          (params.targetStatus === 'PICKED_UP' || params.targetStatus === 'DELIVERED') &&
          !order.rider_id
        ) {
          return {
            retry: false,
            result: {
              ok: false,
              code: 'RIDER_NOT_ASSIGNED',
              message: `Cannot mark order ${params.targetStatus} without an assigned rider`,
            },
          };
        }

        const prevStatus = order.status;
        order.status = params.targetStatus;
        order.updated_at = params.nowIso;
        order.status_history.push({
          from: prevStatus,
          to: params.targetStatus,
          actor_id: params.actorId,
          actor_role: params.actorRole,
          ...(params.reason ? { reason: params.reason } : {}),
          at: params.nowIso,
        });

        let releasedRiderId: string | null = null;
        const cancelledOfferIds: string[] = [];

        if (params.targetStatus === 'ACCEPTED') order.accepted_at = params.nowIso;
        if (params.targetStatus === 'READY') order.ready_at = params.nowIso;
        if (params.targetStatus === 'PICKED_UP') order.picked_up_at = params.nowIso;

        if (params.targetStatus === 'DELIVERED') {
          order.delivered_at = params.nowIso;
          order.eta_seconds = 0;
          order.distance_remaining_km = 0;
          releasedRiderId = this.releaseActiveAssignment(order, 'COMPLETED', params.nowIso);
        }

        if (params.targetStatus === 'CANCELLED') {
          order.cancelled_at = params.nowIso;
          order.cancellation_reason = params.reason ?? null;
          order.eta_seconds = null;
          releasedRiderId = this.releaseActiveAssignment(order, 'CANCELLED', params.nowIso);

          const orderOfferIds = this.offersByOrder.get(order.id);
          if (orderOfferIds) {
            for (const oid of orderOfferIds) {
              const off = this.offers.get(oid);
              if (off && off.status === 'PENDING') {
                off.status = 'CANCELLED';
                off.responded_at = params.nowIso;
                cancelledOfferIds.push(oid);
              }
            }
          }
        }

        return {
          retry: false,
          result: {
            ok: true,
            order: clone(order),
            releasedRiderId,
            cancelledOfferIds,
          },
        };
      });

      if (!outcome.retry && outcome.result) {
        return outcome.result;
      }
    }
  }

  private releaseActiveAssignment(
    order: Order,
    endStatus: 'COMPLETED' | 'CANCELLED',
    nowIso: string
  ): string | null {
    const assignmentId = this.activeAssignmentByOrder.get(order.id);
    if (!assignmentId) return null;
    const assignment = this.assignments.get(assignmentId);
    if (assignment && assignment.status === 'ACTIVE') {
      assignment.status = endStatus;
      assignment.ended_at = nowIso;
      this.activeAssignmentByOrder.delete(order.id);
      const rider = this.riders.get(assignment.rider_id);
      if (rider && rider.active_load > 0) {
        rider.active_load -= 1;
      }
      return assignment.rider_id;
    }
    return null;
  }

  // --- Offers & Dispatch ---
  async createOffer(offer: DispatchOffer): Promise<DispatchOffer> {
    const copy = clone(offer);
    this.offers.set(copy.id, copy);
    if (!this.offersByOrder.has(copy.order_id)) this.offersByOrder.set(copy.order_id, new Set());
    this.offersByOrder.get(copy.order_id)!.add(copy.id);
    if (!this.offersByRider.has(copy.rider_id)) this.offersByRider.set(copy.rider_id, new Set());
    this.offersByRider.get(copy.rider_id)!.add(copy.id);
    return clone(copy);
  }

  async getOfferById(offerId: string): Promise<DispatchOffer | null> {
    const o = this.offers.get(offerId);
    return o ? clone(o) : null;
  }

  async listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]> {
    const ids = this.offersByRider.get(riderId);
    if (!ids) return [];
    const out: DispatchOffer[] = [];
    for (const id of ids) {
      const off = this.offers.get(id);
      if (off && off.status === 'PENDING' && off.expires_at_ms > nowMs) {
        out.push(clone(off));
      }
    }
    return out.sort((a, b) => a.expires_at_ms - b.expires_at_ms);
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const ids = this.offersByOrder.get(orderId);
    if (!ids) return [];
    const out: DispatchOffer[] = [];
    for (const id of ids) {
      const off = this.offers.get(id);
      if (off) out.push(clone(off));
    }
    return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]> {
    const out: DispatchOffer[] = [];
    for (const off of this.offers.values()) {
      if (off.status === 'PENDING' && off.expires_at_ms <= nowMs) {
        out.push(clone(off));
      }
    }
    return out;
  }

  async expireOfferAtomic(offerId: string, nowIso: string): Promise<DispatchOffer | null> {
    const initial = this.offers.get(offerId);
    if (!initial) return null;
    return this.mutex.withLocks([`order:${initial.order_id}`, `offer:${offerId}`], () => {
      const off = this.offers.get(offerId);
      if (!off || off.status !== 'PENDING') return null;
      off.status = 'EXPIRED';
      off.responded_at = nowIso;
      return clone(off);
    });
  }

  async hasPendingOfferForOrder(orderId: string, nowMs: number): Promise<boolean> {
    const ids = this.offersByOrder.get(orderId);
    if (!ids) return false;
    for (const id of ids) {
      const off = this.offers.get(id);
      if (off && off.status === 'PENDING' && off.expires_at_ms > nowMs) return true;
    }
    return false;
  }

  async listPendingOfferOrderIds(orderIds: string[], nowMs: number): Promise<Set<string>> {
    const out = new Set<string>();
    for (const orderId of orderIds) {
      const ids = this.offersByOrder.get(orderId);
      if (!ids) continue;
      for (const id of ids) {
        const off = this.offers.get(id);
        if (off && off.status === 'PENDING' && off.expires_at_ms > nowMs) {
          out.add(orderId);
          break;
        }
      }
    }
    return out;
  }

  async getRiderDispatchCandidates(
    riderIds: string[],
    nowMs: number
  ): Promise<Map<string, RiderDispatchCandidate>> {
    const out = new Map<string, RiderDispatchCandidate>();
    if (riderIds.length === 0) return out;

    const neededRiderIds = new Set<string>();
    for (const riderId of riderIds) {
      const r = this.riders.get(riderId);
      if (!r || !r.online || r.active_load >= r.capacity) continue;
      neededRiderIds.add(riderId);
      const offerIds = this.offersByRider.get(riderId);
      const pendingOfferIds: string[] = [];
      if (offerIds) {
        for (const oid of offerIds) {
          const off = this.offers.get(oid);
          if (off && off.status === 'PENDING' && off.expires_at_ms > nowMs) {
            pendingOfferIds.push(oid);
          }
        }
      }
      out.set(riderId, {
        rider: clone(r),
        pendingOfferIds,
        activeOrders: [],
      });
    }

    if (neededRiderIds.size > 0) {
      for (const o of this.orders.values()) {
        if (
          o.rider_id &&
          neededRiderIds.has(o.rider_id) &&
          (o.status === 'READY' || o.status === 'PICKED_UP')
        ) {
          const entry = out.get(o.rider_id);
          if (entry) entry.activeOrders.push(clone(o));
        }
      }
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
    const initialOffer = this.offers.get(params.offerId);
    if (!initialOffer) {
      return { ok: false, reason: 'OFFER_NOT_FOUND' };
    }
    if (initialOffer.rider_id !== params.riderId) {
      return { ok: false, reason: 'WRONG_RIDER', offer: clone(initialOffer) };
    }

    // Canonical lock order: order -> rider -> offer (deadlock-free)
    return this.mutex.withLocks(
      [`order:${initialOffer.order_id}`, `rider:${params.riderId}`, `offer:${params.offerId}`],
      () => {
        const offer = this.offers.get(params.offerId);
        if (!offer) return { ok: false, reason: 'OFFER_NOT_FOUND' };
        if (offer.rider_id !== params.riderId) {
          return { ok: false, reason: 'WRONG_RIDER', offer: clone(offer) };
        }
        if (offer.status !== 'PENDING') {
          return { ok: false, reason: 'OFFER_NOT_PENDING', offer: clone(offer) };
        }
        if (params.nowMs > offer.expires_at_ms) {
          // Enforce hard timeout under lock even if sweeper hasn't ticked yet.
          offer.status = 'EXPIRED';
          offer.responded_at = params.nowIso;
          return { ok: false, reason: 'OFFER_EXPIRED', offer: clone(offer), expiredNow: true };
        }

        const order = this.orders.get(offer.order_id);
        if (!order) return { ok: false, reason: 'ORDER_NOT_FOUND', offer: clone(offer) };
        if (order.status !== 'READY') {
          offer.status = 'CANCELLED';
          offer.responded_at = params.nowIso;
          return { ok: false, reason: 'ORDER_NOT_READY', offer: clone(offer), order: clone(order) };
        }
        if (order.rider_id !== null || this.activeAssignmentByOrder.has(order.id)) {
          offer.status = 'CANCELLED';
          offer.responded_at = params.nowIso;
          return {
            ok: false,
            reason: 'ORDER_ALREADY_ASSIGNED',
            offer: clone(offer),
            order: clone(order),
          };
        }

        const rider = this.riders.get(params.riderId);
        if (!rider) return { ok: false, reason: 'RIDER_NOT_FOUND', offer: clone(offer) };
        if (!rider.online) {
          return { ok: false, reason: 'RIDER_OFFLINE', offer: clone(offer), rider: clone(rider) };
        }
        if (rider.active_load >= rider.capacity) {
          return {
            ok: false,
            reason: 'RIDER_AT_CAPACITY',
            offer: clone(offer),
            rider: clone(rider),
          };
        }

        // All invariants satisfied — commit atomically.
        let effectiveBatchId = offer.batch_id;
        if (offer.is_batched && offer.batch_id) {
          for (const a of this.assignments.values()) {
            if (a.rider_id === rider.id && a.status === 'ACTIVE' && a.batch_id) {
              effectiveBatchId = a.batch_id;
              break;
            }
          }
          for (const a of this.assignments.values()) {
            if (a.rider_id === rider.id && a.status === 'ACTIVE' && a.batch_id === null) {
              a.batch_id = effectiveBatchId;
              const existingOrder = this.orders.get(a.order_id);
              if (existingOrder && existingOrder.batch_id === null) {
                existingOrder.batch_id = effectiveBatchId;
                existingOrder.updated_at = params.nowIso;
              }
            }
          }
        }

        offer.status = 'ACCEPTED';
        offer.responded_at = params.nowIso;
        offer.batch_id = effectiveBatchId;

        const cancelledSiblingOfferIds: string[] = [];
        const orderOfferIds = this.offersByOrder.get(order.id);
        if (orderOfferIds) {
          for (const oid of orderOfferIds) {
            if (oid === offer.id) continue;
            const sibling = this.offers.get(oid);
            if (sibling && sibling.status === 'PENDING') {
              sibling.status = 'CANCELLED';
              sibling.responded_at = params.nowIso;
              cancelledSiblingOfferIds.push(oid);
            }
          }
        }

        const assignment: Assignment = {
          id: generateId(),
          order_id: order.id,
          rider_id: rider.id,
          offer_id: offer.id,
          batch_id: effectiveBatchId,
          status: 'ACTIVE',
          assigned_at: params.nowIso,
          ended_at: null,
        };
        this.assignments.set(assignment.id, assignment);
        this.activeAssignmentByOrder.set(order.id, assignment.id);

        order.rider_id = rider.id;
        order.assigned_at = params.nowIso;
        order.batch_id = effectiveBatchId;
        order.eta_seconds = params.etaSeconds;
        order.distance_remaining_km = params.distanceRemainingKm;
        order.updated_at = params.nowIso;

        rider.active_load += 1;

        return {
          ok: true,
          order: clone(order),
          rider: clone(rider),
          offer: clone(offer),
          assignment: clone(assignment),
          cancelledSiblingOfferIds,
        };
      }
    );
  }

  async rejectOfferAtomic(params: {
    offerId: string;
    riderId: string;
    nowMs: number;
    nowIso: string;
  }): Promise<RejectOfferResult> {
    const initial = this.offers.get(params.offerId);
    if (!initial) return { ok: false, reason: 'OFFER_NOT_FOUND' };
    if (initial.rider_id !== params.riderId) {
      return { ok: false, reason: 'WRONG_RIDER', offer: clone(initial) };
    }
    return this.mutex.withLocks([`order:${initial.order_id}`, `offer:${params.offerId}`], () => {
      const offer = this.offers.get(params.offerId);
      if (!offer) return { ok: false, reason: 'OFFER_NOT_FOUND' };
      if (offer.rider_id !== params.riderId) {
        return { ok: false, reason: 'WRONG_RIDER', offer: clone(offer) };
      }
      if (offer.status !== 'PENDING') {
        return { ok: false, reason: 'OFFER_NOT_PENDING', offer: clone(offer) };
      }
      if (params.nowMs > offer.expires_at_ms) {
        offer.status = 'EXPIRED';
        offer.responded_at = params.nowIso;
        return { ok: false, reason: 'OFFER_EXPIRED', offer: clone(offer) };
      }
      offer.status = 'REJECTED';
      offer.responded_at = params.nowIso;
      const order = this.orders.get(offer.order_id)!;
      return { ok: true, offer: clone(offer), order: clone(order) };
    });
  }

  // --- Assignments ---
  async listActiveAssignmentsForRider(riderId: string): Promise<Assignment[]> {
    const out: Assignment[] = [];
    for (const a of this.assignments.values()) {
      if (a.rider_id === riderId && a.status === 'ACTIVE') out.push(clone(a));
    }
    return out;
  }

  async listActiveAssignmentsForOrder(orderId: string): Promise<Assignment[]> {
    const out: Assignment[] = [];
    for (const a of this.assignments.values()) {
      if (a.order_id === orderId && a.status === 'ACTIVE') out.push(clone(a));
    }
    return out;
  }

  async listAllAssignments(): Promise<Assignment[]> {
    return [...this.assignments.values()].map(clone);
  }

  // --- Payments ---
  async recordPaymentEventAtomic(params: {
    event: PaymentEvent;
    newPaymentStatus: PaymentStatus;
    nowIso: string;
  }): Promise<RecordPaymentResult> {
    return this.mutex.withLocks([`pay:${params.event.id}`, `order:${params.event.order_id}`], () => {
      const existing = this.paymentEvents.get(params.event.id);
      if (existing) {
        const order = this.orders.get(existing.order_id) ?? null;
        return { duplicate: true, event: clone(existing), order: order ? clone(order) : null };
      }

      const order = this.orders.get(params.event.order_id);
      if (!order) {
        return { duplicate: false, event: clone(params.event), order: null };
      }

      // Amount check (1 cent tolerance for floating-point payloads)
      if (params.newPaymentStatus === 'PAID' && Math.abs(order.total - params.event.amount) > 0.01) {
        return {
          duplicate: false,
          event: clone(params.event),
          order: clone(order),
          amountMismatch: true,
          expectedAmount: order.total,
        };
      }

      const eventCopy = clone(params.event);
      this.paymentEvents.set(eventCopy.id, eventCopy);
      if (!this.paymentEventsByOrder.has(order.id)) {
        this.paymentEventsByOrder.set(order.id, new Set());
      }
      this.paymentEventsByOrder.get(order.id)!.add(eventCopy.id);

      // Don't downgrade an already PAID order if a late failure webhook arrives
      if (order.payment_status !== 'PAID') {
        order.payment_status = params.newPaymentStatus;
        if (params.newPaymentStatus === 'PAID') {
          order.paid_at = params.nowIso;
        }
        order.updated_at = params.nowIso;
      }

      return { duplicate: false, event: clone(eventCopy), order: clone(order) };
    });
  }

  async listPaymentEventsForOrder(orderId: string): Promise<PaymentEvent[]> {
    const ids = this.paymentEventsByOrder.get(orderId);
    if (!ids) return [];
    const out: PaymentEvent[] = [];
    for (const id of ids) {
      const ev = this.paymentEvents.get(id);
      if (ev) out.push(clone(ev));
    }
    return out.sort((a, b) => a.processed_at.localeCompare(b.processed_at));
  }

  async getStats() {
    let openReadyUnassigned = 0;
    for (const o of this.orders.values()) {
      if (o.status === 'READY' && o.rider_id === null) openReadyUnassigned++;
    }

    let onlineRiders = 0;
    let availableSlots = 0;
    let capacityOverflow = 0;
    for (const r of this.riders.values()) {
      if (r.online) {
        onlineRiders++;
        availableSlots += Math.max(0, r.capacity - r.active_load);
      }
      if (r.active_load > r.capacity) capacityOverflow++;
    }

    const activeCountByOrder = new Map<string, number>();
    let activeAssignments = 0;
    for (const a of this.assignments.values()) {
      if (a.status === 'ACTIVE') {
        activeAssignments++;
        activeCountByOrder.set(a.order_id, (activeCountByOrder.get(a.order_id) ?? 0) + 1);
      }
    }
    let doubleAssigned = 0;
    for (const c of activeCountByOrder.values()) {
      if (c > 1) doubleAssigned++;
    }

    return {
      total_orders: this.orders.size,
      open_ready_unassigned: openReadyUnassigned,
      active_assignments: activeAssignments,
      online_riders: onlineRiders,
      available_rider_slots: availableSlots,
      double_assigned_orders: doubleAssigned,
      capacity_overflow_riders: capacityOverflow,
    };
  }
}
