import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { DelayClassification, DelayCategory, Order } from '../../types/domain.js';

export interface ToolCallTrace {
  name: string;
  arguments: Record<string, unknown>;
  result_summary: string;
  result: Record<string, unknown>;
}

export class SupportTools {
  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig
  ) {}

  async getOrderSnapshot(orderId: string): Promise<ToolCallTrace> {
    const order = await this.infra.store.getOrderById(orderId);
    if (!order) {
      return {
        name: 'get_order_snapshot',
        arguments: { order_id: orderId },
        result_summary: 'Order not found',
        result: { found: false },
      };
    }

    const result = {
      found: true,
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      rider_id: order.rider_id,
      batch_id: order.batch_id,
      eta_seconds: order.eta_seconds,
      distance_remaining_km: order.distance_remaining_km,
      placed_at: order.placed_at,
      paid_at: order.paid_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      cancellation_reason: order.cancellation_reason,
    };

    return {
      name: 'get_order_snapshot',
      arguments: { order_id: orderId },
      result_summary: `status=${order.status}, payment=${order.payment_status}, rider=${order.rider_id ?? 'unassigned'}, eta=${order.eta_seconds ?? 'n/a'}s`,
      result,
    };
  }

  async getDispatchHistory(orderId: string): Promise<ToolCallTrace> {
    const offers = await this.infra.store.listOffersForOrder(orderId);
    const expired = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejected = offers.filter((o) => o.status === 'REJECTED').length;
    const pending = offers.filter((o) => o.status === 'PENDING').length;
    const accepted = offers.filter((o) => o.status === 'ACCEPTED').length;

    const result = {
      total_offers: offers.length,
      pending,
      accepted,
      expired,
      rejected,
      offers: offers.slice(-10).map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        distance_km: o.distance_km,
        is_batched: o.is_batched,
        expires_at: o.expires_at,
      })),
    };

    return {
      name: 'get_dispatch_history',
      arguments: { order_id: orderId },
      result_summary: `offers=${offers.length} (pending=${pending}, accepted=${accepted}, expired=${expired}, rejected=${rejected})`,
      result,
    };
  }

  async getRiderTelemetry(order: Order): Promise<ToolCallTrace> {
    if (!order.rider_id) {
      return {
        name: 'get_rider_telemetry',
        arguments: { order_id: order.id },
        result_summary: 'No rider assigned yet',
        result: { assigned: false },
      };
    }

    const [rider, loc] = await Promise.all([
      this.infra.store.getRiderById(order.rider_id),
      this.infra.locations.getRiderLocation(order.rider_id),
    ]);

    const nowMs = Date.now();
    const pingAgeSec = loc ? Math.round((nowMs - loc.updated_at_ms) / 1000) : null;

    const result = {
      assigned: true,
      rider_id: order.rider_id,
      rider_name: rider?.name ?? 'Unknown',
      online: rider?.online ?? false,
      active_load: rider?.active_load ?? 0,
      capacity: rider?.capacity ?? 0,
      last_location: loc ? { lat: loc.lat, lng: loc.lng } : null,
      speed_kmh: loc?.speed_kmh ?? null,
      ping_age_seconds: pingAgeSec,
      stale_gps: pingAgeSec !== null && pingAgeSec > this.config.riderOfflineSeconds,
    };

    return {
      name: 'get_rider_telemetry',
      arguments: { order_id: order.id, rider_id: order.rider_id },
      result_summary: `online=${result.online}, ping_age=${pingAgeSec ?? 'n/a'}s, load=${result.active_load}/${result.capacity}`,
      result,
    };
  }

  async classifyDelayReason(orderId: string): Promise<{
    classification: DelayClassification;
    trace: ToolCallTrace;
  }> {
    const order = await this.infra.store.getOrderById(orderId);
    if (!order) {
      const classification: DelayClassification = {
        category: 'ON_TRACK',
        confidence: 'low',
        is_delayed: false,
        summary: 'Order was not found in the system.',
        evidence: [`order_id=${orderId} not found`],
      };
      return {
        classification,
        trace: {
          name: 'classify_delay_reason',
          arguments: { order_id: orderId },
          result_summary: 'Order not found',
          result: classification as unknown as Record<string, unknown>,
        },
      };
    }

    const nowMs = Date.now();
    const offers = await this.infra.store.listOffersForOrder(orderId);
    const rider = order.rider_id ? await this.infra.store.getRiderById(order.rider_id) : null;
    const loc = order.rider_id ? await this.infra.locations.getRiderLocation(order.rider_id) : null;

    const expiredOffers = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejectedOffers = offers.filter((o) => o.status === 'REJECTED').length;
    const pingAgeSec = loc ? Math.round((nowMs - loc.updated_at_ms) / 1000) : null;

    const placedAgeSec = Math.round((nowMs - Date.parse(order.placed_at)) / 1000);
    const acceptedAgeSec = order.accepted_at
      ? Math.round((nowMs - Date.parse(order.accepted_at)) / 1000)
      : 0;
    const readyAgeSec = order.ready_at ? Math.round((nowMs - Date.parse(order.ready_at)) / 1000) : 0;
    const prepDurationSec =
      order.accepted_at && order.ready_at
        ? Math.max(0, Math.round((Date.parse(order.ready_at) - Date.parse(order.accepted_at)) / 1000))
        : acceptedAgeSec;
    const deliveryStartIso = order.picked_up_at ?? order.assigned_at;
    const deliveryElapsedSec = deliveryStartIso
      ? Math.max(0, Math.round((nowMs - Date.parse(deliveryStartIso)) / 1000))
      : 0;

    let category: DelayCategory = 'ON_TRACK';
    let confidence: DelayClassification['confidence'] = 'high';
    let isDelayed = false;
    let summary = 'Order is progressing normally.';
    const evidence: string[] = [`status=${order.status}`, `order_age_seconds=${placedAgeSec}`];

    if (order.status === 'DELIVERED') {
      category = 'ORDER_DELIVERED';
      summary = 'Order has already been delivered.';
      if (order.delivered_at) evidence.push(`delivered_at=${order.delivered_at}`);
    } else if (order.status === 'CANCELLED') {
      category = 'ORDER_CANCELLED';
      summary = `Order was cancelled${order.cancellation_reason ? `: ${order.cancellation_reason}` : '.'}`;
      if (order.cancelled_at) evidence.push(`cancelled_at=${order.cancelled_at}`);
    } else if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
      category = 'PAYMENT_PENDING';
      isDelayed = placedAgeSec > 180;
      summary = 'Order is waiting for payment confirmation before the restaurant can accept it.';
      evidence.push(`payment_status=${order.payment_status}`);
    } else if (order.status === 'ACCEPTED' && acceptedAgeSec > this.config.prepDelayThresholdSeconds) {
      category = 'RESTAURANT_PREP_DELAY';
      isDelayed = true;
      summary = `Restaurant preparation has exceeded ${Math.round(this.config.prepDelayThresholdSeconds / 60)} minutes.`;
      evidence.push(`prep_elapsed_seconds=${acceptedAgeSec}`);
    } else if (order.status === 'READY' && !order.rider_id) {
      if (expiredOffers + rejectedOffers >= 1) {
        category = 'DISPATCH_OFFER_TIMEOUTS';
        isDelayed = true;
        summary = `Dispatch is re-offering the order after ${expiredOffers} expired and ${rejectedOffers} rejected rider offer(s).`;
        evidence.push(`expired_offers=${expiredOffers}`, `rejected_offers=${rejectedOffers}`);
      } else if (readyAgeSec > this.config.dispatchDelayThresholdSeconds) {
        category = 'DISPATCH_NO_RIDERS_NEARBY';
        isDelayed = true;
        summary = 'No available rider was found within dispatch radius yet; automatic retries are active.';
        evidence.push(`waiting_for_rider_seconds=${readyAgeSec}`, `total_offers=${offers.length}`);
      } else {
        category = 'ON_TRACK';
        summary = 'Order is ready and dispatch is actively matching the nearest rider.';
        evidence.push(`total_offers=${offers.length}`);
      }
    } else if (order.rider_id) {
      if ((rider && !rider.online) || (pingAgeSec !== null && pingAgeSec > this.config.riderOfflineSeconds)) {
        category = 'RIDER_OFFLINE_OR_STALE_GPS';
        isDelayed = true;
        confidence = 'high';
        summary = 'The assigned rider has gone offline or their GPS heartbeat is stale.';
        evidence.push(`rider_online=${rider?.online ?? false}`, `ping_age_seconds=${pingAgeSec ?? 'unknown'}`);
      } else if (order.batch_id && deliveryElapsedSec > this.config.deliveryDelayThresholdSeconds * 0.7) {
        category = 'RIDER_WAIT_OR_BATCH_DETOUR';
        isDelayed = true;
        confidence = 'medium';
        summary = 'Rider is carrying a batched second order on the same route, which adds stop buffer.';
        evidence.push(
          `batch_id=${order.batch_id}`,
          `delivery_elapsed_seconds=${deliveryElapsedSec}`,
          `rider_load=${rider?.active_load ?? 0}/${rider?.capacity ?? 0}`
        );
      } else if (deliveryElapsedSec > this.config.deliveryDelayThresholdSeconds) {
        category = 'TRAFFIC_OR_LONG_DISTANCE';
        isDelayed = true;
        confidence = 'medium';
        summary = 'Delivery time has exceeded target threshold, likely due to distance or traffic speed.';
        evidence.push(
          `delivery_elapsed_seconds=${deliveryElapsedSec}`,
          `eta_seconds=${order.eta_seconds ?? 'unknown'}`,
          `distance_remaining_km=${order.distance_remaining_km ?? 'unknown'}`
        );
      } else if (prepDurationSec > this.config.prepDelayThresholdSeconds) {
        category = 'RESTAURANT_PREP_DELAY';
        isDelayed = true;
        confidence = 'high';
        summary = `Restaurant preparation took ${Math.round(prepDurationSec / 60)} minutes before rider pickup; rider delivery is now in progress.`;
        evidence.push(
          `prep_elapsed_seconds=${prepDurationSec}`,
          `delivery_elapsed_seconds=${deliveryElapsedSec}`
        );
      }
    }

    const classification: DelayClassification = {
      category,
      confidence,
      is_delayed: isDelayed,
      summary,
      evidence,
    };

    return {
      classification,
      trace: {
        name: 'classify_delay_reason',
        arguments: { order_id: orderId },
        result_summary: `category=${category}, is_delayed=${isDelayed}`,
        result: classification as unknown as Record<string, unknown>,
      },
    };
  }
}
