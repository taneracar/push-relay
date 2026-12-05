// End-to-end through HTTP: Express app (supertest) -> SQLite -> Expo client ->
// the FAKE Expo service listening on a real local port.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.ts';
import { openDb, type Db } from '../server/db.ts';
import { MAX_ATTEMPTS } from '../server/dispatcher.ts';
import { createExpoClient } from '../server/expoClient.ts';
import { createFakeExpo, type FakeExpo } from '../server/fakeExpo.ts';
import { makeEnvelope } from '../server/pubsub.ts';

let server: Server;
let fake: FakeExpo;
let db: Db;
let clock: Date;
let app: express.Express;

const tok = (s: string) => `ExponentPushToken[${s}]`;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));

beforeEach(async () => {
  fake = createFakeExpo();
  const shell = express().use(fake.router);
  server = await new Promise<Server>((resolve) => {
    const s = shell.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  db = openDb();
  clock = new Date('2026-12-05T20:00:00Z'); // 12:00 in Los Angeles
  app = createApp({
    db,
    push: createExpoClient({ baseUrl: `http://127.0.0.1:${port}`, maxRetries: 1, sleep: async () => {} }),
    now: () => clock,
    pubsubToken: 'pubsub-secret',
    receiptDelayMs: 15 * 60_000,
    adminRoutes: true,
  });
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  db.close();
});

async function register(userId: string, token: string, tz = 'America/Los_Angeles') {
  await request(app).post('/v1/devices').send({ userId, token: tok(token), platform: 'ios', tz }).expect(201);
}

function publish(messageId: string, event: unknown, token = 'pubsub-secret') {
  return request(app).post(`/pubsub/push?token=${token}`).send(makeEnvelope(messageId, event));
}

const shipped = (userId: string) => ({ type: 'order.shipped', userId, data: { orderId: '1042', carrier: 'UPS' } });
const statuses = () => (db.prepare('SELECT status FROM deliveries ORDER BY id').all() as { status: string }[]).map((r) => r.status);

describe('device API', () => {
  it('validates input', async () => {
    await request(app).post('/v1/devices').send({ userId: 'u', token: 'nope', platform: 'ios' }).expect(400);
    await request(app).post('/v1/devices').send({ userId: 'u', token: tok('healthy0001'), platform: 'web' }).expect(400);
    await request(app).post('/v1/devices').send({ userId: 'u', token: tok('healthy0001'), platform: 'ios', tz: 'Nowhere/City' }).expect(400);
    const res = await request(app).post('/v1/devices').set('content-type', 'application/json').send('{"userId":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('body is not valid JSON');
  });

  it('re-registering a disabled token moves and re-enables it', async () => {
    await register('alice', 'shared00001');
    await request(app).delete(`/v1/devices/${tok('shared00001')}`).expect(204);
    await request(app).delete(`/v1/devices/${tok('shared00001')}`).expect(404);
    await register('bob', 'shared00001');
    const row = db.prepare('SELECT user_id, disabled_at FROM devices').get() as { user_id: string; disabled_at: string | null };
    expect(row).toEqual({ user_id: 'bob', disabled_at: null });
  });

  it('validates quiet-hour preferences', async () => {
    await register('alice', 'healthy0001');
    await request(app).put('/v1/users/alice/preferences').send({ tz: 'America/Los_Angeles', quietStart: '22:00' }).expect(400);
    await request(app).put('/v1/users/alice/preferences').send({ tz: 'America/Los_Angeles', quietStart: '25:00', quietEnd: '07:00' }).expect(400);
    await request(app).put('/v1/users/ghost/preferences').send({ tz: 'UTC', quietStart: null, quietEnd: null }).expect(404);
    await request(app).put('/v1/users/alice/preferences').send({ tz: 'America/Los_Angeles', quietStart: '22:00', quietEnd: '07:00' }).expect(200);
  });
});

describe('pub/sub endpoint', () => {
  it('rejects a wrong verification token without storing anything', async () => {
    await publish('m1', shipped('alice'), 'guess').expect(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
  });

  it('fans out to every active device and ignores redelivery of the same messageId', async () => {
    await register('alice', 'phone000001');
    await register('alice', 'tablet00001');
    await register('bob', 'other000001');
    const first = await publish('m1', shipped('alice')).expect(202);
    expect(first.body).toEqual({ status: 'accepted', deliveries: 2, deferred: 0 });
    const again = await publish('m1', shipped('alice')).expect(200);
    expect(again.body).toEqual({ status: 'duplicate' });
    expect(statuses()).toEqual(['queued', 'queued']);
  });

  it('acks poison messages (2xx) so Pub/Sub stops redelivering, and records why', async () => {
    const res = await publish('bad-1', { type: 'order.shipped', userId: 'alice', data: {} }).expect(200);
    expect(res.body).toEqual({ status: 'rejected', reason: 'order.shipped needs orderId' });
    await request(app).post('/pubsub/push?token=pubsub-secret').send({ message: { messageId: 'bad-2', data: '!!!' } }).expect(200);
    await publish('bad-1', shipped('alice')).expect(200).expect({ status: 'duplicate' });
    const stats = await request(app).get('/api/stats').expect(200);
    expect(stats.body.events).toEqual({ accepted: 0, rejected: 2 });
  });

  it('returns 400 for something that is not a Pub/Sub envelope', async () => {
    await request(app).post('/pubsub/push?token=pubsub-secret').send({ type: 'order.shipped' }).expect(400);
  });
});

describe('dispatch and receipts', () => {
  it('sends, then marks delivered from receipts after the delay', async () => {
    await register('alice', 'phone000001');
    await publish('m1', shipped('alice')).expect(202);
    const d = await request(app).post('/api/dispatch').expect(200);
    expect(d.body).toMatchObject({ sent: 1, failed: 0 });
    expect(fake.sent[0]).toMatchObject({ to: tok('phone000001'), title: 'Your order shipped', ttl: 86400, sound: 'default' });

    // Too early: receipts are not asked for yet.
    expect((await request(app).post('/api/receipts')).body).toMatchObject({ checked: 0 });
    advance(15 * 60_000);
    expect((await request(app).post('/api/receipts')).body).toMatchObject({ checked: 1, delivered: 1 });
    expect(statuses()).toEqual(['delivered']);
  });

  it('batches 250 devices into requests of 100, 100 and 50', async () => {
    for (let i = 0; i < 250; i++) {
      db.prepare(`INSERT OR IGNORE INTO users (id) VALUES ('crowd')`).run();
      db.prepare(`INSERT INTO devices (token, user_id, platform, created_at) VALUES (?, 'crowd', 'android', ?)`).run(
        tok(`crowd${String(i).padStart(6, '0')}`),
        clock.toISOString(),
      );
    }
    await publish('m1', shipped('crowd')).expect(202);
    const d = await request(app).post('/api/dispatch').expect(200);
    expect(d.body.sent).toBe(250);
    expect(fake.requests.filter((r) => r.path === '/push/send').map((r) => r.count)).toEqual([100, 100, 50]);
  });

  it('disables a token on DeviceNotRegistered at send time and skips its other queued messages', async () => {
    await register('alice', 'Unregistered01');
    await publish('m1', shipped('alice'));
    await publish('m2', { type: 'reminder.due', userId: 'alice', data: { title: 'Stretch' } });
    // Dispatch only the first, so m2 is still queued when the device dies.
    db.prepare(`UPDATE deliveries SET not_before = '2099-01-01' WHERE message_id = 'm2'`).run();
    const d = await request(app).post('/api/dispatch').expect(200);
    expect(d.body).toMatchObject({ failed: 1, devicesDisabled: 1 });
    expect(statuses()).toEqual(['failed', 'skipped']);
    // New events no longer target the dead device.
    expect((await publish('m3', shipped('alice'))).body).toEqual({ status: 'accepted', deliveries: 0, deferred: 0 });
  });

  it('disables a token when the receipt says DeviceNotRegistered, fails MessageTooBig without retry', async () => {
    await register('alice', 'Gone0000001');
    await register('alice', 'TooBig00001');
    await publish('m1', shipped('alice'));
    await request(app).post('/api/dispatch').expect(200);
    advance(20 * 60_000);
    const r = await request(app).post('/api/receipts').expect(200);
    expect(r.body).toMatchObject({ checked: 2, failed: 2, devicesDisabled: 1 });
    const errs = db.prepare('SELECT error FROM deliveries ORDER BY id').all() as { error: string }[];
    expect(errs.map((e) => e.error)).toEqual(['DeviceNotRegistered', 'MessageTooBig']);
    const disabled = db.prepare('SELECT token FROM devices WHERE disabled_at IS NOT NULL').all() as { token: string }[];
    expect(disabled.map((x) => x.token)).toEqual([tok('Gone0000001')]);
  });

  it('requeues MessageRateExceeded with backoff and gives up after MAX_ATTEMPTS', async () => {
    await register('alice', 'Busy0000001');
    await publish('m1', shipped('alice'));
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      expect((await request(app).post('/api/dispatch')).body).toMatchObject({ retried: 1 });
      // Not due again until the backoff has passed.
      expect((await request(app).post('/api/dispatch')).body).toMatchObject({ sent: 0, retried: 0 });
      advance(31 * 60_000);
    }
    expect((await request(app).post('/api/dispatch')).body).toMatchObject({ failed: 1 });
    const row = db.prepare('SELECT status, attempts, error FROM deliveries').get() as { status: string; attempts: number; error: string };
    expect(row).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });
    expect(row.error).toMatch(/gave up after 5 attempts/);
  });

  it('keeps the batch queued when Expo is down, then sends it once it recovers', async () => {
    await register('alice', 'phone000001');
    await publish('m1', shipped('alice'));
    fake.failNext(2, 503); // client makes 2 tries (maxRetries 1) and both fail
    expect((await request(app).post('/api/dispatch')).body).toMatchObject({ sent: 0, retried: 1 });
    expect(statuses()).toEqual(['queued']);
    advance(60_000);
    expect((await request(app).post('/api/dispatch')).body).toMatchObject({ sent: 1 });
  });

  it('holds a normal notification through quiet hours but not a security alert', async () => {
    await register('alice', 'phone000001');
    await request(app).put('/v1/users/alice/preferences').send({ tz: 'America/Los_Angeles', quietStart: '22:00', quietEnd: '07:00' }).expect(200);
    clock = new Date('2026-12-06T07:30:00Z'); // 23:30 in LA
    expect((await publish('m1', shipped('alice'))).body).toEqual({ status: 'accepted', deliveries: 1, deferred: 1 });
    expect((await publish('m2', { type: 'security.alert', userId: 'alice', data: { device: 'Chrome' } })).body.deferred).toBe(0);

    expect((await request(app).post('/api/dispatch')).body).toMatchObject({ sent: 1 }); // only the alert
    expect(fake.sent.map((m) => m.title)).toEqual(['New sign-in']);
    clock = new Date('2026-12-06T15:00:00Z'); // 07:00 in LA
    expect((await request(app).post('/api/dispatch')).body).toMatchObject({ sent: 1 });
  });

  it('marks a ticket failed when its receipt never shows up within 24h', async () => {
    await register('alice', 'phone000001');
    await publish('m1', shipped('alice'));
    await request(app).post('/api/dispatch');
    db.prepare(`UPDATE deliveries SET ticket_id = 'lost-ticket'`).run();
    advance(60 * 60_000);
    expect((await request(app).post('/api/receipts')).body).toMatchObject({ pending: 1 });
    advance(24 * 3600_000);
    expect((await request(app).post('/api/receipts')).body).toMatchObject({ failed: 1 });
    expect(db.prepare('SELECT error FROM deliveries').get()).toEqual({ error: 'ReceiptExpired' });
  });
});

describe('admin routes', () => {
  it('are not mounted unless asked for', async () => {
    const plain = createApp({ db, push: createExpoClient(), adminRoutes: false });
    await request(plain).get('/api/stats').expect(404);
    await request(plain).post('/api/dispatch').expect(404);
  });

  it('filter deliveries by status and publish through a real envelope', async () => {
    await register('alice', 'phone000001');
    const p = await request(app).post('/api/publish').send(shipped('alice')).expect(200);
    expect(p.body).toMatchObject({ status: 'accepted', deliveries: 1 });
    expect(p.body.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await request(app).get('/api/deliveries?status=queued')).body).toHaveLength(1);
    expect((await request(app).get('/api/deliveries?status=delivered')).body).toHaveLength(0);
  });
});
