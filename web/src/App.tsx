import { useCallback, useEffect, useState, type FormEvent } from 'react';

type Status = 'queued' | 'sent' | 'delivered' | 'failed' | 'skipped';

interface Stats {
  deliveries: Record<Status, number>;
  devices: { active: number; disabled: number };
  events: { accepted: number; rejected: number };
}
interface Delivery {
  id: number;
  messageId: string;
  type: string;
  userId: string;
  token: string;
  status: Status;
  title: string;
  body: string;
  attempts: number;
  notBefore: string;
  error: string | null;
}
interface EventRow {
  messageId: string;
  type: string;
  userId: string;
  receivedAt: string;
  rejectedReason: string | null;
}
interface Device {
  token: string;
  userId: string;
  platform: string;
  disabledAt: string | null;
  disabledReason: string | null;
  tz: string;
  quietStart: string | null;
  quietEnd: string | null;
}

const STATUSES: Status[] = ['queued', 'sent', 'delivered', 'failed', 'skipped'];

// These token shapes drive the FAKE push service's scripted answers.
const TOKEN_KINDS = [
  { value: 'ok', label: 'Healthy device' },
  { value: 'Unregistered', label: 'Uninstalled (fails at send)' },
  { value: 'Gone', label: 'Uninstalled (fails in receipt)' },
  { value: 'Busy', label: 'Rate limited' },
  { value: 'TooBig', label: 'Payload too big (receipt)' },
];

function makeToken(kind: string) {
  const rand = Math.random().toString(36).slice(2, 12);
  return `ExponentPushToken[${kind === 'ok' ? 'demo' : kind}${rand}]`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...init });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(json?.error ?? `${res.status}`);
  return json as T;
}

function shortToken(t: string) {
  const inner = t.slice(t.indexOf('[') + 1, -1);
  return inner.length > 14 ? `${inner.slice(0, 12)}…` : inner;
}

