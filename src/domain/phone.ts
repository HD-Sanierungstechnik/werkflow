/**
 * Telefonnummern im E.164-Format (übernommen aus AI Front Desk).
 * WhatsApp liefert Nummern ohne „+“ (z. B. 4915112345678). Nationale Eingaben bekommen die Ländervorwahl des Betriebs.
 */
export function toE164(input: string | null | undefined, defaultCountryCode = '49'): string | null {
  if (!input) return null;
  let s = input.replace(/[\s\-()./]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = '+' + s.slice(2);
  else if (s.startsWith('0')) s = '+' + defaultCountryCode + s.slice(1);
  else if (!s.startsWith('+')) s = '+' + s;
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : null;
}

/** Für Anzeigen und Protokolle: nur die letzten Ziffern sichtbar. */
export function maskPhone(e164: string): string {
  return e164.length <= 6 ? e164 : `${e164.slice(0, 3)} ••• ${e164.slice(-4)}`;
}
