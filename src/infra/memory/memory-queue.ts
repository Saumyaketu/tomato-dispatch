import type { DispatchJob } from '../../types/domain.js';
import type { IDispatchQueue } from '../interfaces.js';

/**
 * Event-loop-decoupled async FIFO queue with delayed retry support.
 * Jobs are always consumed by the background DispatchWorker, never inside HTTP handlers.
 */
export class MemoryDispatchQueue implements IDispatchQueue {
  private readonly ready: DispatchJob[] = [];
  private readonly delayed: DispatchJob[] = [];
  private waiters: Array<(job: DispatchJob | null) => void> = [];

  async init(): Promise<void> {}

  async close(): Promise<void> {
    for (const w of this.waiters) w(null);
    this.waiters = [];
  }

  private promoteDelayed(nowMs: number): void {
    if (this.delayed.length === 0) return;
    const stillDelayed: DispatchJob[] = [];
    for (const job of this.delayed) {
      if (job.available_at_ms <= nowMs) {
        this.ready.push(job);
      } else {
        stillDelayed.push(job);
      }
    }
    this.delayed.length = 0;
    this.delayed.push(...stillDelayed);
  }

  async enqueue(job: DispatchJob): Promise<void> {
    const nowMs = Date.now();
    if (job.available_at_ms > nowMs) {
      this.delayed.push({ ...job });
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      // Deliver asynchronously on next microtask/timer so producer HTTP call never blocks.
      setImmediate(() => waiter({ ...job }));
      return;
    }
    this.ready.push({ ...job });
  }

  async dequeue(timeoutMs: number): Promise<DispatchJob | null> {
    this.promoteDelayed(Date.now());
    const job = this.ready.shift();
    if (job) return job;

    return new Promise<DispatchJob | null>((resolve) => {
      let settled = false;
      const waiter = (next: DispatchJob | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(next);
      };
      this.waiters.push(waiter);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        this.promoteDelayed(Date.now());
        resolve(this.ready.shift() ?? null);
      }, timeoutMs);
    });
  }

  async size(): Promise<number> {
    return this.ready.length + this.delayed.length;
  }
}