function time(iso: string) {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function App() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [filter, setFilter] = useState<Status | 'all'>('all');
  const [log, setLog] = useState<string>('Register a device, publish an event, then run the dispatcher.');
  const [busy, setBusy] = useState(false);

  const [userId, setUserId] = useState('user-1');
  const [platform, setPlatform] = useState<'ios' | 'android'>('ios');
  const [kind, setKind] = useState('ok');

  const [tz, setTz] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [quietOn, setQuietOn] = useState(true);
  const [quietStart, setQuietStart] = useState('22:00');
  const [quietEnd, setQuietEnd] = useState('07:00');

  const [eventType, setEventType] = useState('message.created');
  const [text, setText] = useState('Leg day moved to 6pm, see you there?');

  const refresh = useCallback(async () => {
    const q = filter === 'all' ? '' : `?status=${filter}`;
    const [s, d, e, v] = await Promise.all([
      api<Stats>('/api/stats'),
      api<Delivery[]>(`/api/deliveries${q}`),
      api<EventRow[]>('/api/events'),
      api<Device[]>('/api/devices'),
    ]);
    setStats(s);
    setDeliveries(d);
    setEvents(e);
    setDevices(v);
  }, [filter]);

  useEffect(() => {
    refresh().catch((err) => setLog(`Could not load: ${err.message}`));
  }, [refresh]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      const out = await fn();
      setLog(`${label}: ${JSON.stringify(out)}`);
      await refresh();
    } catch (err) {
      setLog(`${label} failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  function registerDevice(e: FormEvent) {
    e.preventDefault();
    run('Register device', () =>
      api('/v1/devices', { method: 'POST', body: JSON.stringify({ userId, platform, token: makeToken(kind), tz }) }),
    );
  }

  function savePrefs(e: FormEvent) {
    e.preventDefault();
    run('Save quiet hours', () =>
      api(`/v1/users/${encodeURIComponent(userId)}/preferences`, {
        method: 'PUT',
        body: JSON.stringify({ tz, quietStart: quietOn ? quietStart : null, quietEnd: quietOn ? quietEnd : null }),
      }),
    );
  }

  function publish(e: FormEvent) {
    e.preventDefault();
    const data: Record<string, Record<string, string>> = {
      'message.created': { from: 'Coach Dana', text, threadId: 't-42' },
      'order.shipped': { orderId: '1042', carrier: 'UPS' },
      'reminder.due': { title: text },
      'security.alert': { device: 'Chrome on macOS' },
      'broken.event': {},
    };
    run('Publish', () => api('/api/publish', { method: 'POST', body: JSON.stringify({ type: eventType, userId, data: data[eventType] }) }));
  }

  return (
    <div className="page">
      <header className="top">
        <div>
          <h1>push-relay</h1>
          <p className="sub">Pub/Sub events in, Expo push notifications out</p>
        </div>
        <span className="badge" title="No real notifications are sent">
          FAKE Expo service
        </span>
      </header>

      <section className="tiles" aria-label="Totals">
        {STATUSES.map((s) => (
          <div key={s} className={`tile tile-${s}`}>
            <span className="tile-n">{stats?.deliveries[s] ?? '–'}</span>
            <span className="tile-l">{s}</span>
          </div>
        ))}
        <div className="tile">
          <span className="tile-n">{stats ? `${stats.devices.active}/${stats.devices.active + stats.devices.disabled}` : '–'}</span>
          <span className="tile-l">devices live</span>
        </div>
      </section>

      <div className="grid">
        <form className="card" onSubmit={registerDevice}>
          <h2>1 · Register a device</h2>
          <label>
            User
            <input value={userId} onChange={(e) => setUserId(e.target.value)} required />
          </label>
          <div className="row">
            <label>
              Platform
              <select value={platform} onChange={(e) => setPlatform(e.target.value as 'ios' | 'android')}>
                <option value="ios">iOS</option>
                <option value="android">Android</option>
              </select>
            </label>
            <label>
              Fake device behaviour
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                {TOKEN_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <button disabled={busy}>Register</button>
        </form>

        <form className="card" onSubmit={savePrefs}>
          <h2>2 · Quiet hours</h2>
          <label>
            Time zone
            <input value={tz} onChange={(e) => setTz(e.target.value)} required />
          </label>
          <label className="check">
            <input type="checkbox" checked={quietOn} onChange={(e) => setQuietOn(e.target.checked)} /> Hold notifications overnight
          </label>
          <div className="row">
            <label>
              From
              <input type="time" value={quietStart} disabled={!quietOn} onChange={(e) => setQuietStart(e.target.value)} />
            </label>
            <label>
              Until
              <input type="time" value={quietEnd} disabled={!quietOn} onChange={(e) => setQuietEnd(e.target.value)} />
            </label>
          </div>
          <button disabled={busy}>Save for {userId}</button>
        </form>

        <form className="card" onSubmit={publish}>
          <h2>3 · Publish an event</h2>
          <label>
            Event type
            <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
              <option value="message.created">message.created</option>
              <option value="order.shipped">order.shipped</option>
              <option value="reminder.due">reminder.due</option>
              <option value="security.alert">security.alert (ignores quiet hours)</option>
              <option value="broken.event">broken.event (poison message)</option>
            </select>
          </label>
          {(eventType === 'message.created' || eventType === 'reminder.due') && (
            <label>
              Text
              <input value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          )}
          <button disabled={busy}>Publish for {userId}</button>
        </form>

        <div className="card">
          <h2>4 · Run the worker</h2>
          <p className="hint">In production a scheduler calls these every few seconds.</p>
          <div className="row">
            <button disabled={busy} onClick={() => run('Dispatch', () => api('/api/dispatch', { method: 'POST' }))}>
              Send due
            </button>
            <button disabled={busy} className="secondary" onClick={() => run('Receipts', () => api('/api/receipts', { method: 'POST' }))}>
              Check receipts
            </button>
          </div>
          <output className="log" aria-live="polite">
            {log}
          </output>
        </div>
      </div>

      <section className="card wide">
        <div className="table-head">
          <h2>Deliveries</h2>
          <div className="chips" role="group" aria-label="Filter by status">
            {(['all', ...STATUSES] as const).map((s) => (
              <button key={s} className={`chip ${filter === s ? 'on' : ''}`} aria-pressed={filter === s} onClick={() => setFilter(s)}>
                {s}
              </button>
            ))}
          </div>
        </div>
        {deliveries.length === 0 ? (
          <p className="empty">No deliveries{filter === 'all' ? ' yet' : ` with status ${filter}`}.</p>
        ) : (
          <ul className="deliveries">
            {deliveries.map((d) => (
              <li key={d.id}>
                <span className={`status s-${d.status}`}>{d.status}</span>
                <div className="what">
                  <strong>{d.title}</strong> <span className="muted">{d.body}</span>
                  <div className="meta">
                    {d.type} · {d.userId} · {shortToken(d.token)} · try {d.attempts}
                    {d.status === 'queued' && <> · not before {time(d.notBefore)}</>}
                  </div>
                  {d.error && <div className="err">{d.error}</div>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid two">
        <section className="card">
          <h2>Devices</h2>
          {devices.length === 0 ? (
            <p className="empty">None registered.</p>
          ) : (
            <ul className="plain">
              {devices.map((v) => (
                <li key={v.token}>
                  <span className={v.disabledAt ? 'dot off' : 'dot'} aria-hidden /> {shortToken(v.token)} · {v.userId} · {v.platform}
                  {v.disabledAt && <span className="err"> · disabled: {v.disabledReason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="card">
          <h2>Recent events</h2>
          {events.length === 0 ? (
            <p className="empty">Nothing published.</p>
          ) : (
            <ul className="plain">
              {events.map((e) => (
                <li key={e.messageId}>
                  {e.type} · {e.userId || '?'} · {time(e.receivedAt)}
                  {e.rejectedReason && <span className="err"> · acked but rejected: {e.rejectedReason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
