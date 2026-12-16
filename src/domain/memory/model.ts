/**
 * Persistent Business Memory – Datenmodell.
 *
 * Leitentscheidung: Das Gedächtnis speichert WISSEN, das keine andere Heimat hat.
 * Geschäftsvorgänge (Angebote, Nachrichten, Follow-ups, Aktivitätsprotokoll) liegen in
 * ihren eigenen Tabellen und sind die Wahrheit. Sie werden beim Abruf als
 * "operatives Gedächtnis" eingebunden, aber nicht dupliziert. Doppelte Wahrheiten
 * würden genau die Widersprüche erzeugen, die das System vermeiden soll.
 */

export type MemoryLayer = 'business' | 'customer' | 'operational' | 'preference' | 'learning' | 'decision';

export type SubjectType = 'tenant' | 'customer' | 'quote';

/** Woher eine Information stammt – bestimmt ihre Verlässlichkeit. */
export type SourceKind =
  | 'owner_explicit' // Inhaber hat es ausdrücklich gesagt/eingegeben
  | 'system_record' // aus strukturierten Geschäftsdaten (z. B. Auftrag abgeschlossen)
  | 'customer_stated' // Kunde hat es selbst geschrieben
  | 'observed' // aus Verhalten beobachtet (z. B. wiederholte Korrekturen)
  | 'inferred'; // abgeleitet/vermutet

export const SOURCE_RELIABILITY: Record<SourceKind, number> = {
  owner_explicit: 1.0,
  system_record: 0.9,
  customer_stated: 0.85,
  observed: 0.6,
  inferred: 0.4,
};

/** Erkenntnisstufe – verhindert, dass Korrelation als Regel ausgegeben wird. */
export type Epistemic = 'fact' | 'observation' | 'correlation' | 'hypothesis' | 'rule';

export type MemoryStatus =
  | 'active'
  | 'proposed' // abgeleitet, wartet auf Bestätigung durch den Inhaber
  | 'conflicted' // widerspricht einer anderen verlässlichen Information – Klärung nötig
  | 'superseded'
  | 'expired'
  | 'deleted';

export interface MemorySource {
  kind: SourceKind;
  /** Verweis auf Ursprung, z. B. message:<id>, followup:<id>, user:<id>. */
  ref: string | null;
  at: string; // ISO
  agent: AgentName | 'owner' | 'system';
}

export type AgentName = 'customer' | 'revenue' | 'content' | 'reputation' | 'intelligence';

export interface MemoryRecord {
  id: string;
  tenantId: string;
  layer: MemoryLayer;
  subjectType: SubjectType;
  subjectId: string;
  /** Kanonischer Schlüssel, z. B. contact.preferred_channel, followup.tone */
  key: string;
  value: unknown;
  /** Lesbare Fassung für Oberfläche und Volltextsuche. */
  summary: string;
  status: MemoryStatus;
  epistemic: Epistemic;
  confirmed: boolean;
  confidence: number; // 0..1
  evidenceCount: number;
  sources: MemorySource[];
  containsPersonalData: boolean;
  validUntil: Date | null;
  /** Spätester Löschzeitpunkt für personenbezogene Daten (Datenminimierung). */
  retentionUntil: Date | null;
  createdAt: Date;
  updatedAt: Date;
  supersedesId: string | null;
}

export interface MemoryCandidate {
  layer: MemoryLayer;
  subjectType: SubjectType;
  subjectId: string;
  key: string;
  value: unknown;
  summary: string;
  source: MemorySource;
  epistemic?: Epistemic;
  validUntil?: Date | null;
}

/**
 * Bekannte Schlüssel mit ihren Regeln. Unbekannte Schlüssel werden abgelehnt:
 * So landet keine beliebige Information im Langzeitgedächtnis.
 */
export interface KeyPolicy {
  layer: MemoryLayer;
  personalData: boolean;
  /** Aufbewahrung ab letzter Bestätigung in Tagen (null = solange Betrieb besteht). */
  retentionDays: number | null;
  /** Mehrere gleichzeitig gültige Werte erlaubt (z. B. Leistungen). */
  multiValued: boolean;
  /** Abgeleitete Werte brauchen Bestätigung, bevor sie wirken. */
  requiresConfirmationWhenInferred: boolean;
  description: string;
}

