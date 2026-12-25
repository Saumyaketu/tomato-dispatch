import type {
  Assignment,
  DispatchJob,
  DispatchOffer,
  GeoPoint,
  IdempotencyRecord,
  Order,
  OrderStatus,
  PaymentEvent,
  PaymentStatus,
  Restaurant,
  Rider,
  RiderLocationSnapshot,
  Role,
  TrackingEvent,
  User,
} from '../types/domain.js';

export type AcceptOfferFailureReason =
  | 'OFFER_NOT_FOUND'
  | 'WRONG_RIDER'
  | 'OFFER_NOT_PENDING'
  | 'OFFER_EXPIRED'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_READY'
  | 'ORDER_ALREADY_ASSIGNED'
  | 'RIDER_NOT_FOUND'
  | 'RIDER_OFFLINE'
  | 'RIDER_AT_CAPACITY';

export type AcceptOfferResult =
  | {
      ok: true;
      order: Order;
      rider: Rider;
      offer: DispatchOffer;
      assignment: Assignment;
      cancelledSiblingOfferIds: string[];
    }
  | {
      ok: false;
      reason: AcceptOfferFailureReason;
      offer?: DispatchOffer;
      order?: Order;
      rider?: Rider;
      expiredNow?: boolean;
    };

export type RejectOfferResult =
  | { ok: true; offer: DispatchOffer; order: Order }
  | {
      ok: false;
      reason: 'OFFER_NOT_FOUND' | 'WRONG_RIDER' | 'OFFER_NOT_PENDING' | 'OFFER_EXPIRED';
      offer?: DispatchOffer;
    };

export interface CreateOrderIdempotentResult {
  order: Order;
  replayed: boolean;
  conflict?: boolean;
}

export interface TransitionOrderResult {
  ok: true;
  order: Order;
  releasedRiderId: string | null;
  cancelledOfferIds: string[];
}

export interface TransitionOrderFailure {
  ok: false;
  code:
    | 'ORDER_NOT_FOUND'
    | 'INVALID_STATE_TRANSITION'
    | 'PAYMENT_REQUIRED'
    | 'RIDER_NOT_ASSIGNED'
    | 'FORBIDDEN';
  message: string;
  details?: Record<string, unknown>;
}

export interface RecordPaymentResult {
  duplicate: boolean;
  event: PaymentEvent;
  order: Order | null;
  amountMismatch?: boolean;
  expectedAmount?: number;
}

export interface RiderDispatchCandidate {
  rider: Rider;
  pendingOfferIds: string[];
  activeOrders: Order[];
}

export interface IDataStore {
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(user: User): Promise<User>;
  getUserById(id: string): Promise<User | null>;
  getUserByEmail(email: string): Promise<User | null>;

  // Restaurants
  createRestaurant(restaurant: Restaurant): Promise<Restaurant>;
  getRestaurantById(id: string): Promise<Restaurant | null>;
  getRestaurantByOwnerUserId(userId: string): Promise<Restaurant | null>;
  listRestaurants(): Promise<Restaurant[]>;

  // Riders
  createRider(rider: Rider): Promise<Rider>;
  getRiderById(id: string): Promise<Rider | null>;
  getRiderByUserId(userId: string): Promise<Rider | null>;
  listRiders(): Promise<Rider[]>;
  updateRiderPing(
    riderId: string,
    point: GeoPoint,
    nowMs: number,
    nowIso: string
  ): Promise<{ rider: Rider; wasOffline: boolean } | null>;
  markRidersOffline(riderIds: string[], cutoffMs?: number): Promise<string[]>;

  // Orders
  createOrderIdempotent(params: {
    order: Order;
    scope: string;
    key: string;
    requestHash: string;
  }): Promise<CreateOrderIdempotentResult>;
  getOrderById(id: string): Promise<Order | null>;
  listOrders(filter?: {
    customer_id?: string;
    restaurant_id?: string;
    rider_id?: string;
    statuses?: OrderStatus[];
  }): Promise<Order[]>;
  updateOrderEta(orderId: string, etaSeconds: number, distanceRemainingKm: number): Promise<Order | null>;
  transitionOrderStatusAtomic(params: {
    orderId: string;
    targetStatus: OrderStatus;
    actorId: string;
    actorRole: Role | 'system';
    reason?: string;
    nowIso: string;
    requirePaidForAccept?: boolean;
  }): Promise<TransitionOrderResult | TransitionOrderFailure>;

