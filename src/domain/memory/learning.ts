/**
 * Lernen aus Korrekturen (Preference Memory) und aus Ergebnissen (Learning Memory).
 *
 * Zwei harte Regeln:
 *  1. Eine einzelne Korrektur ist situatives Feedback, keine Präferenz. Erst ein
 *     wiederkehrendes Muster wird zum VORSCHLAG – wirksam erst nach Bestätigung.
 *  2. Statistik wird mit ihrer Unsicherheit ausgewiesen. Ohne genug Daten gibt es nur
 *     "Beobachtungen"; Unterschiede gelten höchstens als "Zusammenhang", nie als Ursache.
 */
import type { Epistemic } from './model.js';
import { normalizeText } from '../text.js';

// ---------- Präferenzen aus Korrekturen ----------

export type FeedbackTag = 'too_pushy' | 'address_du' | 'address_sie' | 'too_long';

export interface FeedbackEvent {
  tag: FeedbackTag;
  /** Vorgang, an dem korrigiert wurde – Muster müssen über mehrere Vorgänge auftreten. */
  subjectId: string;
  at: Date;
}

export const PREFERENCE_RULES: Record<FeedbackTag, { key: string; value: string; summary: string }> = {
  too_pushy: { key: 'followup.tone', value: 'zurueckhaltend', summary: 'Nachfass-Mails zurückhaltender formulieren' },
  address_du: { key: 'communication.address_form', value: 'du', summary: 'Kunden standardmäßig duzen' },
  address_sie: { key: 'communication.address_form', value: 'sie', summary: 'Kunden standardmäßig siezen' },
  too_long: { key: 'communication.style', value: 'kurz', summary: 'Nachrichten kürzer halten' },
};

export const MIN_CORRECTIONS = 3;
export const MIN_DISTINCT_SUBJECTS = 2;
export const WINDOW_DAYS = 90;

export interface PreferenceProposal {
  tag: FeedbackTag;
  key: string;
  value: string;
  summary: string;
  evidence: number;
  distinctSubjects: number;
}

export function detectPreferencePatterns(events: FeedbackEvent[], now: Date): PreferenceProposal[] {
  const since = now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const byTag = new Map<FeedbackTag, FeedbackEvent[]>();
  for (const e of events) {
    if (e.at.getTime() < since) continue;
    byTag.set(e.tag, [...(byTag.get(e.tag) ?? []), e]);
  }
  const proposals: PreferenceProposal[] = [];
  for (const [tag, list] of byTag) {
    const distinct = new Set(list.map((e) => e.subjectId)).size;
    if (list.length >= MIN_CORRECTIONS && distinct >= MIN_DISTINCT_SUBJECTS) {
      const rule = PREFERENCE_RULES[tag];
      proposals.push({ tag, ...rule, evidence: list.length, distinctSubjects: distinct });
    }
  }
  return proposals;
}

/** Erkennt, ob ein Text Kunden siezt oder duzt. Liefert null, wenn nicht eindeutig. */
export function detectAddressForm(text: string): 'sie' | 'du' | null {
  const body = text.replace(/^.*?\n/, ''); // Anredezeile ignorieren
  const sie = (body.match(/(?<![.!?]\s)(?<!^)\b(Sie|Ihnen|Ihr|Ihre|Ihren|Ihrem|Ihrer)\b/gm) ?? []).length;
  const du = (normalizeText(body).match(/\b(du|dir|dich|dein|deine|deinen|deinem|deiner)\b/g) ?? []).length;
  if (sie >= 2 && du === 0) return 'sie';
  if (du >= 2 && sie === 0) return 'du';
  return null;
}

/**
 * Leitet Feedback-Tags aus einer Bearbeitung durch den Inhaber ab. Nur eindeutig
 * messbare Änderungen werden automatisch erkannt; alles andere kommt aus der
 * ausdrücklichen Begründung, die der Inhaber beim Bearbeiten wählen kann.
 */
export function feedbackFromEdit(original: string, edited: string, explicitTags: FeedbackTag[] = []): FeedbackTag[] {
  const tags = new Set<FeedbackTag>(explicitTags);
  const before = detectAddressForm(original);
  const after = detectAddressForm(edited);
  if (before && after && before !== after) tags.add(after === 'du' ? 'address_du' : 'address_sie');
  if (edited.trim().length > 0 && edited.trim().length < original.trim().length * 0.6) tags.add('too_long');
  return [...tags];
}

// ---------- Erkenntnisse aus Ergebnissen ----------

export interface FollowUpOutcome {
  step: number;
  replied: boolean;
}

export interface Insight {
  key: string;
  epistemic: Epistemic;
  summary: string;
  data: Record<string, unknown>;
}

/** Wilson-Konfidenzintervall (95 %) für einen Anteil. */
export function wilsonInterval(successes: number, n: number): { low: number; high: number } {
  if (n === 0) return { low: 0, high: 1 };
  const z = 1.96;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { low: Math.max(0, (centre - margin) / denom), high: Math.min(1, (centre + margin) / denom) };
}

export const MIN_SAMPLE_PER_GROUP = 30;

export function deriveStepResponseInsight(outcomes: FollowUpOutcome[]): Insight | null {
  if (outcomes.length === 0) return null;
  const steps = [...new Set(outcomes.map((o) => o.step))].sort((a, b) => a - b);
  const groups = steps.map((step) => {
    const list = outcomes.filter((o) => o.step === step);
    const replies = list.filter((o) => o.replied).length;
    return { step, n: list.length, replies, rate: replies / list.length, ci: wilsonInterval(replies, list.length) };
  });
  const enough = groups.every((g) => g.n >= MIN_SAMPLE_PER_GROUP);
  const pct = (x: number) => `${Math.round(x * 100)} %`;
  const lines = groups.map((g) => `Schritt ${g.step}: ${g.replies} von ${g.n} beantwortet (${pct(g.rate)})`);

  if (!enough) {
    return {
      key: 'insight.followup_step_response',
      epistemic: 'observation',
      summary: `${lines.join('; ')}. Noch zu wenige Fälle für belastbare Aussagen (mind. ${MIN_SAMPLE_PER_GROUP} je Schritt).`,
      data: { groups },
    };
  }
  const best = [...groups].sort((a, b) => b.rate - a.rate)[0]!;
  const others = groups.filter((g) => g.step !== best.step);
  const separated = others.every((g) => g.ci.high < best.ci.low);
  return {
    key: 'insight.followup_step_response',
    epistemic: separated ? 'correlation' : 'observation',
    summary: separated
      ? `${lines.join('; ')}. Schritt ${best.step} erhält deutlich häufiger Antworten. Das ist ein Zusammenhang, kein Beweis für eine Ursache.`
      : `${lines.join('; ')}. Die Unterschiede liegen im Bereich des Zufalls.`,
    data: { groups },
  };
}
