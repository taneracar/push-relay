import { describe, expect, it } from 'vitest';
import { isHhMm, isValidTimeZone, quietUntil, wallTimeToInstant } from '../server/quietHours.ts';

const LA = 'America/Los_Angeles';
const night = { tz: LA, quietStart: '22:00', quietEnd: '07:00' };

describe('quietUntil', () => {
  it('returns null outside the window', () => {
    // 2026-12-05 15:00 in LA (UTC-8)
    expect(quietUntil(new Date('2026-12-05T23:00:00Z'), night)).toBeNull();
  });

  it('holds an evening message until 07:00 the next local morning', () => {
    // 23:30 LA on Dec 5 -> 07:00 LA on Dec 6 = 15:00Z
    expect(quietUntil(new Date('2026-12-06T07:30:00Z'), night)?.toISOString()).toBe('2026-12-06T15:00:00.000Z');
  });

  it('holds an after-midnight message until 07:00 the same local day', () => {
    // 03:10 LA on Dec 6 -> 07:00 LA Dec 6
    expect(quietUntil(new Date('2026-12-06T11:10:00Z'), night)?.toISOString()).toBe('2026-12-06T15:00:00.000Z');
  });

  it('treats the start minute as inside and the end minute as outside', () => {
    expect(quietUntil(new Date('2026-12-06T06:00:00Z'), night)).not.toBeNull(); // 22:00 LA
    expect(quietUntil(new Date('2026-12-06T15:00:00Z'), night)).toBeNull(); // 07:00 LA
  });

  it('uses the offset of the morning it ends on when DST starts overnight', () => {
    // US DST starts 2027-03-14 at 02:00. 23:00 PST on Mar 13 = 07:00Z Mar 14.
    // 07:00 PDT (UTC-7) on Mar 14 = 14:00Z, not 15:00Z.
    expect(quietUntil(new Date('2027-03-14T07:00:00Z'), night)?.toISOString()).toBe('2027-03-14T14:00:00.000Z');
  });

  it('uses the offset of the morning it ends on when DST ends overnight', () => {
    // DST ends 2026-11-01. 23:00 PDT Oct 31 = 06:00Z Nov 1; 07:00 PST Nov 1 = 15:00Z.
    expect(quietUntil(new Date('2026-11-01T06:00:00Z'), night)?.toISOString()).toBe('2026-11-01T15:00:00.000Z');
  });

  it('supports a daytime window that does not cross midnight', () => {
    const lunch = { tz: 'Europe/Istanbul', quietStart: '12:00', quietEnd: '13:30' };
    // 12:15 Istanbul (UTC+3) -> 13:30 local = 10:30Z
    expect(quietUntil(new Date('2026-12-05T09:15:00Z'), lunch)?.toISOString()).toBe('2026-12-05T10:30:00.000Z');
    expect(quietUntil(new Date('2026-12-05T11:00:00Z'), lunch)).toBeNull();
  });

  it('rolls over month and year ends', () => {
    // 23:00 Istanbul on Dec 31 -> 07:00 Jan 1 2027 = 04:00Z
    const prefs = { tz: 'Europe/Istanbul', quietStart: '22:00', quietEnd: '07:00' };
    expect(quietUntil(new Date('2026-12-31T20:00:00Z'), prefs)?.toISOString()).toBe('2027-01-01T04:00:00.000Z');
  });

  it('is off when either bound is missing or both are equal', () => {
    const t = new Date('2026-12-06T07:30:00Z');
    expect(quietUntil(t, { tz: LA, quietStart: null, quietEnd: '07:00' })).toBeNull();
    expect(quietUntil(t, { tz: LA, quietStart: '07:00', quietEnd: '07:00' })).toBeNull();
  });
});

describe('helpers', () => {
  it('converts wall time to an instant in a zone', () => {
    expect(wallTimeToInstant(2026, 7, 4, 9, 0, LA).toISOString()).toBe('2026-07-04T16:00:00.000Z');
    expect(wallTimeToInstant(2026, 1, 4, 9, 0, LA).toISOString()).toBe('2026-01-04T17:00:00.000Z');
  });

  it('validates HH:MM and time zones', () => {
    expect(['00:00', '07:30', '23:59'].every(isHhMm)).toBe(true);
    expect(['24:00', '7:30', '07:60', 'noon', 730].some(isHhMm)).toBe(false);
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});
