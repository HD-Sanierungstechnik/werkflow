/**
 * Lernen aus tatsächlichen Ergebnissen (angenommen, abgelehnt, Angebot versendet, gewonnen, verloren).
 *
 * Grundsätze (CLAUDE.md, Regel 11):
 *  - Gezählt wird nur, was tatsächlich passiert ist. Keine Erfolgswahrscheinlichkeiten.
 *  - Ein einzelnes Ergebnis ist keine Regel: Vorschläge erst ab MIN_EVIDENCE gleichgerichteten Fällen.
 *  - Abgeleitetes Wissen bleibt ein Vorschlag, bis der Inhaber bestätigt. Der Score ändert sich nie still.
 *  - Zusammenhänge werden als Beobachtung formuliert, nie als Ursache.
 */
import { CATEGORY_LABELS, type IntakeCategory } from '../intake/understand.js';

export type Outcome = 'accepted' | 'rejected' | 'quote_sent' | 'won' | 'lost';
export const OUTCOME_LABELS: Record<Outcome, string> = {
  accepted: 'Anfrage angenommen',
  rejected: 'Anfrage abgelehnt',
  quote_sent: 'Angebot versendet',
  won: 'Auftrag gewonnen',
  lost: 'Auftrag verloren',
};

export interface OutcomeRow {
  caseId: string;
  category: IntakeCategory;
  outcome: Outcome;
  /** Kriterien zum Zeitpunkt der Bewertung. */
  area: 'inside' | 'outside' | 'unknown';
  postalCode: string | null;
  serviceFit: 'fits' | 'not_offered' | 'unknown';
}

export interface CategoryStats { category: IntakeCategory; accepted: number; rejected: number; quoteSent: number; won: number; lost: number }

export type Proposal =
  | { kind: 'remove_category'; category: IntakeCategory; evidence: number; summary: string }
  | { kind: 'add_category'; category: IntakeCategory; evidence: number; summary: string }
  | { kind: 'add_postal_prefix'; prefix: string; evidence: number; summary: string };

export const MIN_EVIDENCE = 5;
export const MIN_SHARE = 0.8;

export function categoryStats(rows: OutcomeRow[]): CategoryStats[] {
  const m = new Map<IntakeCategory, CategoryStats>();
  for (const r of rows) {
    const s = m.get(r.category) ?? { category: r.category, accepted: 0, rejected: 0, quoteSent: 0, won: 0, lost: 0 };
    if (r.outcome === 'accepted') s.accepted++;
    if (r.outcome === 'rejected') s.rejected++;
    if (r.outcome === 'quote_sent') s.quoteSent++;
    if (r.outcome === 'won') s.won++;
    if (r.outcome === 'lost') s.lost++;
    m.set(r.category, s);
  }
  return [...m.values()].sort((a, b) => a.category.localeCompare(b.category));
}

export function deriveProposals(rows: OutcomeRow[], current: { offeredCategories: IntakeCategory[] | null; servicePostalPrefixes: string[] | null }): Proposal[] {
  const out: Proposal[] = [];
  // Je Vorgang zählt nur die Annahme-Entscheidung (angenommen/abgelehnt).
  const decisions = rows.filter((r) => r.outcome === 'accepted' || r.outcome === 'rejected');
  for (const s of categoryStats(decisions)) {
    if (s.category === 'other') continue;
    const total = s.accepted + s.rejected;
    const offered = current.offeredCategories?.includes(s.category) ?? null;
    if (offered !== false && s.rejected >= MIN_EVIDENCE && s.rejected / total >= MIN_SHARE) {
      out.push({ kind: 'remove_category', category: s.category, evidence: s.rejected,
        summary: `Sie haben ${s.rejected} von ${total} Anfragen zu ${CATEGORY_LABELS[s.category]} abgelehnt. Soll ${CATEGORY_LABELS[s.category]} künftig als „nicht angeboten“ gelten?` });
    }
    if (offered === false && s.accepted >= MIN_EVIDENCE && s.accepted / total >= MIN_SHARE) {
      out.push({ kind: 'add_category', category: s.category, evidence: s.accepted,
        summary: `Sie haben ${s.accepted} von ${total} Anfragen zu ${CATEGORY_LABELS[s.category]} angenommen, obwohl die Leistung nicht hinterlegt ist. Als Leistung aufnehmen?` });
    }
  }
  // Angenommene Anfragen außerhalb des hinterlegten Gebiets, gruppiert nach den ersten zwei PLZ-Ziffern.
  if (current.servicePostalPrefixes?.length) {
    const byPrefix = new Map<string, { accepted: number; rejected: number }>();
    for (const r of decisions) {
      if (r.area !== 'outside' || !r.postalCode) continue;
      const p = r.postalCode.slice(0, 2);
      const s = byPrefix.get(p) ?? { accepted: 0, rejected: 0 };
      if (r.outcome === 'accepted') s.accepted++; else s.rejected++;
      byPrefix.set(p, s);
    }
    for (const [prefix, s] of byPrefix) {
      const total = s.accepted + s.rejected;
      if (s.accepted >= MIN_EVIDENCE && s.accepted / total >= MIN_SHARE) {
        out.push({ kind: 'add_postal_prefix', prefix, evidence: s.accepted,
          summary: `Sie haben ${s.accepted} von ${total} Anfragen aus dem PLZ-Bereich ${prefix}… angenommen, der nicht als Tätigkeitsgebiet hinterlegt ist. Gebiet erweitern?` });
      }
    }
  }
  return out;
}

/** Lesbare Zusammenfassung der Zahlen (Beobachtung, keine Ursache, keine Vorhersage). */
export function summarizeStats(stats: CategoryStats[]): string {
  if (!stats.length) return 'Noch keine Ergebnisse erfasst.';
  return stats
    .map((s) => `${CATEGORY_LABELS[s.category]}: ${s.accepted} angenommen, ${s.rejected} abgelehnt, ${s.quoteSent} Angebote, ${s.won} gewonnen, ${s.lost} verloren`)
    .join('; ') + '. Gezählte Ergebnisse, keine Vorhersage.';
}
