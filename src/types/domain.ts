export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type AssignmentStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';

export type DelayCategory =
  | 'ON_TRACK'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'DISPATCH_NO_RIDERS_NEARBY'
  | 'DISPATCH_OFFER_TIMEOUTS'
  | 'RIDER_OFFLINE_OR_STALE_GPS'
  | 'RIDER_WAIT_OR_BATCH_DETOUR'
  | 'TRAFFIC_OR_LONG_DISTANCE'
  | 'ORDER_CANCELLED'
  | 'ORDER_DELIVERED';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface RiderLocationSnapshot extends GeoPoint {
  rider_id: string;
  heading?: number;
  speed_kmh?: number;
  accuracy_m?: number;
  updated_at: string;
  updated_at_ms: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  created_at: string;
}

export interface JwtPayload {
  sub: string;
  role: Role;
  name?: string;
  email?: string;
  iat: number;
  exp: number;
}

export interface Restaurant {
  id: string;
  owner_user_id: string;
  name: string;
  location: GeoPoint;
  address?: string;
  created_at: string;
}

export interface Rider {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  active_load: number;
  online: boolean;
  last_location: GeoPoint | null;
  last_ping_at: string | null;
  last_ping_ms: number | null;
  created_at: string;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface OrderStatusEvent {
  from: OrderStatus | null;
  to: OrderStatus;
  actor_id: string;
  actor_role: Role | 'system';
  reason?: string;
  at: string;
}

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_fee: number;
  surge_multiplier: number;
  total: number;
  pickup_location: GeoPoint;
  dropoff_location: GeoPoint;
  delivery_address?: string;
  batch_id: string | null;
  eta_seconds: number | null;
  distance_remaining_km: number | null;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  placed_at: string;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  status_history: OrderStatusEvent[];
  created_at: string;
  updated_at: string;
}

export interface DispatchOffer {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number;
  score: number;
  is_batched: boolean;
  batch_id: string | null;
  expires_at: string;
  expires_at_ms: number;
  responded_at: string | null;
  created_at: string;
}

export interface Assignment {
  id: string;
  order_id: string;
  rider_id: string;
  offer_id: string;
  batch_id: string | null;
  status: AssignmentStatus;
  assigned_at: string;
  ended_at: string | null;
}

export interface PaymentEvent {
  id: string;
  order_id: string;
  event_type: string;
  amount: number;
  signature_timestamp: number;
  raw_payload: string;
  processed_at: string;
}

export interface IdempotencyRecord {
  scope: string;
  key: string;
  request_hash: string;
  order_id: string;
  status_code: number;
  created_at: string;
}

export interface DispatchJob {
  id: string;
  order_id: string;
  attempt: number;
  reason: 'ORDER_READY' | 'OFFER_EXPIRED' | 'OFFER_REJECTED' | 'RETRY_NO_RIDER' | 'ORDER_CANCELLED_RECHECK';
  enqueued_at_ms: number;
  available_at_ms: number;
}

export interface TrackingEvent {
  event:
    | 'snapshot'
    | 'order.created'
    | 'order.status'
    | 'payment.succeeded'
    | 'payment.failed'
    | 'offer.created'
    | 'offer.expired'
    | 'rider.assigned'
    | 'rider.location'
    | 'order.delivered'
    | 'order.cancelled';
  order_id: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export interface SurgeSnapshot {
  demand_open_orders: number;
  supply_available_slots: number;
  supply_online_riders: number;
  demand_supply_ratio: number;
  surge_active: boolean;
  surge_multiplier: number;
  search_radius_km: number;
  updated_at: string;
}

export interface DelayClassification {
  category: DelayCategory;
  confidence: 'high' | 'medium' | 'low';
  is_delayed: boolean;
  summary: string;
  evidence: string[];
}

export const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'DELIVERED',
  'CANCELLED',
]);
