/**
 * Regeln für Vorgänge (Auftragskarten): Art, Zusammenführung, Dubletten, Nummern.
 * Reine Funktionen, vollständig unit-getestet.
 */
import { DAY_MS } from '../text.js';
import type { FieldName, Fields, FieldValue, IntakeCategory, Priority } from './understand.js';

export type IntakeType = 'emergency' | 'urgent' | 'normal' | 'non_binding' | 'existing_customer';
export const INTAKE_TYPE_LABELS: Record<IntakeType, string> = {
  emergency: 'Notfall',
  urgent: 'Dringende Anfrage',
  normal: 'Normale Anfrage',
  non_binding: 'Unverbindliche Anfrage',
  existing_customer: 'Anliegen eines bestehenden Kunden',
};

/**
 * Notfall und Dringlichkeit stehen über allem. Danach zählt, ob es ein bestehender Kunde ist
 * (Nachfrage, Reklamation, Folgeauftrag), dann ob die Anfrage ausdrücklich unverbindlich ist.
 */
export function intakeTypeOf(priority: Priority, existingCustomer: boolean): IntakeType {
  if (priority === 'emergency') return 'emergency';
  if (priority === 'urgent') return 'urgent';
  if (existingCustomer) return 'existing_customer';
  if (priority === 'non_binding') return 'non_binding';
  return 'normal';
}

/**
 * Neue Angaben in einen bestehenden Vorgang übernehmen.
 * - Was ein Mitarbeiter korrigiert hat (staff_note), überschreibt keine automatische Erkennung.
 * - Sonst gewinnt die verlässlichere Angabe; bei Gleichstand die neuere (der Kunde hat korrigiert).
 * - Die ursprüngliche Problembeschreibung bleibt; Ergänzungen stehen in den Nachrichten des Vorgangs.
 * Rückgabe enthält, welche Felder sich geändert haben (für das Aktivitätsprotokoll).
 */
export function mergeFields(existing: Fields, incoming: Fields): { fields: Fields; changed: FieldName[] } {
  const out: Fields = { ...existing };
  const changed: FieldName[] = [];
  for (const [k, v] of Object.entries(incoming) as Array<[FieldName, FieldValue]>) {
    const cur = out[k];
    if (k === 'problem' && cur) continue;
    if (!cur) { out[k] = v; changed.push(k); continue; }
    if (cur.source.kind === 'staff_note' && v.source.kind !== 'staff_note') continue;
    if (cur.value === v.value) continue;
    if (v.source.kind === 'staff_note' || v.confidence >= cur.confidence) { out[k] = v; changed.push(k); }
  }
  return { fields: out, changed };
}

export interface OpenCaseRef {
  id: string;
  reference: string;
  customerId: string | null;
  category: IntakeCategory;
  fingerprint: string;
  lastActivityAt: Date;
  firstReceivedAt: Date;
}

export type MergeDecision =
  | { kind: 'duplicate'; caseId: string; reason: string }
  | { kind: 'append'; caseId: string; reason: string }
  | { kind: 'new'; relatedCaseIds: string[]; reason: string };

export const DUPLICATE_WINDOW_DAYS = 1;
export const APPEND_WINDOW_DAYS = 7;

/**
 * Keine doppelten Vorgänge:
 *  1. Gleicher Text innerhalb 24 h (Formular doppelt abgeschickt, Mail zweimal) → Dublette, nur verknüpfen.
 *  2. Gleicher Kunde, gleiches Anliegen, Vorgang offen und in den letzten 7 Tagen aktiv → anhängen.
 *     „Sonstiges“ zählt als gleiches Anliegen (Nachtrag ohne erkennbare Leistung).
 *  3. Gleicher Kunde, anderes Anliegen → neuer Vorgang, aber als verwandt markiert.
 * Ohne bekannten Kunden wird nur über den Text zusammengeführt; Namen allein reichen nie.
 */
export function findMergeTarget(
  incoming: { customerId: string | null; category: IntakeCategory; fingerprint: string; at: Date },
  open: OpenCaseRef[],
): MergeDecision {
  const sameCustomer = open.filter((c) => incoming.customerId && c.customerId === incoming.customerId);
  const exact = open.find(
    (c) => c.fingerprint === incoming.fingerprint && incoming.fingerprint.length >= 20
      && Math.abs(incoming.at.getTime() - c.firstReceivedAt.getTime()) <= DUPLICATE_WINDOW_DAYS * DAY_MS
      && (!incoming.customerId || !c.customerId || c.customerId === incoming.customerId),
  );
  if (exact) return { kind: 'duplicate', caseId: exact.id, reason: `Gleicher Inhalt wie ${exact.reference} innerhalb von 24 Stunden.` };
  const fresh = sameCustomer
    .filter((c) => incoming.at.getTime() - c.lastActivityAt.getTime() <= APPEND_WINDOW_DAYS * DAY_MS)
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
  const same = fresh.find((c) => c.category === incoming.category || incoming.category === 'other' || c.category === 'other');
  if (same) return { kind: 'append', caseId: same.id, reason: `Gleicher Kunde, gleiches Anliegen, ${same.reference} ist noch offen.` };
  return {
    kind: 'new',
    relatedCaseIds: sameCustomer.map((c) => c.id),
    reason: sameCustomer.length ? 'Gleicher Kunde, aber anderes Anliegen: eigener Vorgang, als verwandt markiert.' : 'Neues Anliegen.',
  };
}

export function formatReference(year: number, n: number): string {
  return `FD-${year}-${String(n).padStart(4, '0')}`;
}

/** Message-ID der Antworten an den Kunden: deterministisch je Vorgang und Art (Idempotenz). */
export function intakeReplyMessageId(caseId: string, kind: string, seq: number): string {
  return `wf-intake-${caseId}-${kind}-${seq}@werkflow.app`;
}

export const INTAKE_ID_PATTERN = /wf-intake-([0-9a-f-]{36})-/i;
