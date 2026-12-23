import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type {
  DispatchJob,
  DispatchOffer,
  Order,
  Rider,
  SurgeSnapshot,
} from '../../types/domain.js';
import { generateId } from '../../utils/crypto.js';
import { Errors } from '../../utils/errors.js';
import {
  calculateEtaSeconds,
  computeBatchDetourKm,
  haversineKm,
  round2,
  round3,
} from '../../utils/geo.js';
import type { TrackingHub } from '../tracking/tracking.hub.js';

interface ScoredCandidate {
  rider: Rider;
  distanceKm: number;
  score: number;
  isBatched: boolean;
  batchId: string | null;
}

export class DispatchService {
  private readonly scheduledRetryUntilMs = new Map<string, number>();

  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig,
    private readonly tracking: TrackingHub
  ) {}

  async getSurgeSnapshot(): Promise<SurgeSnapshot> {
    const stats = await this.infra.store.getStats();
    const demand = stats.open_ready_unassigned;
    const supplySlots = stats.available_rider_slots;
    const ratio = demand / Math.max(supplySlots, 1);
    const surgeActive = demand > 0 && ratio >= this.config.surgeDemandSupplyThreshold;

    let multiplier = 1.0;
    if (surgeActive) {
      multiplier = Math.min(2.0, round2(1.1 + Math.max(0, ratio - this.config.surgeDemandSupplyThreshold) * 0.25));
    }

    return {
      demand_open_orders: demand,
      supply_available_slots: supplySlots,
      supply_online_riders: stats.online_riders,
      demand_supply_ratio: round2(ratio),
      surge_active: surgeActive,
      surge_multiplier: multiplier,
      search_radius_km: surgeActive
        ? this.config.dispatchSurgeRadiusKm
        : this.config.dispatchSearchRadiusKm,
      updated_at: new Date().toISOString(),
    };
  }

  async enqueueOrder(
    orderId: string,
    reason: DispatchJob['reason'],
    attempt = 1,
    delayMs = 0
  ): Promise<void> {
    const nowMs = Date.now();
    if (delayMs > 0) {
      this.scheduledRetryUntilMs.set(orderId, nowMs + delayMs + 500);
    } else {
      this.scheduledRetryUntilMs.delete(orderId);
    }
    await this.infra.queue.enqueue({
      id: generateId(),
      order_id: orderId,
      attempt,
      reason,
      enqueued_at_ms: nowMs,
      available_at_ms: nowMs + delayMs,
    });
  }

  /**
   * Re-enqueues unassigned READY orders that have no active pending offer,
   * preventing orders from staying stranded after retry exhaustion or supply drops.
   */
  async sweepUnassignedReadyOrders(
    reason: DispatchJob['reason'] = 'RETRY_NO_RIDER',
    force = false
  ): Promise<number> {
    const nowMs = Date.now();
    const readyOrders = await this.infra.store.listOrders({ statuses: ['READY'] });
    let enqueued = 0;

    for (const order of readyOrders) {
      if (order.rider_id !== null) {
        this.scheduledRetryUntilMs.delete(order.id);
        continue;
      }
      const hasPending = await this.infra.store.hasPendingOfferForOrder(order.id, nowMs);
      if (hasPending) continue;

      if (!force) {
        const retryUntil = this.scheduledRetryUntilMs.get(order.id) ?? 0;
        if (retryUntil > nowMs) continue;

        const readyAtMs = order.ready_at ? Date.parse(order.ready_at) : 0;
        if (readyAtMs > 0 && nowMs - readyAtMs < 500) continue;
      }

      const attempt = force ? 1 : this.config.dispatchMaxRetryAttempts;
      await this.enqueueOrder(order.id, reason, attempt, 0);
      enqueued++;
    }
    return enqueued;
  }

  /**
   * Executes one queued dispatch job off the HTTP request path.
   * Selects the best available rider within radius considering:
   *   1. Distance to restaurant pickup
   *   2. Active load & pending offers (avoiding flooding one rider)
   *   3. Bonus: 2-order route batching detour check
   *   4. Bonus: Surge-aware radius expansion and aging order priority
   */
  async processDispatchJob(job: DispatchJob): Promise<DispatchOffer | null> {
    this.scheduledRetryUntilMs.delete(job.order_id);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const order = await this.infra.store.getOrderById(job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return null;
    }

    const alreadyPending = await this.infra.store.hasPendingOfferForOrder(order.id, nowMs);
    if (alreadyPending) {
      return null;
    }

    // Never re-offer the same order to a rider who already rejected or timed out.
    const pastOffers = await this.infra.store.listOffersForOrder(order.id);
    const excludedRiderIds = new Set(
      pastOffers
        .filter((o) => o.status === 'REJECTED' || o.status === 'EXPIRED' || o.status === 'PENDING')
        .map((o) => o.rider_id)
    );

    const surge = await this.getSurgeSnapshot();
    const searchRadiusKm = surge.search_radius_km;
    const nearby = await this.infra.locations.findNearestRiders(
      order.pickup_location,
      searchRadiusKm,
      40
    );

    const orderAgeSec = order.ready_at
      ? Math.max(0, (nowMs - Date.parse(order.ready_at)) / 1000)
      : 0;
    const ageBonus = surge.surge_active ? Math.min(1.5, orderAgeSec / 60) : 0;

    const preferred: ScoredCandidate[] = [];
    const fallback: ScoredCandidate[] = [];

    for (const cand of nearby) {
      if (excludedRiderIds.has(cand.rider_id)) continue;
      const rider = await this.infra.store.getRiderById(cand.rider_id);
      if (!rider || !rider.online) continue;
      if (rider.active_load >= rider.capacity) continue;

      const pendingForRider = await this.infra.store.listPendingOffersForRider(rider.id, nowMs);
      const effectiveLoad = rider.active_load + pendingForRider.length;

      let isBatched = false;
      let batchId: string | null = null;
      let score = cand.distance_km - ageBonus;

      if (rider.active_load > 0 && rider.capacity >= 2) {
        const activeOrders = await this.infra.store.listOrders({
          rider_id: rider.id,
          statuses: ['READY', 'PICKED_UP'],
        });
        const existing = activeOrders[0];
        if (!existing) continue;

        const pickupGap = haversineKm(existing.pickup_location, order.pickup_location);
        if (pickupGap > this.config.batchPickupRadiusKm) {
          continue; // Too far apart to batch sensibly.
        }

        const detourKm = computeBatchDetourKm({
          riderLocation: cand.location,
          existingPickup: existing.pickup_location,
          existingDropoff: existing.dropoff_location,
          newPickup: order.pickup_location,
          newDropoff: order.dropoff_location,
        });
        if (detourKm > this.config.batchMaxDetourKm) {
          continue; // Route detour exceeds limit.
        }

        isBatched = true;
        batchId = existing.batch_id ?? generateId();
        // Slight preference bonus when detour is small during surge or high load.
        score = detourKm * (surge.surge_active ? 0.7 : 1.0) + cand.distance_km * 0.5 - ageBonus;
      }

      const scored: ScoredCandidate = {
        rider,
        distanceKm: cand.distance_km,
        score: round3(score),
        isBatched,
        batchId,
      };

      if (effectiveLoad < rider.capacity) {
        preferred.push(scored);
      } else {
        fallback.push(scored);
      }
    }

    const pool = preferred.length > 0 ? preferred : fallback;
    if (pool.length === 0) {
      if (job.attempt < this.config.dispatchMaxRetryAttempts) {
        const retryDelayMs = Math.min(5000, 750 * job.attempt);
        await this.enqueueOrder(order.id, 'RETRY_NO_RIDER', job.attempt + 1, retryDelayMs);
      }
      return null;
    }

    pool.sort((a, b) => a.score - b.score || a.distanceKm - b.distanceKm);
    const chosen = pool[0]!;

    const expiresAtMs = nowMs + this.config.offerTimeoutSeconds * 1000;
    const offer: DispatchOffer = {
      id: generateId(),
      order_id: order.id,
      rider_id: chosen.rider.id,
      status: 'PENDING',
      distance_km: chosen.distanceKm,
      score: chosen.score,
      is_batched: chosen.isBatched,
      batch_id: chosen.batchId,
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_at_ms: expiresAtMs,
      responded_at: null,
      created_at: nowIso,
    };

    await this.infra.store.createOffer(offer);
    await this.tracking.publish(order.id, 'offer.created', {
      offer_id: offer.id,
      rider_id: offer.rider_id,
      distance_km: offer.distance_km,
      is_batched: offer.is_batched,
      expires_at: offer.expires_at,
    });

    return offer;
  }

  async getOffersForRider(riderId: string): Promise<
    Array<{
      offer_id: string;
      order_id: string;
      restaurant_id: string;
      distance_km: number;
      is_batched: boolean;
      batch_id: string | null;
      pickup_location: Order['pickup_location'];
      dropoff_location: Order['dropoff_location'];
      expires_at: string;
      ttl_seconds: number;
    }>
  > {
    const rider = await this.infra.store.getRiderById(riderId);
    if (!rider) {
      throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${riderId} not found`);
    }
    const nowMs = Date.now();
    const offers = await this.infra.store.listPendingOffersForRider(riderId, nowMs);
    const out = [];
    for (const off of offers) {
      const order = await this.infra.store.getOrderById(off.order_id);
      if (!order || order.status !== 'READY' || order.rider_id !== null) continue;
      out.push({
        offer_id: off.id,
        order_id: off.order_id,
        restaurant_id: order.restaurant_id,
        distance_km: off.distance_km,
        is_batched: off.is_batched,
        batch_id: off.batch_id,
        pickup_location: order.pickup_location,
        dropoff_location: order.dropoff_location,
        expires_at: off.expires_at,
        ttl_seconds: Math.max(0, Math.ceil((off.expires_at_ms - nowMs) / 1000)),
      });
    }
    return out;
  }

  async acceptOffer(riderId: string, offerId: string) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const offer = await this.infra.store.getOfferById(offerId);
    if (!offer) {
      throw Errors.notFound('OFFER_NOT_FOUND', `Offer ${offerId} not found`);
    }
    const order = await this.infra.store.getOrderById(offer.order_id);
    if (!order) {
      throw Errors.notFound('ORDER_NOT_FOUND', `Order ${offer.order_id} not found`);
    }

    const loc = await this.infra.locations.getRiderLocation(riderId);
    const toPickupKm = loc ? haversineKm(loc, order.pickup_location) : offer.distance_km;
    const toDropoffKm = haversineKm(order.pickup_location, order.dropoff_location);
    const totalKm = round3(toPickupKm + toDropoffKm);
    const batchBuffer = offer.is_batched ? 180 : 0;
    const etaSeconds = calculateEtaSeconds({
      distanceKm: totalKm,
      speedKmh: loc?.speed_kmh,
      defaultSpeedKmh: this.config.avgRiderSpeedKmh,
      bufferSeconds: 90 + batchBuffer,
    });

    const result = await this.infra.store.acceptOfferAtomic({
      offerId,
      riderId,
      nowMs,
      nowIso,
      etaSeconds,
      distanceRemainingKm: totalKm,
    });

    if (!result.ok) {
      if (result.expiredNow && result.offer) {
        await this.tracking.publish(result.offer.order_id, 'offer.expired', {
          offer_id: result.offer.id,
          rider_id: result.offer.rider_id,
        });
        await this.enqueueOrder(result.offer.order_id, 'OFFER_EXPIRED', 1, 0);
      }

      switch (result.reason) {
        case 'OFFER_NOT_FOUND':
          throw Errors.notFound('OFFER_NOT_FOUND', `Offer ${offerId} not found`);
        case 'WRONG_RIDER':
          throw Errors.forbidden('FORBIDDEN', 'This offer belongs to a different rider');
        case 'OFFER_EXPIRED':
          throw Errors.conflict('OFFER_EXPIRED', 'Offer has expired after the 30-second window');
        case 'OFFER_NOT_PENDING':
          throw Errors.conflict(
            'OFFER_NOT_PENDING',
            `Offer is no longer pending (status: ${result.offer?.status})`
          );
        case 'ORDER_ALREADY_ASSIGNED':
          throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
        case 'ORDER_NOT_READY':
          throw Errors.conflict('ORDER_NOT_READY', `Order is not READY (status: ${result.order?.status})`);
        case 'RIDER_OFFLINE':
          throw Errors.conflict('RIDER_OFFLINE', 'Rider must be online to accept offers');
        case 'RIDER_AT_CAPACITY':
          throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider is already at maximum carrying capacity');
        default:
          throw Errors.conflict(result.reason, `Cannot accept offer: ${result.reason}`);
      }
    }

    await this.tracking.publish(result.order.id, 'rider.assigned', {
      rider_id: result.rider.id,
      rider_name: result.rider.name,
      offer_id: result.offer.id,
      is_batched: result.offer.is_batched,
      batch_id: result.order.batch_id,
      eta_seconds: result.order.eta_seconds,
      distance_remaining_km: result.order.distance_remaining_km,
    });
    await this.tracking.publishToRestaurant(
      result.order.restaurant_id,
      'rider.assigned',
      result.order.id,
      {
        rider_id: result.rider.id,
        rider_name: result.rider.name,
        offer_id: result.offer.id,
        is_batched: result.offer.is_batched,
        batch_id: result.order.batch_id,
        eta_seconds: result.order.eta_seconds,
        distance_remaining_km: result.order.distance_remaining_km,
        order: result.order,
      }
    );

    return {
      offer_id: result.offer.id,
      order_id: result.order.id,
      rider_id: result.rider.id,
      status: 'ACCEPTED' as const,
      is_batched: result.offer.is_batched,
      batch_id: result.order.batch_id,
      assigned_at: result.order.assigned_at,
      eta_seconds: result.order.eta_seconds,
      distance_remaining_km: result.order.distance_remaining_km,
      rider_active_load: result.rider.active_load,
      rider_capacity: result.rider.capacity,
    };
  }

  async rejectOffer(riderId: string, offerId: string) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const result = await this.infra.store.rejectOfferAtomic({
      offerId,
      riderId,
      nowMs,
      nowIso,
    });

    if (!result.ok) {
      if (result.reason === 'OFFER_NOT_FOUND') {
        throw Errors.notFound('OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (result.reason === 'WRONG_RIDER') {
        throw Errors.forbidden('FORBIDDEN', 'This offer belongs to a different rider');
      }
      throw Errors.conflict(result.reason, `Cannot reject offer: ${result.reason}`);
    }

    // Immediately try next nearest rider via async queue.
    await this.enqueueOrder(result.order.id, 'OFFER_REJECTED', 1, 0);

    return {
      offer_id: result.offer.id,
      order_id: result.order.id,
      rider_id: riderId,
      status: 'REJECTED' as const,
    };
  }

  /**
   * Expires timed-out pending offers and re-enqueues unassigned orders for the next rider.
   */
  async sweepExpiredOffers(nowMs = Date.now()): Promise<number> {
    const nowIso = new Date(nowMs).toISOString();
    const expiredCandidates = await this.infra.store.listExpiredPendingOffers(nowMs);
    let expiredCount = 0;

    for (const candidate of expiredCandidates) {
      const expired = await this.infra.store.expireOfferAtomic(candidate.id, nowIso);
      if (!expired) continue;
      expiredCount++;
      await this.tracking.publish(expired.order_id, 'offer.expired', {
        offer_id: expired.id,
        rider_id: expired.rider_id,
      });
      await this.enqueueOrder(expired.order_id, 'OFFER_EXPIRED', 1, 0);
    }
    return expiredCount;
  }
}
