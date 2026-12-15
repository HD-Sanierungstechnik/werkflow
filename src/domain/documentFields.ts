/**
 * Dokumentenintelligenz (lesend): Angebotsnummer, Nettobetrag und Gültigkeit aus Text.
 *
 * Grundsatz: Ein Wert wird nur übernommen, wenn er eindeutig beschriftet ist. Fehlt er oder ist er
 * mehrdeutig, bleibt er leer und landet in `missing`. Es wird nichts umgerechnet (z. B. brutto → netto)
 * und nichts geschätzt.
 */

export type QuoteField = 'quote_number' | 'amount_net' | 'valid_until';

export interface ExtractedQuoteFields {
  quoteNumber: string | null;
  amountNetCents: number | null;
  validUntil: Date | null;
  /** Felder, die nicht sicher gefunden wurden. */
  missing: QuoteField[];
  /** Hinweise, warum ein Feld leer blieb (deutsch, für den Inhaber). */
  notes: string[];
  /** Fundstelle je Feld (gekürzte Textzeile), damit der Inhaber prüfen kann. */
  evidence: Partial<Record<QuoteField, string>>;
}

const NUMBER_RE = /\b(?:angebot|angebots-?nr\.?|angebotsnummer|kostenvoranschlag|kva)\s*(?:nr\.?|nummer|no\.?)?\s*[:.]?\s*([A-Z]{1,4}[-/]?\d{2,4}[-/]\d{1,6}|\d{3,8})\b/i;
// Betrag mit ausdrücklicher Netto-Beschriftung, deutsches Zahlenformat.
const NET_RE = /\b(?:summe|gesamt(?:summe|betrag)?|angebotssumme|betrag|zwischensumme)?\s*netto\s*(?:summe|betrag)?\s*[:=]?\s*(?:€|eur)?\s*(\d{1,3}(?:\.\d{3})*(?:,\d{2})?|\d+(?:,\d{2})?)\s*(?:€|eur)?/i;
const NET_RE_ALT = /\b(?:nettobetrag|nettosumme|gesamt\s*netto|summe\s*\(netto\))\s*[:=]?\s*(?:€|eur)?\s*(\d{1,3}(?:\.\d{3})*(?:,\d{2})?|\d+(?:,\d{2})?)/i;
const GROSS_RE = /\b(?:brutto|gesamtbetrag\s*inkl|inkl\.?\s*(?:mwst|ust))/i;
const VALID_RE = /\b(?:gültig\s*bis|gueltig\s*bis|bindefrist(?:\s*bis)?|angebot\s*gilt\s*bis|gültigkeit\s*[:]?\s*bis)\s*[:]?\s*(?:zum\s*)?(\d{1,2})\.(\d{1,2})\.(\d{2,4})/i;

export function parseGermanAmountToCents(raw: string): number | null {
  const cleaned = raw.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  return Number.isFinite(cents) && cents > 0 ? cents : null;
}

function lineOf(text: string, index: number): string {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end === -1 ? undefined : end).trim().slice(0, 120);
}

export function extractQuoteFields(text: string): ExtractedQuoteFields {
  const out: ExtractedQuoteFields = { quoteNumber: null, amountNetCents: null, validUntil: null, missing: [], notes: [], evidence: {} };

  const num = NUMBER_RE.exec(text);
  if (num?.[1]) {
    out.quoteNumber = num[1].toUpperCase();
    out.evidence.quote_number = lineOf(text, num.index);
  } else out.missing.push('quote_number');

  // Netto: alle beschrifteten Treffer sammeln. Verschiedene Werte → mehrdeutig → leer lassen.
  const netValues = new Map<number, string>();
  for (const re of [NET_RE, NET_RE_ALT]) {
    const g = new RegExp(re.source, 'gi');
    for (const m of text.matchAll(g)) {
      const cents = m[1] ? parseGermanAmountToCents(m[1]) : null;
      if (cents) netValues.set(cents, lineOf(text, m.index ?? 0));
    }
  }
  if (netValues.size === 1) {
    const [[cents, line]] = [...netValues.entries()] as [[number, string]];
    out.amountNetCents = cents;
    out.evidence.amount_net = line;
  } else {
    out.missing.push('amount_net');
    if (netValues.size > 1) out.notes.push('Mehrere unterschiedliche Nettobeträge gefunden. Bitte Angebotssumme selbst eintragen.');
    else if (GROSS_RE.test(text)) out.notes.push('Nur ein Bruttobetrag gefunden. WERKFLOW rechnet nicht selbst in netto um.');
    else out.notes.push('Kein beschrifteter Nettobetrag gefunden.');
  }

  const v = VALID_RE.exec(text);
  if (v) {
    const [d, m, yRaw] = [Number(v[1]), Number(v[2]), Number(v[3])];
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    const date = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
    if (date.getUTCMonth() === m - 1 && date.getUTCDate() === d) {
      out.validUntil = date;
      out.evidence.valid_until = lineOf(text, v.index);
    } else {
      out.missing.push('valid_until');
      out.notes.push('Gültigkeitsdatum ist kein gültiges Datum.');
    }
  } else out.missing.push('valid_until');

  return out;
}

export const FIELD_LABELS: Record<QuoteField, string> = {
  quote_number: 'Angebotsnummer',
  amount_net: 'Nettobetrag',
  valid_until: 'Gültig bis',
};
