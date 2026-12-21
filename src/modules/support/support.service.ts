import type { AppConfig } from '../../config.js';
import type { Infrastructure } from '../../infra/interfaces.js';
import type { DelayClassification, DelayCategory } from '../../types/domain.js';
import { Errors } from '../../utils/errors.js';
import type { AuthContext } from '../auth/auth.service.js';
import { SupportTools, type ToolCallTrace } from './support.tools.js';

export interface SupportAskResponse {
  order_id: string | null;
  answer: string;
  grounded_status: string | null;
  delay_classification: DelayClassification | null;
  tool_calls: ToolCallTrace[];
  mode: 'tool_grounded_deterministic' | 'llm_tool_calling';
}

export class SupportService {
  private readonly tools: SupportTools;

  constructor(
    private readonly infra: Infrastructure,
    private readonly config: AppConfig
  ) {
    this.tools = new SupportTools(infra, config);
  }

  async ask(params: {
    actor: AuthContext;
    orderId?: string;
    question: string;
  }): Promise<SupportAskResponse> {
    let resolvedOrderId = params.orderId;

    // If caller didn't pass order_id explicitly, try extracting a UUID from the question.
    if (!resolvedOrderId) {
      const uuidMatch = params.question.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
      );
      if (uuidMatch) resolvedOrderId = uuidMatch[0];
    }

    if (!resolvedOrderId) {
      // Fallback to most recent order for customer.
      if (params.actor.role === 'customer') {
        const ownOrders = await this.infra.store.listOrders({ customer_id: params.actor.userId });
        resolvedOrderId = ownOrders[0]?.id;
      }
    }

    if (!resolvedOrderId) {
      return {
        order_id: null,
        answer:
          'I could not find an order ID in your request. Please provide your order_id so I can look up live status and delivery telemetry.',
        grounded_status: null,
        delay_classification: null,
        tool_calls: [],
        mode: 'tool_grounded_deterministic',
      };
    }

    const order = await this.infra.store.getOrderById(resolvedOrderId);
    if (!order) {
      const trace = await this.tools.getOrderSnapshot(resolvedOrderId);
      return {
        order_id: resolvedOrderId,
        answer: `Order ${resolvedOrderId} was not found. I cannot report a status for an order that does not exist.`,
        grounded_status: null,
        delay_classification: null,
        tool_calls: [trace],
        mode: 'tool_grounded_deterministic',
      };
    }

    // Strict ownership enforcement (never leak another customer's order).
    const allowed =
      params.actor.role === 'admin' ||
      (params.actor.role === 'customer' && order.customer_id === params.actor.userId) ||
      (params.actor.role === 'restaurant' && params.actor.restaurantId === order.restaurant_id) ||
      (params.actor.role === 'rider' &&
        Boolean(params.actor.riderId) &&
        order.rider_id === params.actor.riderId);

    if (!allowed) {
      throw Errors.forbidden('FORBIDDEN', 'You do not have access to query support for this order');
    }

    // Execute grounded tools (same authoritative data passed to optional LLM or deterministic synthesizer).
    const snapshotTrace = await this.tools.getOrderSnapshot(order.id);
    const dispatchTrace = await this.tools.getDispatchHistory(order.id);
    const riderTrace = await this.tools.getRiderTelemetry(order);
    const { classification, trace: delayTrace } = await this.tools.classifyDelayReason(order.id);
    const toolCalls = [snapshotTrace, dispatchTrace, riderTrace, delayTrace];

    // Optional LLM synthesis using strictly tool-returned facts.
    if (this.config.openaiApiKey) {
      const llmAnswer = await this.tryOpenAiSynthesis(params.question, toolCalls);
      if (llmAnswer) {
        return {
          order_id: order.id,
          answer: llmAnswer,
          grounded_status: order.status,
          delay_classification: classification,
          tool_calls: toolCalls,
          mode: 'llm_tool_calling',
        };
      }
    } else if (this.config.geminiApiKey) {
      const llmAnswer = await this.tryGeminiSynthesis(params.question, toolCalls);
      if (llmAnswer) {
        return {
          order_id: order.id,
          answer: llmAnswer,
          grounded_status: order.status,
          delay_classification: classification,
          tool_calls: toolCalls,
          mode: 'llm_tool_calling',
        };
      }
    }

