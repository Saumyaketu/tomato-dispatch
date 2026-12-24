import type { GeoPoint } from '../types/domain.js';

const EARTH_RADIUS_KM = 6371;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function calculateEtaSeconds(params: {
  distanceKm: number;
  speedKmh?: number;
  defaultSpeedKmh: number;
  bufferSeconds?: number;
}): number {
  const rawSpeed = params.speedKmh && params.speedKmh > 0 ? params.speedKmh : params.defaultSpeedKmh;
  // Blend live GPS speed with city average so brief red-light stops don't produce infinite ETAs.
  const effectiveSpeed = Math.min(55, Math.max(8, rawSpeed * 0.65 + params.defaultSpeedKmh * 0.35));
  const travelSeconds = (Math.max(0, params.distanceKm) / effectiveSpeed) * 3600;
  const buffer = params.bufferSeconds ?? 60;
  return Math.max(15, Math.round(travelSeconds + buffer));
}

export function computeBatchDetourKm(params: {
  riderLocation: GeoPoint;
  existingPickup: GeoPoint;
  existingDropoff: GeoPoint;
  newPickup: GeoPoint;
  newDropoff: GeoPoint;
  existingPickedUp?: boolean;
}): number {
  if (params.existingPickedUp) {
    // Order 1 is already picked up; rider never returns to existingPickup.
    const direct = haversineKm(params.riderLocation, params.existingDropoff);
    const toNewPickup = haversineKm(params.riderLocation, params.newPickup);

    const routePickThenDrop1ThenDrop2 =
      toNewPickup +
      haversineKm(params.newPickup, params.existingDropoff) +
      haversineKm(params.existingDropoff, params.newDropoff);

    const routePickThenDrop2ThenDrop1 =
      toNewPickup +
      haversineKm(params.newPickup, params.newDropoff) +
      haversineKm(params.newDropoff, params.existingDropoff);

    const routeDrop1ThenPickThenDrop2 =
      direct +
      haversineKm(params.existingDropoff, params.newPickup) +
      haversineKm(params.newPickup, params.newDropoff);

    const batched = Math.min(
      routePickThenDrop1ThenDrop2,
      routePickThenDrop2ThenDrop1,
      routeDrop1ThenPickThenDrop2
    );
    return Math.max(0, batched - direct);
  }

  const direct =
    haversineKm(params.riderLocation, params.existingPickup) +
    haversineKm(params.existingPickup, params.existingDropoff);

  // Evaluate both dropoff orderings after picking up both orders.
  const pickupLeg =
    haversineKm(params.riderLocation, params.existingPickup) +
    haversineKm(params.existingPickup, params.newPickup);

  const dropOrderA =
    pickupLeg +
    haversineKm(params.newPickup, params.existingDropoff) +
    haversineKm(params.existingDropoff, params.newDropoff);

  const dropOrderB =
    pickupLeg +
    haversineKm(params.newPickup, params.newDropoff) +
    haversineKm(params.newDropoff, params.existingDropoff);

  const batched = Math.min(dropOrderA, dropOrderB);
  return Math.max(0, batched - direct);
}

export interface BatchRouteOrderInput {
  id: string;
  status: 'READY' | 'PICKED_UP';
  pickup_location: GeoPoint;
  dropoff_location: GeoPoint;
}

/**
 * Computes shortest valid multi-stop route distances from `riderLocation` to each
 * order's dropoff (respecting pickup-before-dropoff for READY orders), returning a
 * map of orderId -> remaining route distance in km.
 */
