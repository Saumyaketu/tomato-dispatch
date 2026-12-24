import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { RiderService } from '../riders/rider.service.js';
import type { DispatchService } from './dispatch.service.js';

export class DispatchWorker {
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private readonly inFlightJobs = new Set<Promise<void>>();
  private offerSweeper: NodeJS.Timeout | null = null;
  private offlineSweeper: NodeJS.Timeout | null = null;
  private readyOrderSweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly infra: Infrastructure,
    private readonly dispatch: DispatchService,
    private readonly riders: RiderService,
    private readonly config: AppConfig,
    private readonly logger: { info: (msg: string, obj?: unknown) => void; error: (msg: string, obj?: unknown) => void } = console
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;

    this.loopPromise = this.consumeLoop();

    this.offerSweeper = setInterval(() => {
      if (!this.running) return;
      this.dispatch.sweepExpiredOffers().catch((err) => {
        this.logger.error('offer sweeper error', err);
      });
    }, this.config.offerSweeperIntervalMs);
    this.offerSweeper.unref();

    this.offlineSweeper = setInterval(() => {
      if (!this.running) return;
      this.riders.sweepOfflineRiders().catch((err) => {
        this.logger.error('offline rider sweeper error', err);
      });
    }, this.config.offlineSweeperIntervalMs);
    this.offlineSweeper.unref();

    this.readyOrderSweeper = setInterval(() => {
      if (!this.running) return;
      this.dispatch.sweepUnassignedReadyOrders('RETRY_NO_RIDER', false).catch((err) => {
        this.logger.error('ready order sweeper error', err);
      });
    }, this.config.readyOrderSweeperIntervalMs);
    this.readyOrderSweeper.unref();
  }

  private async consumeLoop(): Promise<void> {
    const concurrency = Math.max(1, this.config.dispatchWorkerConcurrency);
    while (this.running) {
      try {
        if (this.inFlightJobs.size >= concurrency) {
          await Promise.race(this.inFlightJobs);
          continue;
        }
        const job = await this.infra.queue.dequeue(this.config.dispatchWorkerPollMs);
        if (!job) continue;

        const p = this.dispatch
          .processDispatchJob(job)
          .then(() => undefined)
          .catch((err) => {
            if (this.running) {
              this.logger.error('dispatch worker job error', err);
            }
          })
          .finally(() => {
            this.inFlightJobs.delete(p);
          });
        this.inFlightJobs.add(p);
      } catch (err) {
        if (!this.running) break;
        this.logger.error('dispatch worker job error', err);
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.offerSweeper) {
      clearInterval(this.offerSweeper);
      this.offerSweeper = null;
    }
    if (this.offlineSweeper) {
      clearInterval(this.offlineSweeper);
      this.offlineSweeper = null;
    }
    if (this.readyOrderSweeper) {
      clearInterval(this.readyOrderSweeper);
      this.readyOrderSweeper = null;
    }
    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
      this.loopPromise = null;
    }
    if (this.inFlightJobs.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightJobs]),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
  }
}
