// Smoke test of the built app: Express + SQLite + the FAKE Expo service on a
// real port, plus the compiled dashboard. Run after `npm run build`.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { createExpoClient, type PushClient } from '../server/expoClient.ts';
import { createFakeExpo } from '../server/fakeExpo.ts';

// The port is only known after listen(), so the client is created lazily.
let inner: PushClient | null = null;
const push: PushClient = {
  send: (m) => inner!.send(m),
  receipts: (ids) => inner!.receipts(ids),
};

const shell = express();
shell.use('/fake-expo', createFakeExpo().router);
shell.use(createApp({ db: openDb(), push, receiptDelayMs: 0, adminRoutes: true }));
shell.use(express.static(new URL('../web/dist', import.meta.url).pathname));

const srv = shell.listen(0, '127.0.0.1', async () => {
  try {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    inner = createExpoClient({ baseUrl: `${base}/fake-expo` });
    const call = async (path: string, body?: unknown) => {
      const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
      const res = await fetch(base + path, init);
      return { status: res.status, json: await res.json() };
    };

    const html = await (await fetch(base + '/')).text();
    assert.ok(html.includes('<div id="root">'), 'dashboard index.html is served');

    for (const t of ['demo1234567890', 'Gone1234567890', 'Unregistered123']) {
      const r = await call('/v1/devices', { userId: 'u1', platform: 'ios', token: `ExponentPushToken[${t}]`, tz: 'America/Los_Angeles' });
      assert.equal(r.status, 201);
    }
    const pub = await call('/api/publish', { type: 'message.created', userId: 'u1', data: { from: 'Dana', text: 'hi', threadId: 't' } });
    assert.equal(pub.json.status, 'accepted');
    assert.equal(pub.json.deliveries, 3);
    assert.deepEqual((await call('/api/dispatch', {})).json, { sent: 2, failed: 1, retried: 0, skipped: 0, devicesDisabled: 1 });
    assert.deepEqual((await call('/api/receipts', {})).json, { checked: 2, delivered: 1, failed: 1, retried: 0, pending: 0, devicesDisabled: 1 });
    const stats = (await call('/api/stats')).json;
    assert.deepEqual(stats.devices, { active: 1, disabled: 2 });
    console.log('smoke ok:', JSON.stringify(stats));
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    srv.close();
  }
});
