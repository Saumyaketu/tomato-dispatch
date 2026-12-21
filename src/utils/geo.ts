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
}): number {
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
  const lngDelta = radiusKm / (111.32 * Math.max(0.1, Math.cos(toRadians(center.lat))));
  // Step roughly half a precision-5 cell (~2.4km) so every overlapping cell is visited.
  const stepLat = 0.022;
  const stepLng = 0.022 / Math.max(0.1, Math.cos(toRadians(center.lat)));
  const cells = new Set<string>();

  for (let lat = center.lat - latDelta - stepLat; lat <= center.lat + latDelta + stepLat; lat += stepLat) {
    const clampedLat = Math.max(-89.999, Math.min(89.999, lat));
    for (let lng = center.lng - lngDelta - stepLng; lng <= center.lng + lngDelta + stepLng; lng += stepLng) {
      const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;
      cells.add(encodeGeohash(clampedLat, wrappedLng, precision));
    }
  }
  cells.add(encodeGeohash(center.lat, center.lng, precision));
  return [...cells];
}
