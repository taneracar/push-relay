// FAKE Expo Push Service, for tests and the local demo only.
// It speaks the same request/response shapes as exp.host/--/api/v2/push/*,
// but it delivers nothing. Its behaviour is scripted from the token text:
//   token contains "Unregistered" -> ticket error DeviceNotRegistered
//   token contains "Gone"         -> ticket ok, receipt error DeviceNotRegistered
//   token contains "TooBig"       -> ticket ok, receipt error MessageTooBig
//   token contains "Busy"         -> ticket error MessageRateExceeded
//   anything else                 -> ticket ok, receipt ok
// failNext(n, status) makes the next n HTTP requests fail with that status.

import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import type { PushMessage, PushReceipt, PushTicket } from './expoClient.ts';

export interface FakeExpo {
  router: Router;
  failNext(n: number, status: number, retryAfterSeconds?: number): void;
  sent: PushMessage[];
  requests: { path: string; count: number }[];
}

export function createFakeExpo(): FakeExpo {
  const receipts = new Map<string, PushReceipt>();
  const state = { failures: 0, failStatus: 500, retryAfter: undefined as number | undefined };
  const fake: FakeExpo = {
    router: express.Router(),
    sent: [],
    requests: [],
    failNext(n, status, retryAfterSeconds) {
      state.failures = n;
      state.failStatus = status;
      state.retryAfter = retryAfterSeconds;
    },
  };
  const r = fake.router;
  r.use(express.json({ limit: '1mb' }));
  r.use((req, res, next) => {
    fake.requests.push({ path: req.path, count: Array.isArray(req.body) ? req.body.length : (req.body?.ids?.length ?? 0) });
    if (state.failures > 0) {
      state.failures--;
      if (state.retryAfter !== undefined) res.set('retry-after', String(state.retryAfter));
      res.status(state.failStatus).json({ errors: [{ code: 'FAKE_FAILURE', message: `fake ${state.failStatus}` }] });
      return;
    }
    next();
  });

  r.post('/push/send', (req, res) => {
    const msgs = req.body as PushMessage[];
    if (!Array.isArray(msgs)) return void res.status(400).json({ errors: [{ code: 'VALIDATION_ERROR', message: 'expected an array' }] });
    if (msgs.length > 100) return void res.status(400).json({ errors: [{ code: 'PUSH_TOO_MANY_NOTIFICATIONS', message: 'max 100' }] });
    const tickets: PushTicket[] = msgs.map((m) => {
      fake.sent.push(m);
      if (m.to.includes('Unregistered')) {
        return { status: 'error', message: `"${m.to}" is not a registered push notification recipient`, details: { error: 'DeviceNotRegistered' } };
      }
      if (m.to.includes('Busy')) {
        return { status: 'error', message: 'too many messages to this device', details: { error: 'MessageRateExceeded' } };
      }
      const id = randomUUID();
      receipts.set(
        id,
        m.to.includes('Gone')
          ? { status: 'error', message: 'device unregistered after send', details: { error: 'DeviceNotRegistered' } }
          : m.to.includes('TooBig')
            ? { status: 'error', message: 'payload too large', details: { error: 'MessageTooBig' } }
            : { status: 'ok' },
      );
      return { status: 'ok', id };
    });
    res.json({ data: tickets });
  });

  r.post('/push/getReceipts', (req, res) => {
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids)) return void res.status(400).json({ errors: [{ code: 'VALIDATION_ERROR', message: 'ids must be an array' }] });
    const out: Record<string, PushReceipt> = {};
    for (const id of ids) {
      const receipt = typeof id === 'string' ? receipts.get(id) : undefined;
      if (receipt) out[id as string] = receipt;
    }
    res.json({ data: out });
  });
  return fake;
}