const YEAR = 365;

export const KEY_POLICIES: Record<string, KeyPolicy> = {
  // Business Memory
  'company.name': { layer: 'business', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Firmenname' },
  'company.trade': { layer: 'business', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Gewerk' },
  'company.location': { layer: 'business', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Standort' },
  'company.service_area': { layer: 'business', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Einzugsgebiet' },
  'company.services': { layer: 'business', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Leistungen' },
  'company.opening_hours': { layer: 'business', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Arbeitszeiten' },
  'company.rule': { layer: 'business', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Betriebliche Regel' },
  'company.goal': { layer: 'business', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Langfristiges Ziel' },
  'company.responsibility': { layer: 'business', personalData: true, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Zuständigkeit (Mitarbeiter)' },
  // Customer Memory
  'contact.preferred_channel': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Bevorzugter Kontaktweg' },
  'contact.address_form': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Anrede (Sie/Du)' },
  'contact.reachability': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: false, requiresConfirmationWhenInferred: false, description: 'Erreichbarkeit' },
  'customer.agreement': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Vereinbarung' },
  'customer.note': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Besonderheit' },
  'customer.maintenance_due': { layer: 'customer', personalData: true, retentionDays: 3 * YEAR, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Nächste Wartung fällig (Datum)' },
  'customer.need': { layer: 'customer', personalData: true, retentionDays: 2 * YEAR, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Dokumentierter weiterer Bedarf' },
  // Decision Memory: Entscheidungen des Inhabers mit Begründung
  'decision.automation': { layer: 'decision', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Entscheidung zur Automatik' },
  'decision.rule': { layer: 'decision', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Festgelegte betriebliche Regel' },
  // Operational Memory (nur was nicht in Vorgangstabellen steht)
  'followup.no_contact_before': { layer: 'operational', personalData: true, retentionDays: YEAR, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Nicht vor diesem Datum nachfassen' },
  'decision.pending': { layer: 'operational', personalData: false, retentionDays: YEAR, multiValued: true, requiresConfirmationWhenInferred: false, description: 'Ausstehende Entscheidung' },
  // Preference Memory
  'followup.tone': { layer: 'preference', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Tonalität von Nachfass-Mails' },
  'communication.address_form': { layer: 'preference', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Standard-Anrede des Betriebs' },
  'communication.style': { layer: 'preference', personalData: false, retentionDays: null, multiValued: false, requiresConfirmationWhenInferred: true, description: 'Kommunikationsstil' },
  'automation.owner_handles': { layer: 'preference', personalData: false, retentionDays: null, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Aufgaben, die der Inhaber selbst erledigt' },
  // Learning Memory
  'insight.followup_timing': { layer: 'learning', personalData: false, retentionDays: 2 * YEAR, multiValued: false, requiresConfirmationWhenInferred: false, description: 'Erkenntnis: Nachfass-Zeitpunkte' },
  'insight.followup_step_response': { layer: 'learning', personalData: false, retentionDays: 2 * YEAR, multiValued: false, requiresConfirmationWhenInferred: false, description: 'Erkenntnis: Antwortquote je Schritt' },
  'insight.draft_corrections': { layer: 'learning', personalData: false, retentionDays: 2 * YEAR, multiValued: false, requiresConfirmationWhenInferred: false, description: 'Erkenntnis: Korrekturen an Entwürfen' },
  'insight.opportunity_outcomes': { layer: 'learning', personalData: false, retentionDays: 2 * YEAR, multiValued: false, requiresConfirmationWhenInferred: false, description: 'Erkenntnis: Ergebnisse von Anfragen je Leistung' },
  'insight.opportunity_rule': { layer: 'learning', personalData: false, retentionDays: 2 * YEAR, multiValued: true, requiresConfirmationWhenInferred: true, description: 'Vorschlag aus Anfrage-Ergebnissen (Leistung/Gebiet)' },
};

export function policyFor(key: string): KeyPolicy | null {
  return KEY_POLICIES[key] ?? null;
}
