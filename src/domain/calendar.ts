/**
 * Versandfenster und gesetzliche Feiertage.
 *
 * Ein Nachfassen am Sonntagabend oder am 2. Weihnachtsfeiertag wirkt aufdringlich
 * und schadet dem Betrieb. Deshalb wird jeder Versandzeitpunkt in ein vom Betrieb
 * definiertes Fenster verschoben.
 *
 * Feiertage: bundesweit einheitliche gesetzliche Feiertage plus 24.12. und 31.12.
 * Länderspezifische Feiertage (z. B. Fronleichnam) sind GEPLANT, nicht implementiert.
 */
import type { SendWindow } from './types.js';

interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 1 = Montag … 7 = Sonntag
}

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
};

export function localParts(date: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAY_INDEX[parts.weekday as string] ?? 0,
  };
}

/** Ostersonntag nach der Gaußschen Osterformel (anonymer gregorianischer Algorithmus). */
export function easterSunday(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

function key(month: number, day: number): string {
  return `${month}-${day}`;
}

function shift(year: number, month: number, day: number, offsetDays: number): string {
  const d = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return key(d.getUTCMonth() + 1, d.getUTCDate());
}

const holidayCache = new Map<number, Set<string>>();

/** Bundesweite gesetzliche Feiertage + Heiligabend/Silvester (geschäftlich unüblich). */
export function germanNationwideHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const easter = easterSunday(year);
  const set = new Set<string>([
    key(1, 1), // Neujahr
    key(5, 1), // Tag der Arbeit
    key(10, 3), // Tag der Deutschen Einheit
    key(12, 24), // Heiligabend (kein gesetzlicher Feiertag, aber kein Versand)
    key(12, 25),
    key(12, 26),
    key(12, 31), // Silvester (dito)
    shift(year, easter.month, easter.day, -2), // Karfreitag
    shift(year, easter.month, easter.day, 1), // Ostermontag
    shift(year, easter.month, easter.day, 39), // Christi Himmelfahrt
    shift(year, easter.month, easter.day, 50), // Pfingstmontag
  ]);
  holidayCache.set(year, set);
  return set;
}

export function isInSendWindow(date: Date, window: SendWindow): boolean {
  const p = localParts(date, window.timeZone);
  if (!window.weekdays.includes(p.weekday)) return false;
  if (p.hour < window.startHour || p.hour >= window.endHour) return false;
  if (window.avoidPublicHolidays && germanNationwideHolidays(p.year).has(key(p.month, p.day))) {
    return false;
  }
  return true;
}

/**
 * Nächster erlaubter Zeitpunkt ab `from` (inklusive). Sucht in 15-Minuten-Schritten,
 * maximal 21 Tage voraus. Wirft, wenn das Fenster nie erreichbar ist (Fehlkonfiguration).
 */
export function nextSendTime(from: Date, window: SendWindow): Date {
  if (window.weekdays.length === 0 || window.startHour >= window.endHour) {
    throw new Error('Ungültiges Versandfenster: keine erlaubten Tage oder Stunden.');
  }
  const step = 15 * 60 * 1000;
  let t = new Date(Math.ceil(from.getTime() / step) * step);
  const limit = from.getTime() + 21 * 24 * 60 * 60 * 1000;
  while (t.getTime() <= limit) {
    if (isInSendWindow(t, window)) return t;
    t = new Date(t.getTime() + step);
  }
  throw new Error('Kein Versandzeitpunkt in den nächsten 21 Tagen möglich.');
}
