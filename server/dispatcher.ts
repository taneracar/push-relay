import { tx, type Db, type DeliveryStatus } from './db.ts';
import { chunk } from './tokens.ts';
import { quietUntil } from './quietHours.ts';
import { render, type DomainEvent } from './templates.ts';
import { RECEIPT_CHUNK, SEND_CHUNK, type PushClient, type PushError, type PushMessage } from './expoClient.ts';

export const MAX_ATTEMPTS = 5;
/** Expo keeps receipts for about 24 hours; after that a missing receipt will never appear. */
export const RECEIPT_TTL_MS = 24 * 3600 * 1000;

export interface DispatchDeps {
  db: Db;
  push: PushClient;
  now: () => Date;
  /** How long to wait after sending before asking for receipts (Expo suggests ~15 min). */
  receiptDelayMs: number;
}

export type IngestResult =
  | { status: 'accepted'; deliveries: number; deferred: number }
  | { status: 'duplicate' }
  | { status: 'rejected'; reason: string };

/** Backoff between attempts for a single delivery: 30s, 1m, 2m, 4m ... capped at 30m. */
export function retryDelayMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000);
}

const iso = (d: Date) => d.toISOString();

/**
 * Stores the event and fans it out into one queued delivery per active device.
 * Idempotent on messageId: a redelivered Pub/Sub message changes nothing.
 * Rejected (poison) events are stored too, so a duplicate of one is also a no-op.
 */
