// Quiet hours are stored as local wall-clock times ("22:00" to "07:00") plus an
// IANA time zone, because that is how a user thinks about them. Turning that
// into an instant has to go through the zone's offset on that day, otherwise a
// DST change moves the window by an hour.

export interface QuietPrefs {
  tz: string;
  quietStart: string | null;
  quietEnd: string | null;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isHhMm(value: unknown): value is string {
  return typeof value === 'string' && HHMM.test(value);
}

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function wallClock(at: Date, tz: string): WallClock {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(at)) p[part.type] = part.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** Offset of `tz` from UTC at instant `at`, in milliseconds (LA in winter: -8h). */
function offsetMs(at: Date, tz: string): number {
  const w = wallClock(at, tz);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant at which the clock in `tz` reads the given wall-clock time. */
export function wallTimeToInstant(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const naive = Date.UTC(y, m - 1, d, h, mi);
  // Two passes: the first guess may sit on the other side of a DST switch.
  let t = naive - offsetMs(new Date(naive), tz);
  t = naive - offsetMs(new Date(t), tz);
  return new Date(t);
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * If `now` falls inside the user's quiet window, returns the instant the window
 * ends; otherwise null (send now). Windows may cross midnight.
 */
export function quietUntil(now: Date, prefs: QuietPrefs): Date | null {
  const { tz, quietStart, quietEnd } = prefs;
  if (!quietStart || !quietEnd || quietStart === quietEnd) return null;
  const start = minutes(quietStart);
  const end = minutes(quietEnd);
  const w = wallClock(now, tz);
  const cur = w.h * 60 + w.mi;
  const inside = start < end ? cur >= start && cur < end : cur >= start || cur < end;
  if (!inside) return null;

  let { y, m, d } = w;
  if (cur >= end) {
    // Window crossed midnight and we are in its evening half: it ends tomorrow.
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    y = next.getUTCFullYear();
    m = next.getUTCMonth() + 1;
    d = next.getUTCDate();
  }
  return wallTimeToInstant(y, m, d, Math.floor(end / 60), end % 60, tz);
}
