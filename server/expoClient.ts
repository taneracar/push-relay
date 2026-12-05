// Minimal client for the Expo Push Service HTTP API
// (POST /push/send with up to 100 messages, POST /push/getReceipts with ids).
// Written against fetch so tests can point it at the in-process fake.

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  priority: 'default' | 'high';
  sound?: 'default';
  ttl?: number;
}

export interface PushError {
  status: 'error';
  message: string;
  details?: { error?: string };
}

export type PushTicket = { status: 'ok'; id: string } | PushError;
export type PushReceipt = { status: 'ok' } | PushError;

export interface PushClient {
  send(messages: PushMessage[]): Promise<PushTicket[]>;
  receipts(ids: string[]): Promise<Record<string, PushReceipt>>;
}

export class PushHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'PushHttpError';
    this.status = status;
  }
}

export interface ExpoClientOptions {
  baseUrl?: string;
  accessToken?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const EXPO_BASE_URL = 'https://exp.host/--/api/v2';
export const SEND_CHUNK = 100;
export const RECEIPT_CHUNK = 1000;

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Retry-After in seconds (the form Expo uses), capped; null if absent or unparseable. */
export function retryAfterMs(header: string | null, capMs: number): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, capMs);
}

export function createExpoClient(opts: ExpoClientOptions = {}): PushClient {
  const baseUrl = (opts.baseUrl ?? EXPO_BASE_URL).replace(/\/$/, '');
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelay = opts.baseDelayMs ?? 500;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;

  async function post<T>(path: string, body: unknown): Promise<T> {
    let lastError: Error = new Error('no attempt made');
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            ...(opts.accessToken ? { authorization: `Bearer ${opts.accessToken}` } : {}),
          },
          body: JSON.stringify(body),
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < maxRetries) await sleep(Math.min(maxDelay, baseDelay * 2 ** attempt * random()));
        continue;
      }
      if (res.ok) {
        const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
        if (json.errors?.length) throw new PushHttpError(res.status, json.errors.map((e) => e.message).join('; '));
        if (json.data === undefined) throw new PushHttpError(res.status, 'response has no data');
        return json.data;
      }
      const text = await res.text().catch(() => '');
      lastError = new PushHttpError(res.status, `Expo ${path} returned ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
      if (!retryable(res.status)) throw lastError;
      if (attempt < maxRetries) {
        // Full jitter, unless the server told us how long to wait.
        const wait = retryAfterMs(res.headers.get('retry-after'), maxDelay) ?? Math.min(maxDelay, baseDelay * 2 ** attempt * random());
        await sleep(wait);
      }
    }
    throw lastError;
  }

  return {
    async send(messages) {
      if (messages.length > SEND_CHUNK) throw new RangeError(`at most ${SEND_CHUNK} messages per request`);
      const tickets = await post<PushTicket[]>('/push/send', messages);
      if (!Array.isArray(tickets) || tickets.length !== messages.length) {
        throw new PushHttpError(200, `expected ${messages.length} tickets, got ${Array.isArray(tickets) ? tickets.length : 'none'}`);
      }
      return tickets;
    },
    async receipts(ids) {
      if (ids.length > RECEIPT_CHUNK) throw new RangeError(`at most ${RECEIPT_CHUNK} ids per request`);
      return post<Record<string, PushReceipt>>('/push/getReceipts', { ids });
    },
  };
}
