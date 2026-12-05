import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { checkReceipts, dispatchDue, ingestEvent, stats, type DispatchDeps } from './dispatcher.ts';
import type { PushClient } from './expoClient.ts';
import { makeEnvelope, parseEnvelope, tokenMatches } from './pubsub.ts';
import { isHhMm, isValidTimeZone } from './quietHours.ts';
import { isExpoPushToken } from './tokens.ts';
import { EVENT_TYPES } from './templates.ts';

export interface AppOptions {
  db: Db;
  push: PushClient;
  now?: () => Date;
  /** Shared secret Pub/Sub must send as ?token=. Unset = no check (local only). */
  pubsubToken?: string;
  receiptDelayMs?: number;
  /** Dashboard + manual worker routes under /api. Off in production unless asked for. */
  adminRoutes?: boolean;
}

const STATUSES = new Set(['queued', 'sent', 'delivered', 'failed', 'skipped']);

function bad(res: Response, message: string, status = 400) {
  res.status(status).json({ error: message });
}

export function createApp(opts: AppOptions): Express {
  const { db } = opts;
  const now = opts.now ?? (() => new Date());
  const deps: DispatchDeps = { db, push: opts.push, now, receiptDelayMs: opts.receiptDelayMs ?? 15 * 60_000 };
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/healthz', (_req, res) => {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  });

  // --- device registration (called by the mobile app after getExpoPushTokenAsync) ---
  app.post('/v1/devices', (req, res) => {
    const { userId, token, platform, tz } = req.body ?? {};
    if (typeof userId !== 'string' || userId.trim() === '' || userId.length > 128) return bad(res, 'userId is required');
    if (!isExpoPushToken(token)) return bad(res, 'token must be an Expo push token');
    if (platform !== 'ios' && platform !== 'android') return bad(res, 'platform must be ios or android');
    if (tz !== undefined && !isValidTimeZone(tz)) return bad(res, 'tz must be an IANA time zone');
    const at = now().toISOString();
    tx(db, () => {
      db.prepare('INSERT INTO users (id, tz) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET tz = COALESCE(?, tz)').run(userId, tz ?? 'UTC', tz ?? null);
      // Same token re-registered (reinstall, account switch): move it and re-enable it.
      db.prepare(
        `INSERT INTO devices (token, user_id, platform, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, disabled_at = NULL, disabled_reason = NULL`,
      ).run(token, userId, platform, at);
    });
    res.status(201).json({ token, userId, platform });
  });

  app.delete('/v1/devices/:token', (req, res) => {
    const r = db
      .prepare(`UPDATE devices SET disabled_at = ?, disabled_reason = 'unregistered by app' WHERE token = ? AND disabled_at IS NULL`)
      .run(now().toISOString(), req.params.token);
    if (r.changes === 0) return bad(res, 'no active device with that token', 404);
    res.status(204).end();
  });

  app.put('/v1/users/:id/preferences', (req, res) => {
    const { tz, quietStart, quietEnd } = req.body ?? {};
    if (!isValidTimeZone(tz)) return bad(res, 'tz must be an IANA time zone');
    const off = quietStart === null && quietEnd === null;
    if (!off && (!isHhMm(quietStart) || !isHhMm(quietEnd))) return bad(res, 'quietStart and quietEnd must both be HH:MM, or both null');
    const r = db.prepare('UPDATE users SET tz = ?, quiet_start = ?, quiet_end = ? WHERE id = ?').run(tz, quietStart, quietEnd, req.params.id);
    if (r.changes === 0) return bad(res, 'unknown user', 404);
    res.json({ id: req.params.id, tz, quietStart, quietEnd });
  });

  // --- Pub/Sub push subscription endpoint ---
  app.post('/pubsub/push', (req, res) => {
    if (opts.pubsubToken && !tokenMatches(opts.pubsubToken, req.query.token)) return bad(res, 'bad verification token', 401);
    const parsed = parseEnvelope(req.body);
    // Not a Pub/Sub envelope at all: tell the caller. (Pub/Sub itself never sends this.)
    if (!parsed.ok) return bad(res, parsed.reason);
    const { messageId, event, payloadError } = parsed.value;
    const result = ingestEvent(db, messageId, event, payloadError, now());
    // 2xx acks the message. Poison messages are acked too (and recorded), or
    // Pub/Sub would redeliver them until the retention period runs out.
    res.status(result.status === 'accepted' ? 202 : 200).json(result);
  });

  if (opts.adminRoutes) {
    app.get('/api/stats', (_req, res) => res.json(stats(db)));

    app.get('/api/deliveries', (req, res) => {
      const status = typeof req.query.status === 'string' && STATUSES.has(req.query.status) ? req.query.status : null;
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const rows = db
        .prepare(
          `SELECT d.id, d.message_id AS messageId, e.type, e.user_id AS userId, d.token, d.status, d.title, d.body,
                  d.attempts, d.not_before AS notBefore, d.error, d.updated_at AS updatedAt
           FROM deliveries d JOIN events e ON e.message_id = d.message_id
           WHERE (? IS NULL OR d.status = ?) ORDER BY d.id DESC LIMIT ?`,
        )
        .all(status, status, limit);
      res.json(rows);
    });

    app.get('/api/events', (_req, res) => {
      res.json(
        db
          .prepare(
            `SELECT message_id AS messageId, type, user_id AS userId, received_at AS receivedAt, rejected_reason AS rejectedReason
             FROM events ORDER BY received_at DESC, rowid DESC LIMIT 20`,
          )
          .all(),
      );
    });

    app.get('/api/devices', (_req, res) => {
      res.json(
        db
          .prepare(
            `SELECT d.token, d.user_id AS userId, d.platform, d.disabled_at AS disabledAt, d.disabled_reason AS disabledReason,
                    u.tz, u.quiet_start AS quietStart, u.quiet_end AS quietEnd
             FROM devices d JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC LIMIT 50`,
          )
          .all(),
      );
    });

    app.get('/api/event-types', (_req, res) => res.json(EVENT_TYPES));

    // Local stand-in for `gcloud pubsub topics publish`: wraps the event in a
    // real push envelope and runs it through the same handler path.
    app.post('/api/publish', (req, res) => {
      const env = makeEnvelope(randomUUID(), req.body);
      const parsed = parseEnvelope(env);
      if (!parsed.ok) return bad(res, parsed.reason);
      res.json({ messageId: parsed.value.messageId, ...ingestEvent(db, parsed.value.messageId, parsed.value.event, parsed.value.payloadError, now()) });
    });

    // In production a scheduler (Cloud Scheduler, cron) calls these; here the dashboard does.
    app.post('/api/dispatch', async (_req, res, next) => {
      try {
        res.json(await dispatchDue(deps));
      } catch (err) {
        next(err);
      }
    });
    app.post('/api/receipts', async (_req, res, next) => {
      try {
        res.json(await checkReceipts(deps));
      } catch (err) {
        next(err);
      }
    });
  }

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.parse.failed') return bad(res, 'body is not valid JSON');
    if (err.type === 'entity.too.large') return bad(res, 'body too large', 413);
    console.error(err);
    // 500 makes Pub/Sub retry, which is right for a fault on our side.
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}
