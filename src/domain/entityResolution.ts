/**
 * Kundenabgleich über Quellen (Postfach, Fachsoftware-Export …).
 *
 * Grundsatz: Eine falsche Zusammenführung ist schlimmer als eine Dublette. Sie mischt Verläufe zweier
 * Menschen, und WERKFLOW könnte dem falschen Kunden schreiben. Deshalb:
 *  - „gleich“ NUR bei harten Kennungen: identische E-Mail-Adresse oder gleiche Kundennummer aus derselben Quelle.
 *  - Ähnliche Namen, gleiche Telefonnummer oder Adresse ergeben höchstens „prüfen“: Ein Mensch entscheidet.
 *  - Widersprechende harte Kennungen (zwei verschiedene Kundennummern derselben Quelle) ergeben „verschieden“.
 */
import { normalizeEmail } from './text.js';

export interface CustomerFacts {
  name?: string | null;
  emails?: string[];
  phone?: string | null;
  postalCode?: string | null;
  street?: string | null;
  customerNumbers?: { source: string; value: string }[];
}

export type MatchDecision = 'same' | 'review' | 'different';

export interface MatchResult {
  decision: MatchDecision;
  /** 0..1, nur für Sortierung und Anzeige. Entscheidend ist `decision`. */
  score: number;
  reasons: string[];
}

export const REVIEW_THRESHOLD = 0.5;

export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+49')) digits = '0' + digits.slice(3);
  else if (digits.startsWith('0049')) digits = '0' + digits.slice(4);
  digits = digits.replace(/\+/g, '');
  return digits.length >= 6 ? digits : null;
}

const NAME_NOISE = /\b(herr|herrn|frau|familie|fam|dr|prof|eheleute|und|u)\b\.?/g;

export function normalizeName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(NAME_NOISE, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1)
    .sort()
    .join(' ');
  return s || null;
}

export function normalizeStreet(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return raw.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/str\.|strasse/g, 'str').replace(/[^a-z0-9]/g, '') || null;
}

function tokenSimilarity(a: string, b: string): number {
  const ta = new Set(a.split(' '));
  const tb = new Set(b.split(' '));
  const inter = [...ta].filter((t) => tb.has(t)).length;
  return inter / Math.max(ta.size, tb.size);
}

export function compareCustomers(a: CustomerFacts, b: CustomerFacts): MatchResult {
  const reasons: string[] = [];
  const emailsA = new Set((a.emails ?? []).map(normalizeEmail));
  const sharedEmail = (b.emails ?? []).map(normalizeEmail).find((e) => emailsA.has(e));
  if (sharedEmail) return { decision: 'same', score: 1, reasons: [`Gleiche E-Mail-Adresse (${sharedEmail}).`] };

  for (const na of a.customerNumbers ?? []) {
    for (const nb of b.customerNumbers ?? []) {
      if (na.source !== nb.source) continue;
      if (na.value.trim() === nb.value.trim()) {
        return { decision: 'same', score: 1, reasons: [`Gleiche Kundennummer ${na.value} in derselben Quelle.`] };
      }
      return { decision: 'different', score: 0, reasons: [`Unterschiedliche Kundennummern in derselben Quelle (${na.value} / ${nb.value}).`] };
    }
  }

  let score = 0;
  const nameA = normalizeName(a.name);
  const nameB = normalizeName(b.name);
  const nameSim = nameA && nameB ? tokenSimilarity(nameA, nameB) : 0;
  if (nameSim === 1) { score += 0.35; reasons.push('Gleicher Name.'); }
  else if (nameSim >= 0.5) { score += 0.15; reasons.push('Ähnlicher Name.'); }

  const phoneA = normalizePhone(a.phone);
  const phoneB = normalizePhone(b.phone);
  if (phoneA && phoneB && phoneA === phoneB) { score += 0.4; reasons.push('Gleiche Telefonnummer.'); }

  if (a.postalCode && b.postalCode) {
    if (a.postalCode.trim() === b.postalCode.trim()) { score += 0.1; reasons.push('Gleiche Postleitzahl.'); }
    else { score -= 0.3; reasons.push('Unterschiedliche Postleitzahl.'); }
  }
  const streetA = normalizeStreet(a.street);
  const streetB = normalizeStreet(b.street);
  if (streetA && streetB && streetA === streetB) { score += 0.15; reasons.push('Gleiche Straße und Hausnummer.'); }

  // Gleicher Name allein (z. B. „Thomas Müller“) reicht nie für einen Vorschlag.
  if (nameSim === 1 && score < REVIEW_THRESHOLD) reasons.push('Nur der Name stimmt überein. Das reicht nicht für einen Abgleich.');

  score = Math.max(0, Math.min(0.99, Math.round(score * 1000) / 1000));
  return { decision: score >= REVIEW_THRESHOLD ? 'review' : 'different', score, reasons };
}
