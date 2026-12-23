import type { Infrastructure } from '../../infra/interfaces.js';
import type { GeoPoint, Order, OrderItem, OrderStatus, RiderLocationSnapshot } from '../../types/domain.js';
import { canonicalJsonHash, generateId } from '../../utils/crypto.js';
import { Errors } from '../../utils/errors.js';
import { jitterLocationNear, round2 } from '../../utils/geo.js';
import type { AuthContext } from '../auth/auth.service.js';
import type { DispatchService } from '../dispatch/dispatch.service.js';
import type { TrackingHub } from '../tracking/tracking.hub.js';

export interface OrderWithLive extends Order {
  rider_location?: RiderLocationSnapshot | null;
}

export class OrderService {
  constructor(
    private readonly infra: Infrastructure,
    private readonly dispatch: DispatchService,
    private readonly tracking: TrackingHub
  ) {}

  async createOrder(params: {
    actor: AuthContext;
    idempotencyKey: string;
    input: {
      restaurant_id: string;
      items?: Array<{
        name?: string;
        item_id?: string;
        quantity?: number;
        qty?: number;
        price?: number;
        unit_price?: number;
      }>;
      total?: number;
      amount?: number;
      dropoff?: GeoPoint;
      delivery_location?: GeoPoint;
      destination?: GeoPoint;
      delivery_address?: string;
      apply_surge?: boolean;
    };
  }): Promise<{ order: Order; replayed: boolean }> {
    const trimmedKey = params.idempotencyKey.trim();
    if (!trimmedKey) {
      throw Errors.badRequest('MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const restaurant = await this.infra.store.getRestaurantById(params.input.restaurant_id);
    if (!restaurant) {
      throw Errors.notFound(
        'RESTAURANT_NOT_FOUND',
        `Restaurant ${params.input.restaurant_id} not found`
      );
    }

    const items: OrderItem[] =
      params.input.items && params.input.items.length > 0
        ? params.input.items.map((raw, idx) => ({
            name: raw.name ?? raw.item_id ?? `Item ${idx + 1}`,
            quantity: raw.quantity ?? raw.qty ?? 1,
            price: round2(raw.price ?? raw.unit_price ?? 0),
          }))
        : [
            {
              name: 'Order Total',
              quantity: 1,
              price: round2(params.input.total ?? params.input.amount ?? 0),
            },
          ];

    const computedSubtotal = round2(
      items.reduce((sum, item) => sum + item.price * item.quantity, 0)
    );
    const subtotal =
      computedSubtotal > 0
        ? computedSubtotal
        : round2(params.input.total ?? params.input.amount ?? 0);

    if (subtotal <= 0) {
      throw Errors.badRequest('INVALID_ORDER_TOTAL', 'Order total must be greater than zero');
    }

    const surge = await this.dispatch.getSurgeSnapshot();
    const surgeFee =
      params.input.apply_surge && surge.surge_active
        ? round2(subtotal * (surge.surge_multiplier - 1))
        : 0;
    const total = round2(subtotal + surgeFee);

    const dropoffLocation =
      params.input.dropoff ??
      params.input.delivery_location ??
      params.input.destination ??
      jitterLocationNear(restaurant.location, 1.5);

    const nowIso = new Date().toISOString();
    const requestHash = canonicalJsonHash({
      restaurant_id: params.input.restaurant_id,
      items,
      total: params.input.total ?? params.input.amount ?? null,
      dropoff: params.input.dropoff ?? params.input.delivery_location ?? params.input.destination ?? null,
      delivery_address: params.input.delivery_address ?? null,
      apply_surge: Boolean(params.input.apply_surge),
    });

    const order: Order = {
      id: generateId(),
      customer_id: params.actor.userId,
      restaurant_id: restaurant.id,
      rider_id: null,
      status: 'PLACED',
      payment_status: 'PENDING',
      items,
      subtotal,
      surge_fee: surgeFee,
      surge_multiplier: surge.surge_multiplier,
      total,
      pickup_location: { ...restaurant.location },
      dropoff_location: { ...dropoffLocation },
      ...(params.input.delivery_address ? { delivery_address: params.input.delivery_address } : {}),
      batch_id: null,
      eta_seconds: null,
      distance_remaining_km: null,
      idempotency_key: trimmedKey,
      idempotency_hash: requestHash,
      placed_at: nowIso,
      paid_at: null,
      accepted_at: null,
      ready_at: null,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancellation_reason: null,
      status_history: [
        {
          from: null,
          to: 'PLACED',
          actor_id: params.actor.userId,
          actor_role: params.actor.role,
          at: nowIso,
        },
      ],
      created_at: nowIso,
      updated_at: nowIso,
    };

    const result = await this.infra.store.createOrderIdempotent({
      order,
      scope: `customer:${params.actor.userId}`,
      key: trimmedKey,
      requestHash,
    });

    if (result.conflict) {
      throw Errors.conflict(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request payload',
        { idempotency_key: trimmedKey }
      );
    }

    if (!result.replayed) {
      await this.tracking.publish(result.order.id, 'order.status', {
        status: result.order.status,
        payment_status: result.order.payment_status,
      });
      await this.tracking.publishToRestaurant(
        result.order.restaurant_id,
        'order.created',
        result.order.id,
        { order: result.order }
      );
    }

    return { order: result.order, replayed: result.replayed };
  }

  canAccessOrder(actor: AuthContext, order: Order): boolean {
    if (actor.role === 'admin') return true;
    if (actor.role === 'customer' && order.customer_id === actor.userId) return true;
    if (actor.role === 'restaurant' && actor.restaurantId === order.restaurant_id) return true;
    if (actor.role === 'rider' && actor.riderId && order.rider_id === actor.riderId) return true;
    return false;
  }

  async getOrderById(actor: AuthContext, orderId: string): Promise<OrderWithLive> {
    const order = await this.infra.store.getOrderById(orderId);
    if (!order) {
      throw Errors.notFound('ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    if (!this.canAccessOrder(actor, order)) {
      throw Errors.forbidden('FORBIDDEN', 'You do not have access to this order');
    }
    const riderLocation = order.rider_id
      ? await this.infra.locations.getRiderLocation(order.rider_id)
      : null;
    return { ...order, rider_location: riderLocation };
  }

  async listRestaurantOrdersForStream(actor: AuthContext, restaurantId: string): Promise<Order[]> {
    const restaurant = await this.infra.store.getRestaurantById(restaurantId);
    if (!restaurant) {
      throw Errors.notFound('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found`);
    }
    if (
      actor.role !== 'admin' &&
      !(actor.role === 'restaurant' && actor.restaurantId === restaurantId)
    ) {
      throw Errors.forbidden('FORBIDDEN', 'You do not have access to this restaurant order stream');
    }
    return this.infra.store.listOrders({ restaurant_id: restaurantId });
  }

  async listOrders(actor: AuthContext): Promise<Order[]> {
    if (actor.role === 'admin') return this.infra.store.listOrders();
    if (actor.role === 'customer') return this.infra.store.listOrders({ customer_id: actor.userId });
    if (actor.role === 'restaurant' && actor.restaurantId) {
      return this.infra.store.listOrders({ restaurant_id: actor.restaurantId });
    }
    if (actor.role === 'rider' && actor.riderId) {
      return this.infra.store.listOrders({ rider_id: actor.riderId });
    }
    return [];
  }

  async transitionStatus(params: {
    actor: AuthContext;
    orderId: string;
    targetStatus: OrderStatus;
    reason?: string;
  }): Promise<Order> {
    const existing = await this.infra.store.getOrderById(params.orderId);
    if (!existing) {
      throw Errors.notFound('ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
    }

    // Role authorization matrix per transition
    const { actor, targetStatus } = params;
    const isAdmin = actor.role === 'admin';
    const isOwnerCustomer = actor.role === 'customer' && existing.customer_id === actor.userId;
    const isOwnerRestaurant =
      actor.role === 'restaurant' && actor.restaurantId === existing.restaurant_id;
    const isAssignedRider =
      actor.role === 'rider' && Boolean(actor.riderId) && existing.rider_id === actor.riderId;

    if (!isAdmin) {
      if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
        if (!isOwnerRestaurant) {
          throw Errors.forbidden(
            'FORBIDDEN',
            `Only the restaurant or admin can mark an order ${targetStatus}`
          );
        }
      } else if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
        if (!isAssignedRider && !(targetStatus === 'PICKED_UP' && isOwnerRestaurant && existing.rider_id)) {
          throw Errors.forbidden(
            'FORBIDDEN',
            `Only the assigned rider or admin can mark an order ${targetStatus}`
          );
        }
      } else if (targetStatus === 'CANCELLED') {
        if (!isOwnerCustomer && !isOwnerRestaurant) {
          throw Errors.forbidden(
            'FORBIDDEN',
            'Only the customer, restaurant, or admin can cancel this order'
          );
        }
      } else {
        throw Errors.forbidden('FORBIDDEN', `Role ${actor.role} cannot transition to ${targetStatus}`);
      }
    }

    const res = await this.infra.store.transitionOrderStatusAtomic({
      orderId: params.orderId,
      targetStatus,
      actorId: actor.userId,
      actorRole: actor.role,
      reason: params.reason,
      nowIso: new Date().toISOString(),
      requirePaidForAccept: true,
    });

    if (!res.ok) {
      if (res.code === 'ORDER_NOT_FOUND') throw Errors.notFound(res.code, res.message);
      if (res.code === 'FORBIDDEN') throw Errors.forbidden(res.code, res.message);
      throw Errors.conflict(res.code, res.message, res.details);
    }

    const updated = res.order;

    // Crucial architectural rule: dispatch runs asynchronously on the queue, NEVER inline in HTTP!
    if (updated.status === 'READY' && !updated.rider_id) {
      await this.dispatch.enqueueOrder(updated.id, 'ORDER_READY', 1, 0);
    } else if (
      (updated.status === 'DELIVERED' || updated.status === 'CANCELLED') &&
      (res.releasedRiderId || res.cancelledOfferIds.length > 0)
    ) {
      await this.dispatch.sweepUnassignedReadyOrders('ORDER_CANCELLED_RECHECK', true);
    }

    const eventName =
      updated.status === 'DELIVERED'
        ? 'order.delivered'
        : updated.status === 'CANCELLED'
          ? 'order.cancelled'
          : 'order.status';

    await this.tracking.publish(updated.id, eventName, {
      status: updated.status,
      payment_status: updated.payment_status,
      rider_id: updated.rider_id,
      eta_seconds: updated.eta_seconds,
      ...(params.reason ? { reason: params.reason } : {}),
    });
    await this.tracking.publishToRestaurant(updated.restaurant_id, eventName, updated.id, {
      status: updated.status,
      payment_status: updated.payment_status,
      rider_id: updated.rider_id,
      eta_seconds: updated.eta_seconds,
      ...(params.reason ? { reason: params.reason } : {}),
      order: updated,
    });

    return updated;
  }
}
