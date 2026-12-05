import { describe, expect, it } from 'vitest';
import { createExpoClient, PushHttpError, retryAfterMs, type PushMessage } from '../server/expoClient.ts';

const msg = (to: string): PushMessage => ({ to, title: 't', body: 'b', data: {}, priority: 'default' });

function scripted(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('no scripted response left');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('expo client', () => {
  it('posts the batch with auth and returns tickets in order', async () => {
    const { calls, fetchImpl } = scripted([json(200, { data: [{ status: 'ok', id: 'a' }, { status: 'ok', id: 'b' }] })]);
    const client = createExpoClient({ baseUrl: 'http://x/api/', accessToken: 'tok', fetchImpl });
    const tickets = await client.send([msg('1'), msg('2')]);
    expect(tickets.map((t) => t.status === 'ok' && t.id)).toEqual(['a', 'b']);
    expect(calls[0].url).toBe('http://x/api/push/send');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('honours Retry-After on 429 and then succeeds', async () => {
    const waits: number[] = [];
    const { calls, fetchImpl } = scripted([json(429, {}, { 'retry-after': '2' }), json(200, { data: [{ status: 'ok', id: 'a' }] })]);
    const client = createExpoClient({ fetchImpl, sleep: async (ms) => void waits.push(ms) });
    await client.send([msg('1')]);
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it('backs off exponentially with jitter on 5xx and network errors', async () => {
    const waits: number[] = [];
    const { fetchImpl } = scripted([json(503, {}), new TypeError('socket hang up'), json(502, {}), json(200, { data: [{ status: 'ok', id: 'a' }] })]);
    const client = createExpoClient({ fetchImpl, baseDelayMs: 100, random: () => 0.5, sleep: async (ms) => void waits.push(ms) });
    await client.send([msg('1')]);
    expect(waits).toEqual([50, 100, 200]);
  });

  it('gives up after maxRetries and surfaces the last status', async () => {
    const { calls, fetchImpl } = scripted([json(500, {}), json(500, {}), json(500, {})]);
    const client = createExpoClient({ fetchImpl, maxRetries: 2, sleep: async () => {} });
    await expect(client.send([msg('1')])).rejects.toMatchObject({ name: 'PushHttpError', status: 500 });
    expect(calls).toHaveLength(3);
  });

  it('does not retry a 400', async () => {
    const { calls, fetchImpl } = scripted([json(400, { errors: [{ message: 'bad' }] })]);
    const client = createExpoClient({ fetchImpl, sleep: async () => {} });
    await expect(client.send([msg('1')])).rejects.toBeInstanceOf(PushHttpError);
    expect(calls).toHaveLength(1);
  });

  it('refuses more than 100 messages and a ticket count mismatch', async () => {
    const { fetchImpl } = scripted([json(200, { data: [{ status: 'ok', id: 'a' }] })]);
    const client = createExpoClient({ fetchImpl });
    await expect(client.send(Array.from({ length: 101 }, (_, i) => msg(String(i))))).rejects.toThrow(RangeError);
    await expect(client.send([msg('1'), msg('2')])).rejects.toThrow(/expected 2 tickets/);
  });

  it('parses Retry-After seconds and caps it', () => {
    expect(retryAfterMs('3', 30_000)).toBe(3000);
    expect(retryAfterMs('3600', 30_000)).toBe(30_000);
    expect(retryAfterMs('soon', 30_000)).toBeNull();
    expect(retryAfterMs(null, 30_000)).toBeNull();
  });
});
