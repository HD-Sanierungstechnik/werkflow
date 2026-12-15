/** Hilfsfunktionen für Text- und Adressverarbeitung. */

export function normalizeEmail(address: string): string {
  const match = address.match(/<([^>]+)>/);
  return (match?.[1] ?? address).trim().toLowerCase();
}

export function normalizeMessageId(id: string): string {
  return id.trim().replace(/^<|>$/g, '').toLowerCase();
}

/**
 * Entfernt zitierten Verlauf aus einer Antwort, damit nur der neue Text des Kunden
 * bewertet wird. Sonst würde z. B. "Angebot" aus dem zitierten Original erkannt.
 */
export function stripQuotedReply(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (
      /^am .{3,80}schrieb.{0,80}:?$/i.test(t) ||
      /^on .{3,80}wrote:?$/i.test(t) ||
      /^-{2,}\s*(ursprüngliche nachricht|original message|weitergeleitete nachricht)/i.test(t) ||
      /^von:\s.+/i.test(t) && out.length > 0 ||
      /^from:\s.+/i.test(t) && out.length > 0
    ) {
      break;
    }
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Kleinbuchstaben, Umlaute vereinheitlicht, Mehrfach-Leerzeichen entfernt. */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/\s+/g, ' ')
    .trim();
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export function daysBetween(a: Date, b: Date): number {
  return (b.getTime() - a.getTime()) / DAY_MS;
}
