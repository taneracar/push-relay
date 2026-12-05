// Google Cloud Pub/Sub push subscriptions POST this envelope to our endpoint:
//   { "message": { "data": "<base64>", "messageId": "...", "attributes": {...} },
//     "subscription": "projects/<p>/subscriptions/<s>" }
// Delivery is at-least-once, so messageId is our idempotency key.
// A non-2xx response makes Pub/Sub redeliver, which is what we want for
// transient faults and exactly what we do NOT want for a malformed payload.

import { timingSafeEqual } from 'node:crypto';
import type { DomainEvent } from './templates.ts';

export interface PushEnvelope {
  messageId: string;
  subscription: string | null;
  attributes: Record<string, string>;
  event: DomainEvent | null;
  /** Set when the envelope is fine but its data is not a usable event. */
  payloadError: string | null;
}

export type EnvelopeResult = { ok: true; value: PushEnvelope } | { ok: false; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseEnvelope(body: unknown): EnvelopeResult {
  if (!isRecord(body) || !isRecord(body.message)) return { ok: false, reason: 'missing message' };
  const msg = body.message;
  // The REST API sends both spellings; accept either.
  const messageId = msg.messageId ?? msg.message_id;
  if (typeof messageId !== 'string' || messageId.length === 0) return { ok: false, reason: 'missing messageId' };
  const attributes: Record<string, string> = {};
  if (isRecord(msg.attributes)) {
    for (const [k, v] of Object.entries(msg.attributes)) if (typeof v === 'string') attributes[k] = v;
  }
  const base = {
    messageId,
    subscription: typeof body.subscription === 'string' ? body.subscription : null,
    attributes,
  };

  if (typeof msg.data !== 'string') return { ok: true, value: { ...base, event: null, payloadError: 'message has no data' } };
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(msg.data, 'base64').toString('utf8'));
  } catch {
    return { ok: true, value: { ...base, event: null, payloadError: 'data is not base64 JSON' } };
  }
  if (!isRecord(decoded) || typeof decoded.type !== 'string' || typeof decoded.userId !== 'string' || decoded.userId === '') {
    return { ok: true, value: { ...base, event: null, payloadError: 'event needs type and userId' } };
  }
  const data = isRecord(decoded.data) ? decoded.data : {};
  return { ok: true, value: { ...base, event: { type: decoded.type, userId: decoded.userId, data }, payloadError: null } };
}

/** Builds the envelope Pub/Sub would send. Used by the local publisher and tests. */
export function makeEnvelope(messageId: string, event: unknown, subscription = 'projects/local/subscriptions/push-relay') {
  return {
    message: {
      data: Buffer.from(JSON.stringify(event)).toString('base64'),
      messageId,
      publishTime: new Date().toISOString(),
      attributes: {},
    },
    subscription,
  };
}

/** Constant-time comparison of the shared verification token. */
export function tokenMatches(expected: string, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
