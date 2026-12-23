import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { PaymentStatus } from '../../types/domain.js';
import { verifyWebhookSignature } from '../../utils/crypto.js';
import { Errors } from '../../utils/errors.js';
import { paymentWebhookSchema } from '../../utils/validation.js';
import type { TrackingHub } from '../tracking/tracking.hub.js';

export class PaymentService {
  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig,
    private readonly tracking: TrackingHub
  ) {}

  async handleWebhook(params: {
    rawBody: string;
    signatureHeader: string | undefined;
  }): Promise<{
    received: true;
    duplicate: boolean;
    idempotent: boolean;
    event_id: string;
    order_id: string;
    payment_status: PaymentStatus;
  }> {
    const verification = verifyWebhookSignature({
      header: params.signatureHeader,
      rawBody: params.rawBody,
      secret: this.config.paymentWebhookSecret,
      toleranceSeconds: this.config.paymentWebhookToleranceSeconds,
    });

    if (!verification.valid) {
      if (verification.reason === 'SIGNATURE_EXPIRED') {
        throw Errors.unauthorized(
          'SIGNATURE_EXPIRED',
          'Webhook signature timestamp is outside the allowed replay window'
        );
      }
      throw Errors.unauthorized(
        'INVALID_SIGNATURE',
        `Invalid webhook signature (${verification.reason})`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(params.rawBody);
    } catch {
      throw Errors.badRequest('INVALID_JSON', 'Webhook body must be valid JSON');
    }

    const parsed = paymentWebhookSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw Errors.badRequest('VALIDATION_ERROR', 'Invalid payment webhook payload', {
        issues: parsed.error.issues,
      });
    }

    const eventPayload = parsed.data;
    const newPaymentStatus: PaymentStatus =
      eventPayload.type === 'payment.succeeded' ? 'PAID' : 'FAILED';
    const nowIso = new Date().toISOString();

    const result = await this.infra.store.recordPaymentEventAtomic({
      event: {
        id: eventPayload.id,
        order_id: eventPayload.data.order_id,
        event_type: eventPayload.type,
        amount: eventPayload.data.amount,
        signature_timestamp: verification.timestamp!,
        raw_payload: params.rawBody,
        processed_at: nowIso,
      },
      newPaymentStatus,
      nowIso,
    });

    if (!result.order) {
      throw Errors.notFound(
        'ORDER_NOT_FOUND',
        `Order ${eventPayload.data.order_id} not found for payment webhook`
      );
    }

    if (result.amountMismatch) {
      throw Errors.badRequest('AMOUNT_MISMATCH', 'Payment amount does not match order total', {
        expected: result.expectedAmount,
        received: eventPayload.data.amount,
      });
    }

    if (!result.duplicate) {
      await this.tracking.publish(result.order.id, eventPayload.type, {
        event_id: eventPayload.id,
        payment_status: result.order.payment_status,
        amount: eventPayload.data.amount,
      });
      await this.tracking.publishToRestaurant(
        result.order.restaurant_id,
        eventPayload.type,
        result.order.id,
        {
          event_id: eventPayload.id,
          payment_status: result.order.payment_status,
          amount: eventPayload.data.amount,
          order: result.order,
        }
      );
    }

    return {
      received: true,
      duplicate: result.duplicate,
      idempotent: true,
      event_id: eventPayload.id,
      order_id: result.order.id,
      payment_status: result.order.payment_status,
    };
  }
}