export function ingestEvent(db: Db, messageId: string, event: DomainEvent | null, payloadError: string | null, now: Date): IngestResult {
  return tx(db, () => {
    const seen = db.prepare('SELECT 1 FROM events WHERE message_id = ?').get(messageId);
    if (seen) return { status: 'duplicate' } as const;

    const rendered = event ? render(event) : null;
    const reason = payloadError ?? (rendered && !rendered.ok ? rendered.reason : null);
    db.prepare('INSERT INTO events (message_id, type, user_id, payload, received_at, rejected_reason) VALUES (?, ?, ?, ?, ?, ?)').run(
      messageId,
      event?.type ?? 'unknown',
      event?.userId ?? '',
      JSON.stringify(event?.data ?? null),
      iso(now),
      reason,
    );
    if (reason || !rendered || !rendered.ok || !event) return { status: 'rejected', reason: reason ?? 'unrenderable' } as const;

    const n = rendered.value;
    const user = db.prepare('SELECT tz, quiet_start, quiet_end FROM users WHERE id = ?').get(event.userId) as
      | { tz: string; quiet_start: string | null; quiet_end: string | null }
      | undefined;
    const until = user && !n.bypassQuietHours ? quietUntil(now, { tz: user.tz, quietStart: user.quiet_start, quietEnd: user.quiet_end }) : null;
    const notBefore = until ?? now;

    const devices = db.prepare('SELECT token FROM devices WHERE user_id = ? AND disabled_at IS NULL ORDER BY created_at').all(event.userId) as {
      token: string;
    }[];
    const insert = db.prepare(
      `INSERT INTO deliveries (message_id, token, status, title, body, data, priority, ttl, not_before, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const { token } of devices) {
      insert.run(messageId, token, n.title, n.body, JSON.stringify(n.data), n.priority, n.ttl ?? null, iso(notBefore), iso(now));
    }
    return { status: 'accepted', deliveries: devices.length, deferred: until ? devices.length : 0 } as const;
  });
}

interface DueRow {
  id: number;
  token: string;
  title: string;
  body: string;
  data: string;
  priority: 'default' | 'high';
  ttl: number | null;
  attempts: number;
  disabled_at: string | null;
}

function disableDevice(db: Db, token: string, reason: string, now: Date) {
  db.prepare('UPDATE devices SET disabled_at = ?, disabled_reason = ? WHERE token = ? AND disabled_at IS NULL').run(iso(now), reason, token);
  // Anything still waiting for that token will never arrive.
  db.prepare(`UPDATE deliveries SET status = 'skipped', error = ?, updated_at = ? WHERE token = ? AND status = 'queued'`).run(
    `device disabled: ${reason}`,
    iso(now),
    token,
  );
}

function setStatus(db: Db, id: number, status: DeliveryStatus, now: Date, extra: { error?: string | null; ticketId?: string | null; sentAt?: string | null } = {}) {
  db.prepare('UPDATE deliveries SET status = ?, error = ?, ticket_id = COALESCE(?, ticket_id), sent_at = COALESCE(?, sent_at), updated_at = ? WHERE id = ?').run(
    status,
    extra.error ?? null,
    extra.ticketId ?? null,
    extra.sentAt ?? null,
    iso(now),
    id,
  );
}

/** Puts a delivery back in the queue with backoff, or fails it after MAX_ATTEMPTS. */
function retryLater(db: Db, id: number, attempts: number, error: string, now: Date) {
  if (attempts >= MAX_ATTEMPTS) {
    setStatus(db, id, 'failed', now, { error: `${error} (gave up after ${attempts} attempts)` });
    return 'failed' as const;
  }
  db.prepare(`UPDATE deliveries SET status = 'queued', attempts = ?, not_before = ?, ticket_id = NULL, sent_at = NULL, error = ?, updated_at = ? WHERE id = ?`).run(
    attempts,
    iso(new Date(now.getTime() + retryDelayMs(attempts))),
    error,
    iso(now),
    id,
  );
  return 'retry' as const;
}

function errorCode(e: PushError): string {
  return e.details?.error ?? e.message;
}

export interface DispatchSummary {
  sent: number;
  failed: number;
  retried: number;
  skipped: number;
  devicesDisabled: number;
}

/** Sends every due queued delivery, 100 per request. */
export async function dispatchDue(deps: DispatchDeps, limit = 1000): Promise<DispatchSummary> {
  const { db, push } = deps;
  const summary: DispatchSummary = { sent: 0, failed: 0, retried: 0, skipped: 0, devicesDisabled: 0 };
  const now = deps.now();
  const due = db
    .prepare(
      `SELECT d.id, d.token, d.title, d.body, d.data, d.priority, d.ttl, d.attempts, v.disabled_at
       FROM deliveries d JOIN devices v ON v.token = d.token
       WHERE d.status = 'queued' AND d.not_before <= ? ORDER BY d.id LIMIT ?`,
    )
    .all(iso(now), limit) as unknown as DueRow[];

  const live: DueRow[] = [];
  for (const row of due) {
    if (row.disabled_at) {
      setStatus(db, row.id, 'skipped', now, { error: 'device disabled before send' });
      summary.skipped++;
    } else live.push(row);
  }

  for (const batch of chunk(live, SEND_CHUNK)) {
    const messages: PushMessage[] = batch.map((r) => ({
      to: r.token,
      title: r.title,
      body: r.body,
      data: JSON.parse(r.data),
      priority: r.priority,
      sound: 'default',
      ...(r.ttl !== null ? { ttl: r.ttl } : {}),
    }));
    let tickets;
    try {
      tickets = await push.send(messages);
    } catch (err) {
      // The whole request failed even after the client's own retries.
      const message = err instanceof Error ? err.message : String(err);
      tx(db, () => {
        for (const r of batch) (retryLater(db, r.id, r.attempts + 1, message, now) === 'failed' ? summary.failed++ : summary.retried++);
      });
      continue;
    }
    tx(db, () => {
      batch.forEach((r, i) => {
        const t = tickets[i];
        const attempts = r.attempts + 1;
        db.prepare('UPDATE deliveries SET attempts = ? WHERE id = ?').run(attempts, r.id);
        if (t.status === 'ok') {
          setStatus(db, r.id, 'sent', now, { ticketId: t.id, sentAt: iso(now) });
          summary.sent++;
          return;
        }
        const code = errorCode(t);
        if (code === 'DeviceNotRegistered') {
          setStatus(db, r.id, 'failed', now, { error: code });
          disableDevice(db, r.token, code, now);
          summary.failed++;
          summary.devicesDisabled++;
        } else if (code === 'MessageRateExceeded') {
          retryLater(db, r.id, attempts, code, now) === 'failed' ? summary.failed++ : summary.retried++;
        } else {
          setStatus(db, r.id, 'failed', now, { error: code });
          summary.failed++;
        }
      });
    });
  }
  return summary;
}

export interface ReceiptSummary {
  checked: number;
  delivered: number;
  failed: number;
  retried: number;
  pending: number;
  devicesDisabled: number;
}

/** Asks Expo what happened to tickets old enough to have a receipt. */
export async function checkReceipts(deps: DispatchDeps): Promise<ReceiptSummary> {
  const { db, push } = deps;
  const now = deps.now();
  const summary: ReceiptSummary = { checked: 0, delivered: 0, failed: 0, retried: 0, pending: 0, devicesDisabled: 0 };
  const cutoff = iso(new Date(now.getTime() - deps.receiptDelayMs));
  const rows = db
    .prepare(`SELECT id, token, ticket_id, sent_at, attempts FROM deliveries WHERE status = 'sent' AND sent_at <= ? ORDER BY id`)
    .all(cutoff) as { id: number; token: string; ticket_id: string; sent_at: string; attempts: number }[];

  for (const batch of chunk(rows, RECEIPT_CHUNK)) {
    const receipts = await push.receipts(batch.map((r) => r.ticket_id));
    tx(db, () => {
      for (const r of batch) {
        summary.checked++;
        const receipt = receipts[r.ticket_id];
        if (!receipt) {
          if (now.getTime() - Date.parse(r.sent_at) > RECEIPT_TTL_MS) {
            setStatus(db, r.id, 'failed', now, { error: 'ReceiptExpired' });
            summary.failed++;
          } else summary.pending++;
          continue;
        }
        if (receipt.status === 'ok') {
          setStatus(db, r.id, 'delivered', now);
          summary.delivered++;
          continue;
        }
        const code = errorCode(receipt);
        if (code === 'DeviceNotRegistered') {
          setStatus(db, r.id, 'failed', now, { error: code });
          disableDevice(db, r.token, code, now);
          summary.failed++;
          summary.devicesDisabled++;
        } else if (code === 'MessageRateExceeded') {
          retryLater(db, r.id, r.attempts, code, now) === 'failed' ? summary.failed++ : summary.retried++;
        } else {
          // MessageTooBig, InvalidCredentials, MismatchSenderId: resending will not help.
          setStatus(db, r.id, 'failed', now, { error: code });
          summary.failed++;
        }
      }
    });
  }
  return summary;
}

export function stats(db: Db) {
  const byStatus = Object.fromEntries(
    (db.prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status').all() as { status: string; n: number }[]).map((r) => [r.status, r.n]),
  );
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    deliveries: { queued: 0, sent: 0, delivered: 0, failed: 0, skipped: 0, ...byStatus },
    devices: {
      active: one('SELECT COUNT(*) AS n FROM devices WHERE disabled_at IS NULL'),
      disabled: one('SELECT COUNT(*) AS n FROM devices WHERE disabled_at IS NOT NULL'),
    },
    events: {
      accepted: one('SELECT COUNT(*) AS n FROM events WHERE rejected_reason IS NULL'),
      rejected: one('SELECT COUNT(*) AS n FROM events WHERE rejected_reason IS NOT NULL'),
    },
  };
}
