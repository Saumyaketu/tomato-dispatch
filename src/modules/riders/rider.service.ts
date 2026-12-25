import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { Rider, RiderLocationSnapshot } from '../../types/domain.js';
import { Errors } from '../../utils/errors.js';
import {
  calculateEtaSeconds,
  computeBatchRouteDistances,
  type BatchRouteOrderInput,
} from '../../utils/geo.js';
import type { DispatchService } from '../dispatch/dispatch.service.js';
import type { TrackingHub } from '../tracking/tracking.hub.js';

export class RiderService {
  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig,
    private readonly tracking: TrackingHub,
    private readonly dispatch?: DispatchService
  ) {}

  async getRider(riderId: string): Promise<Rider & { location: RiderLocationSnapshot | null }> {
    const rider = await this.infra.store.getRiderById(riderId);
    if (!rider) {
      throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${riderId} not found`);
    }
    const location = await this.infra.locations.getRiderLocation(riderId);
    return { ...rider, location };
  }

  async ingestLocationPing(params: {
    riderId: string;
    lat: number;
    lng: number;
    heading?: number;
    speed_kmh?: number;
    accuracy_m?: number;
  }): Promise<{
    rider_id: string;
    lat: number;
    lng: number;
    online: boolean;
    active_orders: number;
    updated_at: string;
  }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const pingResult = await this.infra.store.updateRiderPing(
      params.riderId,
      { lat: params.lat, lng: params.lng },
      nowMs,
      nowIso
    );
    if (!pingResult) {
      throw Errors.notFound('RIDER_NOT_FOUND', `Rider ${params.riderId} not found`);
    }
    const { rider: updatedRider, wasOffline } = pingResult;

    const snapshot: RiderLocationSnapshot = {
      rider_id: params.riderId,
      lat: params.lat,
      lng: params.lng,
      ...(params.heading !== undefined ? { heading: params.heading } : {}),
      ...(params.speed_kmh !== undefined ? { speed_kmh: params.speed_kmh } : {}),
      ...(params.accuracy_m !== undefined ? { accuracy_m: params.accuracy_m } : {}),
      updated_at: nowIso,
      updated_at_ms: nowMs,
    };

    await this.infra.locations.upsertRiderLocation(snapshot);

    if (wasOffline && this.dispatch) {
      const dispatch = this.dispatch;
      setImmediate(() => {
        void dispatch.sweepUnassignedReadyOrders('RETRY_NO_RIDER', true).catch((err) => {
          console.error('[RiderService] background sweep error:', err);
        });
      });
    }

    // Skip relational order lookups/updates entirely when the rider has no active deliveries.
    const activeOrders =
      updatedRider.active_load > 0
        ? await this.infra.store.listOrders({
            rider_id: params.riderId,
            statuses: ['READY', 'PICKED_UP'],
          })
        : [];

    const routeInputs: BatchRouteOrderInput[] = activeOrders.map((o) => ({
      id: o.id,
      status: o.status as 'READY' | 'PICKED_UP',
      pickup_location: o.pickup_location,
      dropoff_location: o.dropoff_location,
    }));
    const routeDistances = computeBatchRouteDistances(snapshot, routeInputs);
    const isBatchRoute = activeOrders.length > 1;

    for (const order of activeOrders) {
      const phase = order.status === 'READY' ? 'to_pickup' : 'to_dropoff';
      const totalRemainingKm = routeDistances.get(order.id) ?? 0;

      const batchBuffer = isBatchRoute || order.batch_id ? 180 : 0;
      const etaSeconds = calculateEtaSeconds({
        distanceKm: totalRemainingKm,
        speedKmh: params.speed_kmh,
        defaultSpeedKmh: this.config.avgRiderSpeedKmh,
        bufferSeconds: (phase === 'to_pickup' ? 90 : 45) + batchBuffer,
      });

      const updatedOrder = await this.infra.store.updateOrderEta(
        order.id,
        etaSeconds,
        totalRemainingKm
      );
      // Order transitioned to DELIVERED/CANCELLED concurrently; do not emit stale ETA/location.
      if (!updatedOrder) continue;

      await this.tracking.publish(order.id, 'rider.location', {
        rider_id: params.riderId,
        lat: params.lat,
        lng: params.lng,
        heading: params.heading ?? null,
        speed_kmh: params.speed_kmh ?? this.config.avgRiderSpeedKmh,
        phase,
        distance_remaining_km: totalRemainingKm,
        eta_seconds: etaSeconds,
        eta_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
        batch_id: updatedOrder.batch_id,
      });
    }

    return {
      rider_id: params.riderId,
      lat: params.lat,
      lng: params.lng,
      online: true,
      active_orders: activeOrders.length,
      updated_at: nowIso,
    };
  }

  /**
   * Marks riders silent for >= RIDER_OFFLINE_SECONDS (default 60s) offline and removes
   * them from the dispatchable spatial index until their next ping arrives.
   * Both Redis eviction and store update are guarded by cutoffMs so a fresh ping
   * arriving concurrently can never be overwritten as offline.
   */
  async sweepOfflineRiders(nowMs = Date.now()): Promise<string[]> {
    const cutoffMs = nowMs - this.config.riderOfflineSeconds * 1000;
    const expiredIds = await this.infra.locations.evictExpiredRiders(cutoffMs);
    if (expiredIds.length === 0) return [];
    return this.infra.store.markRidersOffline(expiredIds, cutoffMs);
  }
}
