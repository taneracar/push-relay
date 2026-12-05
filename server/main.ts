import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp } from './app.ts';
import { openDb } from './db.ts';
import { checkReceipts, dispatchDue } from './dispatcher.ts';
import { createExpoClient } from './expoClient.ts';
import { createFakeExpo } from './fakeExpo.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT ?? 8787);
const production = process.env.NODE_ENV === 'production';
// The fake is the default so the project runs with no Expo account. Set
// FAKE_EXPO=0 to talk to the real service (EXPO_ACCESS_TOKEN if push security is on).
const useFake = process.env.FAKE_EXPO !== '0';
const receiptDelayMs = Number(process.env.RECEIPT_DELAY_MS ?? (useFake ? 0 : 15 * 60_000));
const workerMs = Number(process.env.WORKER_INTERVAL_MS ?? 0);

const db = openDb(process.env.DB_PATH ?? join(root, 'push-relay.db'));
const push = createExpoClient({
  baseUrl: useFake ? `http://127.0.0.1:${port}/fake-expo` : process.env.EXPO_BASE_URL,
  accessToken: process.env.EXPO_ACCESS_TOKEN,
});
const app = createApp({ db, push, pubsubToken: process.env.PUBSUB_VERIFICATION_TOKEN, receiptDelayMs, adminRoutes: !production || process.env.ADMIN_ROUTES === '1' });

const shell = express();
if (useFake) shell.use('/fake-expo', createFakeExpo().router);
shell.use(app);

if (!production) {
  const { createServer } = await import('vite');
  const vite = await createServer({ root: join(root, 'web'), configFile: join(root, 'vite.config.ts'), server: { middlewareMode: true }, appType: 'spa' });
  shell.use(vite.middlewares);
} else if (existsSync(join(root, 'web/dist'))) {
  shell.use(express.static(join(root, 'web/dist')));
}

shell.listen(port, () => {
  console.log(`push-relay on http://localhost:${port} (${useFake ? 'FAKE Expo push service' : 'real Expo push service'})`);
});

if (workerMs > 0) {
  const deps = { db, push, now: () => new Date(), receiptDelayMs };
  setInterval(() => {
    dispatchDue(deps)
      .then(() => checkReceipts(deps))
      .catch((err) => console.error('worker tick failed', err));
  }, workerMs).unref();
}