  // Offers & Dispatch
  createOffer(offer: DispatchOffer): Promise<DispatchOffer>;
  getOfferById(offerId: string): Promise<DispatchOffer | null>;
  listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]>;
  listOffersForOrder(orderId: string): Promise<DispatchOffer[]>;
  listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]>;
  expireOfferAtomic(offerId: string, nowIso: string): Promise<DispatchOffer | null>;
  hasPendingOfferForOrder(orderId: string, nowMs: number): Promise<boolean>;
  listPendingOfferOrderIds(orderIds: string[], nowMs: number): Promise<Set<string>>;
  getRiderDispatchCandidates(
    riderIds: string[],
    nowMs: number
  ): Promise<Map<string, RiderDispatchCandidate>>;

  acceptOfferAtomic(params: {
    offerId: string;
    riderId: string;
    nowMs: number;
    nowIso: string;
    etaSeconds: number;
    distanceRemainingKm: number;
  }): Promise<AcceptOfferResult>;

  rejectOfferAtomic(params: {
    offerId: string;
    riderId: string;
    nowMs: number;
    nowIso: string;
  }): Promise<RejectOfferResult>;

  // Assignments
  listActiveAssignmentsForRider(riderId: string): Promise<Assignment[]>;
  listActiveAssignmentsForOrder(orderId: string): Promise<Assignment[]>;
  listAllAssignments(): Promise<Assignment[]>;

  // Payments
  recordPaymentEventAtomic(params: {
    event: PaymentEvent;
    newPaymentStatus: PaymentStatus;
    nowIso: string;
  }): Promise<RecordPaymentResult>;
  listPaymentEventsForOrder(orderId: string): Promise<PaymentEvent[]>;

  // Ops / Stats
  getStats(): Promise<{
    total_orders: number;
    open_ready_unassigned: number;
    active_assignments: number;
    online_riders: number;
    available_rider_slots: number;
    double_assigned_orders: number;
    capacity_overflow_riders: number;
  }>;
  getIdempotencyRecord(scope: string, key: string): Promise<IdempotencyRecord | null>;
}

export interface NearestRiderCandidate {
  rider_id: string;
  distance_km: number;
  location: RiderLocationSnapshot;
}

export interface ILocationStore {
  init(): Promise<void>;
  close(): Promise<void>;
  upsertRiderLocation(snapshot: RiderLocationSnapshot): Promise<void>;
  getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null>;
  removeRiderFromDispatch(riderId: string): Promise<void>;
  findNearestRiders(center: GeoPoint, radiusKm: number, limit: number): Promise<NearestRiderCandidate[]>;
  findExpiredHeartbeatRiderIds(cutoffMs: number): Promise<string[]>;
  evictExpiredRiders(cutoffMs: number): Promise<string[]>;
  countOnlineRiders(): Promise<number>;
}

export interface IDispatchQueue {
  init(): Promise<void>;
  close(): Promise<void>;
  enqueue(job: DispatchJob): Promise<void>;
  dequeue(timeoutMs: number): Promise<DispatchJob | null>;
  size(): Promise<number>;
}

export interface IPubSub {
  init(): Promise<void>;
  close(): Promise<void>;
  publish(channel: string, event: TrackingEvent): Promise<void>;
  subscribe(channel: string, handler: (event: TrackingEvent) => void): Promise<() => void>;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

export interface IRateLimiter {
  check(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
  close(): Promise<void>;
}

export interface Infrastructure {
  mode: 'memory' | 'postgres-redis';
  store: IDataStore;
  locations: ILocationStore;
  queue: IDispatchQueue;
  pubsub: IPubSub;
  rateLimiter: IRateLimiter;
  close(): Promise<void>;
}
