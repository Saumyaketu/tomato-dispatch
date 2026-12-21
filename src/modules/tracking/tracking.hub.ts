import type { IPubSub } from '../../infra/interfaces.js';
import type { TrackingEvent } from '../../types/domain.js';

export function orderChannel(orderId: string): string {
  return `order:${orderId}`;
}

export class TrackingHub {
  constructor(private readonly pubsub: IPubSub) {}

  async publish(
    orderId: string,
    event: TrackingEvent['event'],
    data: Record<string, unknown>
  ): Promise<void> {
    const payload: TrackingEvent = {
      event,
      order_id: orderId,
      data,
      timestamp: new Date().toISOString(),
    };
    await this.pubsub.publish(orderChannel(orderId), payload);
  }

  async subscribe(orderId: string, handler: (event: TrackingEvent) => void): Promise<() => void> {
    return this.pubsub.subscribe(orderChannel(orderId), handler);
  }
}
