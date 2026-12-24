import type { GeoPoint, RiderLocationSnapshot } from '../../types/domain.js';
import { coveringGeohashes, encodeGeohash, haversineKm, round3 } from '../../utils/geo.js';
import type { ILocationStore, NearestRiderCandidate } from '../interfaces.js';

/**
 * In-memory spatial index mirroring Redis GEO + ZSET heartbeat semantics:
 * - Geohash precision-5 cells index online riders for fast radius lookup.
 * - A heartbeat map tracks last ping timestamp (ms) for 60s offline eviction.
 */
export class MemoryLocationStore implements ILocationStore {
  private readonly latest = new Map<string, RiderLocationSnapshot>();
  private readonly riderCell = new Map<string, string>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly heartbeats = new Map<string, number>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async upsertRiderLocation(snapshot: RiderLocationSnapshot): Promise<void> {
    const newCell = encodeGeohash(snapshot.lat, snapshot.lng, 5);
    const prevCell = this.riderCell.get(snapshot.rider_id);
    if (prevCell && prevCell !== newCell) {
      this.cells.get(prevCell)?.delete(snapshot.rider_id);
      if (this.cells.get(prevCell)?.size === 0) this.cells.delete(prevCell);
    }
    if (!this.cells.has(newCell)) this.cells.set(newCell, new Set());
    this.cells.get(newCell)!.add(snapshot.rider_id);
    this.riderCell.set(snapshot.rider_id, newCell);
    this.latest.set(snapshot.rider_id, { ...snapshot });
    this.heartbeats.set(snapshot.rider_id, snapshot.updated_at_ms);
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
    const snap = this.latest.get(riderId);
    return snap ? { ...snap } : null;
  }

  async removeRiderFromDispatch(riderId: string): Promise<void> {
    const prevCell = this.riderCell.get(riderId);
    if (prevCell) {
      this.cells.get(prevCell)?.delete(riderId);
      if (this.cells.get(prevCell)?.size === 0) this.cells.delete(prevCell);
      this.riderCell.delete(riderId);
    }
    this.heartbeats.delete(riderId);
  }

  async findNearestRiders(
    center: GeoPoint,
    radiusKm: number,
    limit: number
  ): Promise<NearestRiderCandidate[]> {
    const seen = new Set<string>();
    const candidates: NearestRiderCandidate[] = [];

    const cellsToCheck = coveringGeohashes(center, radiusKm, 5);
    for (const hash of cellsToCheck) {
      const members = this.cells.get(hash);
      if (!members) continue;
      for (const riderId of members) {
        if (seen.has(riderId)) continue;
        seen.add(riderId);
        const loc = this.latest.get(riderId);
        if (!loc) continue;
        const dist = haversineKm(center, loc);
        if (dist <= radiusKm) {
          candidates.push({
            rider_id: riderId,
            distance_km: round3(dist),
            location: { ...loc },
          });
        }
      }
    }

    candidates.sort((a, b) => a.distance_km - b.distance_km);
    return candidates.slice(0, limit);
  }

  async findExpiredHeartbeatRiderIds(cutoffMs: number): Promise<string[]> {
    const expired: string[] = [];
    for (const [riderId, lastMs] of this.heartbeats.entries()) {
      if (lastMs <= cutoffMs) expired.push(riderId);
    }
    return expired;
  }

  async evictExpiredRiders(cutoffMs: number): Promise<string[]> {
    const expired: string[] = [];
    for (const [riderId, lastMs] of this.heartbeats.entries()) {
      if (lastMs <= cutoffMs) {
        expired.push(riderId);
      }
    }
    for (const riderId of expired) {
      await this.removeRiderFromDispatch(riderId);
    }
    return expired;
  }

  async countOnlineRiders(): Promise<number> {
    return this.heartbeats.size;
  }
}