    const answer = this.buildGroundedAnswer(params.question, order.id, toolCalls, classification);
    return {
      order_id: order.id,
      answer,
      grounded_status: order.status,
      delay_classification: classification,
      tool_calls: toolCalls,
      mode: 'tool_grounded_deterministic',
    };
  }

  private buildGroundedAnswer(
    question: string,
    orderId: string,
    traces: ToolCallTrace[],
    classification: DelayClassification
  ): string {
    const snap = traces[0]!.result;
    const dispatch = traces[1]!.result;
    const rider = traces[2]!.result;

    const status = String(snap.status);
    const paymentStatus = String(snap.payment_status);
    const etaSec = typeof snap.eta_seconds === 'number' ? snap.eta_seconds : null;
    const distKm =
      typeof snap.distance_remaining_km === 'number' ? snap.distance_remaining_km : null;

    const parts: string[] = [];
    parts.push(`Order ${orderId} is currently **${status}** (payment: ${paymentStatus}).`);

    if (status === 'PLACED') {
      parts.push(
        paymentStatus === 'PAID'
          ? 'Payment is confirmed and the order is waiting for the restaurant to accept it.'
          : 'The restaurant cannot accept this order yet because payment has not completed.'
      );
    } else if (status === 'ACCEPTED') {
      parts.push('The restaurant has accepted your order and is preparing it.');
    } else if (status === 'READY') {
      if (rider.assigned) {
        parts.push(
          `A rider (${String(rider.rider_name)}) is assigned and heading to the restaurant for pickup.`
        );
      } else {
        parts.push(
          `Dispatch is searching for a nearby rider (${String(dispatch.total_offers)} offer(s) sent, ${String(dispatch.expired)} expired, ${String(dispatch.rejected)} rejected).`
        );
      }
    } else if (status === 'PICKED_UP') {
      parts.push(
        rider.assigned
          ? `Your rider (${String(rider.rider_name)}) has picked up the order and is on the way.`
          : 'Your order has been picked up and is on the way.'
      );
    } else if (status === 'DELIVERED') {
      parts.push(`Delivered at ${String(snap.delivered_at)}.`);
    } else if (status === 'CANCELLED') {
      parts.push(
        snap.cancellation_reason
          ? `Cancelled reason: ${String(snap.cancellation_reason)}.`
          : 'This order was cancelled.'
      );
    }

    if (etaSec !== null && etaSec > 0 && status !== 'DELIVERED' && status !== 'CANCELLED') {
      const mins = Math.max(1, Math.round(etaSec / 60));
      parts.push(
        `Live ETA: ~${mins} min (${etaSec}s)${distKm !== null ? `, ${distKm} km remaining` : ''}.`
      );
    }

    const asksWhyLate = /late|delay|slow|why|long|stuck|wait/i.test(question);
    if (asksWhyLate || classification.is_delayed) {
      parts.push(`Delay check [${classification.category}]: ${classification.summary}`);
    }

    return parts.join(' ');
  }

  private async tryOpenAiSynthesis(
    question: string,
    toolCalls: ToolCallTrace[]
  ): Promise<string | null> {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: this.config.openaiModel,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'You are Tomato Live support. Answer ONLY using facts in the provided tool results. NEVER invent an order status, ETA, or location.',
            },
            {
              role: 'user',
              content: JSON.stringify({ question, tool_results: toolCalls }),
            },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content?.trim() || null;
    } catch {
      return null;
    }
  }

  private async tryGeminiSynthesis(
    question: string,
    toolCalls: ToolCallTrace[]
  ): Promise<string | null> {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.geminiModel}:generateContent?key=${this.config.geminiApiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `You are Tomato Live support. Answer ONLY using facts from the tool results below. Never invent any status, ETA, or location.\n\nQuestion: ${question}\n\nTool results:\n${JSON.stringify(toolCalls)}`,
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    } catch {
      return null;
    }
  }

  async getOpsDelaySummary(): Promise<{
    total_active_or_recent: number;
    delayed_count: number;
    by_category: Record<DelayCategory, number>;
    flagged_orders: Array<{
      order_id: string;
      status: string;
      category: DelayCategory;
      summary: string;
      evidence: string[];
    }>;
  }> {
    const orders = await this.infra.store.listOrders();
    const byCategory: Record<string, number> = {};
    const flagged = [];

    for (const order of orders) {
      const { classification } = await this.tools.classifyDelayReason(order.id);
      byCategory[classification.category] = (byCategory[classification.category] ?? 0) + 1;
      if (classification.is_delayed) {
        flagged.push({
          order_id: order.id,
          status: order.status,
          category: classification.category,
          summary: classification.summary,
          evidence: classification.evidence,
        });
      }
    }

    return {
      total_active_or_recent: orders.length,
      delayed_count: flagged.length,
      by_category: byCategory as Record<DelayCategory, number>,
      flagged_orders: flagged,
    };
  }
}
