import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { GeoPoint, JwtPayload, Restaurant, Rider, Role, User } from '../../types/domain.js';
import { generateId, hashPassword, signJwt, verifyJwt, verifyPassword } from '../../utils/crypto.js';
import { Errors } from '../../utils/errors.js';
import { jitterLocationNear } from '../../utils/geo.js';

export interface AuthContext {
  userId: string;
  role: Role;
  name?: string;
  email?: string;
  restaurantId?: string;
  riderId?: string;
}

export interface EvalActorsResult {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export class AuthService {
  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig
  ) {}

  issueToken(user: { id: string; role: Role; name?: string; email?: string }): string {
    return signJwt(
      { sub: user.id, role: user.role, name: user.name, email: user.email },
      this.config.jwtSecret,
      this.config.jwtTtlSeconds
    );
  }

  verifyToken(token: string): JwtPayload {
    const payload = verifyJwt(token, this.config.jwtSecret);
    if (!payload) {
      throw Errors.unauthorized('INVALID_TOKEN', 'Invalid or expired JWT token');
    }
    return payload;
  }

  async resolveContext(payload: JwtPayload): Promise<AuthContext> {
    const ctx: AuthContext = {
      userId: payload.sub,
      role: payload.role,
      name: payload.name,
      email: payload.email,
    };

    if (payload.role === 'restaurant') {
      const rest = await this.infra.store.getRestaurantByOwnerUserId(payload.sub);
      if (rest) ctx.restaurantId = rest.id;
    } else if (payload.role === 'rider') {
      const rider = await this.infra.store.getRiderByUserId(payload.sub);
      if (rider) ctx.riderId = rider.id;
    }
    return ctx;
  }