export function computeBatchRouteDistances(
  riderLocation: GeoPoint,
  orders: BatchRouteOrderInput[]
): Map<string, number> {
  const result = new Map<string, number>();
  if (orders.length === 0) return result;

  if (orders.length === 1) {
    const o = orders[0]!;
    const dist =
      o.status === 'READY'
        ? haversineKm(riderLocation, o.pickup_location) +
          haversineKm(o.pickup_location, o.dropoff_location)
        : haversineKm(riderLocation, o.dropoff_location);
    result.set(o.id, round3(dist));
    return result;
  }

  // Fallback to independent per-order distances only if unexpectedly large batch size.
  if (orders.length > 4) {
    for (const o of orders) {
      const dist =
        o.status === 'READY'
          ? haversineKm(riderLocation, o.pickup_location) +
            haversineKm(o.pickup_location, o.dropoff_location)
          : haversineKm(riderLocation, o.dropoff_location);
      result.set(o.id, round3(dist));
    }
    return result;
  }

  type StopState = {
    pickedUp: boolean;
    delivered: boolean;
  };
  const states: StopState[] = orders.map((o) => ({
    pickedUp: o.status === 'PICKED_UP',
    delivered: false,
  }));

  let bestTotal = Number.POSITIVE_INFINITY;
  let bestDistances = new Map<string, number>();
  const currentDistances = new Map<string, number>();
  const totalStops = orders.reduce((sum, o) => sum + (o.status === 'READY' ? 2 : 1), 0);

  const search = (pos: GeoPoint, traveledKm: number, visitedCount: number) => {
    if (traveledKm >= bestTotal) return;
    if (visitedCount === totalStops) {
      bestTotal = traveledKm;
      bestDistances = new Map(currentDistances);
      return;
    }

    for (let i = 0; i < orders.length; i++) {
      const ord = orders[i]!;
      const st = states[i]!;
      if (!st.pickedUp) {
        const leg = haversineKm(pos, ord.pickup_location);
        st.pickedUp = true;
        search(ord.pickup_location, traveledKm + leg, visitedCount + 1);
        st.pickedUp = false;
      } else if (!st.delivered) {
        const leg = haversineKm(pos, ord.dropoff_location);
        const dropKm = traveledKm + leg;
        st.delivered = true;
        currentDistances.set(ord.id, round3(dropKm));
        search(ord.dropoff_location, dropKm, visitedCount + 1);
        currentDistances.delete(ord.id);
        st.delivered = false;
      }
    }
  };

  search(riderLocation, 0, 0);
  return bestDistances;
}

export function jitterLocationNear(center: GeoPoint, maxRadiusKm: number): GeoPoint {
  const radiusKm = Math.sqrt(Math.random()) * maxRadiusKm;
  const angle = Math.random() * 2 * Math.PI;
  const dLat = (radiusKm * Math.cos(angle)) / 111.32;
  const cosLat = Math.max(0.1, Math.cos(toRadians(center.lat)));
  const dLng = (radiusKm * Math.sin(angle)) / (111.32 * cosLat);
  return {
    lat: Number((center.lat + dLat).toFixed(6)),
    lng: Number((center.lng + dLng).toFixed(6)),
  };
}

export function isValidLatLng(point: GeoPoint): boolean {
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    point.lng >= -180 &&
    point.lng <= 180
  );
}

export function encodeGeohash(lat: number, lng: number, precision = 5): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let hash = '';
  let bits = 0;
  let ch = 0;
  let isEven = true;

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bits);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bits);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    isEven = !isEven;
    if (bits < 4) {
      bits++;
    } else {
      hash += BASE32[ch];
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Returns covering geohash prefixes (precision 5 ~ 4.9km x 4.9km cells) for a bounding box
 * around a point. Used by the in-memory spatial index to avoid scanning all riders.
 */
export function coveringGeohashes(center: GeoPoint, radiusKm: number, precision = 5): string[] {
  const latDelta = radiusKm / 111.32;
  const maxAbsLat = Math.min(89.9, Math.max(Math.abs(center.lat - latDelta), Math.abs(center.lat + latDelta)));
  const cosLat = Math.max(0.01, Math.cos(toRadians(maxAbsLat)));
  const lngDelta = Math.min(180, radiusKm / (111.32 * cosLat));

  // Geohash cell dimensions are fixed in degrees regardless of latitude; step half a cell
  // in both lat and lng so high-latitude queries (>= 60°) never skip longitude columns.
  const totalBits = precision * 5;
  const lngBits = Math.ceil(totalBits / 2);
  const latBits = Math.floor(totalBits / 2);
  const stepLat = (180 / Math.pow(2, latBits)) * 0.5;
  const stepLng = (360 / Math.pow(2, lngBits)) * 0.5;

  const cells = new Set<string>();
  const minLat = center.lat - latDelta - stepLat;
  const maxLat = center.lat + latDelta + stepLat;
  const minLng = lngDelta >= 180 ? -180 : center.lng - lngDelta - stepLng;
  const maxLng = lngDelta >= 180 ? 180 : center.lng + lngDelta + stepLng;

  for (let lat = minLat; lat <= maxLat; lat += stepLat) {
    const clampedLat = Math.max(-89.999, Math.min(89.999, lat));
    for (let lng = minLng; lng <= maxLng; lng += stepLng) {
      const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;
      cells.add(encodeGeohash(clampedLat, wrappedLng, precision));
    }
  }
  cells.add(encodeGeohash(center.lat, center.lng, precision));
  return [...cells];
}
