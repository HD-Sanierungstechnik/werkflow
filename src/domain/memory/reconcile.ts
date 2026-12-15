/**
 * Speicherlogik: Entscheidet, was mit einer neuen Information passiert.
 *
 * Mögliche Ergebnisse:
 *  - reject     Information gehört nicht ins Langzeitgedächtnis (unbekannter Schlüssel, falsche Ebene).
 *  - create     Neue Erinnerung.
 *  - reinforce  Gleicher Wert erneut beobachtet: Quelle ergänzt, Konfidenz steigt (Duplikaterkennung).
 *  - supersede  Neuer Wert ersetzt alten, weil die Quelle mindestens gleich verlässlich und neuer ist.
 *  - conflict   Zwei verlässliche Quellen widersprechen sich: Klärung durch den Inhaber.
 *  - keep       Neue Information ist weniger verlässlich als eine bestätigte: alte bleibt gültig.
 *
 * Reine Funktion ohne Datenbankzugriff – vollständig testbar.
 */
import type { MemoryCandidate, MemoryRecord, MemoryStatus } from './model.js';
import { SOURCE_RELIABILITY, policyFor } from './model.js';

export type ReconcileOutcome =
  | { kind: 'reject'; reason: string }
  | { kind: 'create'; status: MemoryStatus; confidence: number; confirmed: boolean }
  | { kind: 'reinforce'; targetId: string; confidence: number }
  | { kind: 'supersede'; targetId: string; status: MemoryStatus; confidence: number; confirmed: boolean }
  | { kind: 'conflict'; targetId: string; reason: string }
  | { kind: 'keep'; targetId: string; reason: string };

/** Abgeleitete Information gilt als "verlässlich" ab diesem Wert. */
const CONFLICT_RELIABILITY = 0.85;

export function valuesEqual(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  if (typeof v === 'string') return v.trim().toLowerCase().replace(/\s+/g, ' ');
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(entries.map(([k, val]) => [k, canonical(val)]));
  }
  if (Array.isArray(v)) return JSON.stringify(v.map(canonical));
  return JSON.stringify(v);
}

/** Konfidenz wächst mit unabhängigen Belegen, bleibt aber unter 1 ohne ausdrückliche Bestätigung. */
export function reinforcedConfidence(current: number, sourceReliability: number): number {
  const next = current + (1 - current) * sourceReliability * 0.5;
  return Math.min(0.95, Math.round(next * 1000) / 1000);
}

export function reconcile(candidate: MemoryCandidate, existing: MemoryRecord[]): ReconcileOutcome {
  const policy = policyFor(candidate.key);
  if (!policy) return { kind: 'reject', reason: `Unbekannter Schlüssel "${candidate.key}" – wird nicht dauerhaft gespeichert.` };
  if (policy.layer !== candidate.layer) {
    return { kind: 'reject', reason: `Schlüssel "${candidate.key}" gehört zur Ebene ${policy.layer}, nicht ${candidate.layer}.` };
  }
  if (candidate.value === null || candidate.value === undefined || candidate.value === '') {
    return { kind: 'reject', reason: 'Leerer Wert.' };
  }

  const reliability = SOURCE_RELIABILITY[candidate.source.kind];
  const explicit = candidate.source.kind === 'owner_explicit';
  const needsConfirmation = !explicit && policy.requiresConfirmationWhenInferred && reliability < CONFLICT_RELIABILITY;
  const newStatus: MemoryStatus = needsConfirmation ? 'proposed' : 'active';

  const live = existing.filter(
    (r) =>
      r.key === candidate.key &&
      r.subjectType === candidate.subjectType &&
      r.subjectId === candidate.subjectId &&
      (r.status === 'active' || r.status === 'proposed' || r.status === 'conflicted'),
  );

  // Duplikat: derselbe Wert existiert bereits.
  const same = live.find((r) => valuesEqual(r.value, candidate.value));
  if (same) {
    if (explicit && !same.confirmed) {
      return { kind: 'supersede', targetId: same.id, status: 'active', confidence: 1, confirmed: true };
    }
    return { kind: 'reinforce', targetId: same.id, confidence: reinforcedConfidence(same.confidence, reliability) };
  }

  if (policy.multiValued || live.length === 0) {
    return { kind: 'create', status: newStatus, confidence: explicit ? 1 : reliability, confirmed: explicit };
  }

  // Einwertiger Schlüssel mit abweichendem Wert.
  const current = [...live].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0] as MemoryRecord;
  const currentReliability = Math.max(current.confidence, current.confirmed ? 1 : 0);

  if (explicit) {
    // Der Inhaber hat das letzte Wort. Neuere ausdrückliche Aussage ersetzt die alte.
    return { kind: 'supersede', targetId: current.id, status: 'active', confidence: 1, confirmed: true };
  }
  if (current.confirmed) {
    if (reliability >= CONFLICT_RELIABILITY) {
      return {
        kind: 'conflict',
        targetId: current.id,
        reason: `Bestätigter Wert "${current.summary}" widerspricht neuer Information aus verlässlicher Quelle (${candidate.source.kind}).`,
      };
    }
    return { kind: 'keep', targetId: current.id, reason: 'Bestätigter Wert hat Vorrang vor weniger verlässlicher Quelle.' };
  }
  if (reliability >= currentReliability) {
    return { kind: 'supersede', targetId: current.id, status: newStatus, confidence: reliability, confirmed: false };
  }
  return { kind: 'keep', targetId: current.id, reason: 'Bestehender Wert stammt aus verlässlicherer Quelle.' };
}
