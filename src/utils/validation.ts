import { z } from 'zod';

export const geoPointSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const registerSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  location: geoPointSchema.optional(),
  address: z.string().max(300).optional(),
  capacity: z.number().int().min(1).max(5).optional(),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const orderItemInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  item_id: z.string().trim().min(1).max(120).optional(),
  quantity: z.number().int().positive().max(100).optional(),
  qty: z.number().int().positive().max(100).optional(),
  price: z.number().finite().nonnegative().max(100000).optional(),
  unit_price: z.number().finite().nonnegative().max(100000).optional(),
});

export const createOrderSchema = z
  .object({
    restaurant_id: z.string().trim().min(1).max(120),
    items: z.array(orderItemInputSchema).min(1).max(100).optional(),
    total: z.number().finite().positive().max(1000000).optional(),
    amount: z.number().finite().positive().max(1000000).optional(),
    dropoff: geoPointSchema.optional(),
    delivery_location: geoPointSchema.optional(),
    destination: geoPointSchema.optional(),
    delivery_address: z.string().max(300).optional(),
    apply_surge: z.boolean().optional(),
  })
  .refine(
    (d) => (d.items && d.items.length > 0) || d.total !== undefined || d.amount !== undefined,
    { message: 'Provide either non-empty items array or total/amount' }
  );

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(150).optional(),
  accuracy_m: z.number().finite().nonnegative().max(5000).optional(),
  timestamp: z.string().optional(),
});

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: geoPointSchema.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().trim().min(1).max(200),
    amount: z.number().finite().nonnegative(),
  }),
});

export const supportAskSchema = z.object({
  order_id: z.string().trim().min(1).max(200).optional(),
  question: z.string().trim().min(1).max(1000),
});
