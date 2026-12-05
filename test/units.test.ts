import { describe, expect, it } from 'vitest';
import { chunk, isExpoPushToken } from '../server/tokens.ts';
import { render, truncate } from '../server/templates.ts';
import { makeEnvelope, parseEnvelope, tokenMatches } from '../server/pubsub.ts';
import { retryDelayMs } from '../server/dispatcher.ts';

describe('tokens', () => {
  it('accepts both Expo token spellings and rejects the rest', () => {
    expect(isExpoPushToken('ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]')).toBe(true);
    expect(isExpoPushToken('ExpoPushToken[abc_DEF-123456]')).toBe(true);
    for (const bad of ['ExponentPushToken[]', 'ExponentPushToken[short]', 'fcm:abcdef', 'ExponentPushToken[has space here]', 42, null]) {
      expect(isExpoPushToken(bad)).toBe(false);
    }
  });

  it('chunks into groups of at most n', () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    const parts = chunk(items, 100);
    expect(parts.map((p) => p.length)).toEqual([100, 100, 50]);
    expect(parts.flat()).toEqual(items);
    expect(chunk([], 100)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow(RangeError);
  });
});

describe('templates', () => {
  it('renders a chat message with a deep link and high priority', () => {
    const r = render({ type: 'message.created', userId: 'u', data: { from: 'Dana', text: 'hi', threadId: 't1' } });
    expect(r).toEqual({ ok: true, value: { title: 'Dana', body: 'hi', data: { url: '/threads/t1' }, priority: 'high', bypassQuietHours: false } });
  });

  it('lets only security alerts bypass quiet hours', () => {
    const security = render({ type: 'security.alert', userId: 'u', data: {} });
    const shipped = render({ type: 'order.shipped', userId: 'u', data: { orderId: '9' } });
    expect(security.ok && security.value.bypassQuietHours).toBe(true);
    expect(shipped.ok && shipped.value.bypassQuietHours).toBe(false);
  });

  it('rejects unknown types and missing fields', () => {
    expect(render({ type: 'nope', userId: 'u', data: {} })).toEqual({ ok: false, reason: 'unknown event type: nope' });
    expect(render({ type: 'order.shipped', userId: 'u', data: { orderId: '  ' } }).ok).toBe(false);
  });

  it('truncates by code point so emoji are not split', () => {
    const long = '💪'.repeat(200);
    const out = truncate(long, 10);
    expect(Array.from(out)).toHaveLength(10);
    expect(out.endsWith('…')).toBe(true);
    expect(out.includes('�')).toBe(false);
  });
});

describe('pubsub envelope', () => {
  it('decodes a real-shaped push envelope', () => {
    const env = makeEnvelope('m-1', { type: 'reminder.due', userId: 'u1', data: { title: 'Stretch' } });
    const r = parseEnvelope(env);
    expect(r.ok && r.value.event).toEqual({ type: 'reminder.due', userId: 'u1', data: { title: 'Stretch' } });
    expect(r.ok && r.value.subscription).toBe('projects/local/subscriptions/push-relay');
  });

  it('accepts message_id as well as messageId', () => {
    const env = makeEnvelope('x', { type: 't', userId: 'u' });
    const { messageId: _drop, ...rest } = env.message;
    const r = parseEnvelope({ ...env, message: { ...rest, message_id: 'snake-1' } });
    expect(r.ok && r.value.messageId).toBe('snake-1');
  });

  it('fails the envelope, but only flags the payload, when data is bad', () => {
    expect(parseEnvelope({ hello: 1 }).ok).toBe(false);
    expect(parseEnvelope({ message: { data: 'e30=' } }).ok).toBe(false); // no id
    const junk = parseEnvelope({ message: { messageId: 'j', data: Buffer.from('not json').toString('base64') } });
    expect(junk.ok && junk.value.payloadError).toBe('data is not base64 JSON');
    const noUser = parseEnvelope(makeEnvelope('k', { type: 'reminder.due' }));
    expect(noUser.ok && noUser.value.payloadError).toBe('event needs type and userId');
  });

  it('compares the verification token in constant time and exactly', () => {
    expect(tokenMatches('s3cret', 's3cret')).toBe(true);
    expect(tokenMatches('s3cret', 's3cre')).toBe(false);
    expect(tokenMatches('s3cret', ['s3cret'])).toBe(false);
    expect(tokenMatches('s3cret', undefined)).toBe(false);
  });
});

describe('retryDelayMs', () => {
  it('doubles from 30s and caps at 30 minutes', () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(retryDelayMs(20)).toBe(30 * 60_000);
  });
});
