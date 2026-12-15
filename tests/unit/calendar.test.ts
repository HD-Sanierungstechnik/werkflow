import { describe, expect, it } from 'vitest';
import { easterSunday, germanNationwideHolidays, isInSendWindow, nextSendTime } from '../../src/domain/calendar.js';
import { DEFAULT_SETTINGS } from '../../src/domain/types.js';

const w = DEFAULT_SETTINGS.sendWindow;

describe('Versandfenster und Feiertage', () => {
  it('berechnet Ostern korrekt', () => {
    expect(easterSunday(2026)).toEqual({ month: 4, day: 5 });
    expect(easterSunday(2027)).toEqual({ month: 3, day: 28 });
  });
  it('kennt bewegliche Feiertage 2026', () => {
    const h = germanNationwideHolidays(2026);
    for (const d of ['4-3', '4-6', '5-14', '5-25', '12-24', '10-3']) expect(h.has(d)).toBe(true);
  });
  it('sendet nicht am Wochenende, nachts oder an Feiertagen (Berliner Zeit)', () => {
    expect(isInSendWindow(new Date('2026-03-04T09:00:00Z'), w)).toBe(true); // Mi 10:00
    expect(isInSendWindow(new Date('2026-03-07T09:00:00Z'), w)).toBe(false); // Sa
    expect(isInSendWindow(new Date('2026-03-04T17:30:00Z'), w)).toBe(false); // Mi 18:30
    expect(isInSendWindow(new Date('2026-04-06T08:00:00Z'), w)).toBe(false); // Ostermontag
    expect(isInSendWindow(new Date('2026-07-01T06:30:00Z'), w)).toBe(true); // Sommerzeit: 08:30
  });
  it('verschiebt auf den nächsten erlaubten Zeitpunkt', () => {
    // Freitag 23.12.2026 abends → 24.–27. gesperrt (Heiligabend, Feiertage, Wochenende) → Montag 28.12. 08:00
    expect(nextSendTime(new Date('2026-12-23T19:00:00Z'), w).toISOString()).toBe('2026-12-28T07:00:00.000Z');
  });
  it('lehnt ein unmögliches Fenster ab', () => {
    expect(() => nextSendTime(new Date(), { ...w, weekdays: [] })).toThrow();
  });
});