  async register(input: {
    email: string;
    password: string;
    name: string;
    role: 'customer' | 'restaurant' | 'rider';
    location?: GeoPoint;
    address?: string;
    capacity?: number;
  }): Promise<{
    token: string;
    user: Omit<User, 'password_hash'>;
    restaurant?: Restaurant;
    rider?: Rider;
  }> {
    const nowIso = new Date().toISOString();
    const user: User = {
      id: generateId(),
      email: input.email.toLowerCase(),
      name: input.name,
      role: input.role,
      password_hash: await hashPassword(input.password),
      created_at: nowIso,
    };

    try {
      await this.infra.store.createUser(user);
    } catch (err) {
      if ((err as Error).message === 'DUPLICATE_EMAIL') {
        throw Errors.conflict('EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }

    let restaurant: Restaurant | undefined;
    let rider: Rider | undefined;

    if (input.role === 'restaurant') {
      restaurant = await this.infra.store.createRestaurant({
        id: generateId(),
        owner_user_id: user.id,
        name: input.name,
        location: input.location ?? { lat: 12.9716, lng: 77.5946 },
        ...(input.address ? { address: input.address } : {}),
        created_at: nowIso,
      });
    } else if (input.role === 'rider') {
      const loc = input.location ?? null;
      const nowMs = Date.now();
      rider = await this.infra.store.createRider({
        id: generateId(),
        user_id: user.id,
        name: input.name,
        capacity: input.capacity ?? 2,
        active_load: 0,
        online: Boolean(loc),
        last_location: loc,
        last_ping_at: loc ? nowIso : null,
        last_ping_ms: loc ? nowMs : null,
        created_at: nowIso,
      });
      if (loc) {
        await this.infra.locations.upsertRiderLocation({
          rider_id: rider.id,
          lat: loc.lat,
          lng: loc.lng,
          updated_at: nowIso,
          updated_at_ms: nowMs,
        });
      }
    }

    const token = this.issueToken(user);
    const { password_hash: _, ...safeUser } = user;
    return { token, user: safeUser, restaurant, rider };
  }

  async login(email: string, password: string): Promise<{
    token: string;
    user: Omit<User, 'password_hash'>;
    restaurant?: Restaurant | null;
    rider?: Rider | null;
  }> {
    const user = await this.infra.store.getUserByEmail(email.toLowerCase());
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      throw Errors.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
    }
    const token = this.issueToken(user);
    const { password_hash: _, ...safeUser } = user;
    const restaurant =
      user.role === 'restaurant' ? await this.infra.store.getRestaurantByOwnerUserId(user.id) : null;
    const rider = user.role === 'rider' ? await this.infra.store.getRiderByUserId(user.id) : null;
    return { token, user: safeUser, restaurant, rider };
  }

  async seedAdminIfNeeded(): Promise<{ id: string; email: string; token: string }> {
    const email = process.env.ADMIN_EMAIL || 'admin@tomato.live';
    const password = process.env.ADMIN_PASSWORD || 'admin12345';
    let user = await this.infra.store.getUserByEmail(email);
    if (!user) {
      user = await this.infra.store.createUser({
        id: generateId(),
        email,
        name: 'Tomato Ops Admin',
        role: 'admin',
        password_hash: await hashPassword(password),
        created_at: new Date().toISOString(),
      });
    }
    return { id: user.id, email: user.email, token: this.issueToken(user) };
  }

  /**
   * Eval test hook backing POST /api/eval/actors.
   * Creates riders (seeded online near `near`), restaurants, and customers with valid JWTs.
   */
  async createEvalActors(params: {
    riders: number;
    restaurants: number;
    customers: number;
    near: GeoPoint;
    rider_capacity: number;
  }): Promise<EvalActorsResult> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const evalPassHash = await hashPassword('eval-actor-password');

    const riders: EvalActorsResult['riders'] = [];
    const restaurants: EvalActorsResult['restaurants'] = [];
    const customers: EvalActorsResult['customers'] = [];

    for (let i = 0; i < params.riders; i++) {
      const userId = generateId();
      const riderId = generateId();
      const loc = jitterLocationNear(params.near, 1.8);
      const user: User = {
        id: userId,
        email: `rider-${riderId.slice(0, 8)}@eval.tomato.live`,
        name: `Eval Rider ${i + 1}`,
        role: 'rider',
        password_hash: evalPassHash,
        created_at: nowIso,
      };
      await this.infra.store.createUser(user);
      const rider: Rider = {
        id: riderId,
        user_id: userId,
        name: user.name,
        capacity: params.rider_capacity,
        active_load: 0,
        online: true,
        last_location: loc,
        last_ping_at: nowIso,
        last_ping_ms: nowMs,
        created_at: nowIso,
      };
      await this.infra.store.createRider(rider);
      await this.infra.locations.upsertRiderLocation({
        rider_id: rider.id,
        lat: loc.lat,
        lng: loc.lng,
        speed_kmh: this.config.avgRiderSpeedKmh,
        updated_at: nowIso,
        updated_at_ms: nowMs,
      });
      riders.push({
        id: rider.id,
        token: this.issueToken(user),
        capacity: rider.capacity,
      });
    }

    for (let i = 0; i < params.restaurants; i++) {
      const userId = generateId();
      const restaurantId = generateId();
      const loc = jitterLocationNear(params.near, 1.2);
      const user: User = {
        id: userId,
        email: `rest-${restaurantId.slice(0, 8)}@eval.tomato.live`,
        name: `Eval Restaurant ${i + 1}`,
        role: 'restaurant',
        password_hash: evalPassHash,
        created_at: nowIso,
      };
      await this.infra.store.createUser(user);
      const restaurant: Restaurant = {
        id: restaurantId,
        owner_user_id: userId,
        name: user.name,
        location: loc,
        created_at: nowIso,
      };
      await this.infra.store.createRestaurant(restaurant);
      restaurants.push({
        id: restaurant.id,
        token: this.issueToken(user),
      });
    }

    for (let i = 0; i < params.customers; i++) {
      const userId = generateId();
      const user: User = {
        id: userId,
        email: `cust-${userId.slice(0, 8)}@eval.tomato.live`,
        name: `Eval Customer ${i + 1}`,
        role: 'customer',
        password_hash: evalPassHash,
        created_at: nowIso,
      };
      await this.infra.store.createUser(user);
      customers.push({
        id: user.id,
        token: this.issueToken(user),
      });
    }

    return { riders, restaurants, customers };
  }
}
