import { EventEmitter } from 'node:events';
import type { TrackingEvent } from '../../types/domain.js';
import type { IPubSub } from '../interfaces.js';

export class MemoryPubSub implements IPubSub {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }

  async publish(channel: string, event: TrackingEvent): Promise<void> {
    this.emitter.emit(channel, event);
  }

  async subscribe(channel: string, handler: (event: TrackingEvent) => void): Promise<() => void> {
    this.emitter.on(channel, handler);
    return () => {
      this.emitter.off(channel, handler);
    };
  }
}
