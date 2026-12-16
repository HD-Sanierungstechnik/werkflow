/**
 * Autonomiestufen: wie viel WERKFLOW selbst tun darf.
 *
 * Für den Kunden verständlich als Stufenleiter, technisch als harte Grenze, die jeder
 * Ablauf prüft. Der Pause-Schalter übersteuert alles, was nach außen wirkt.
 *
 * Bedeutung für das Nachfassen von Angeboten:
 *  observe                 Angebote erkennen, nichts weiter.
 *  analyze                 zusätzlich Kontext bewerten und im Radar zeigen.
 *  suggest                 zusätzlich Nachfassen als Handlungsbedarf vorschlagen (ohne Text).
 *  prepare                 zusätzlich Entwürfe schreiben. Versand macht der Inhaber selbst.
 *  execute_after_approval  Entwürfe werden nach Freigabe von WERKFLOW versendet.
 *  autonomous              ausgewählte Schritte ohne Freigabe (nur mit passendem Tarif).
 */
export const AUTONOMY_LEVELS = ['observe', 'analyze', 'suggest', 'prepare', 'execute_after_approval', 'autonomous'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const AUTONOMY_LABELS: Record<AutonomyLevel, string> = {
  observe: 'Nur beobachten',
  analyze: 'Analysieren',
  suggest: 'Vorschlagen',
  prepare: 'Entwürfe vorbereiten',
  execute_after_approval: 'Nach Freigabe senden',
  autonomous: 'Selbstständig nach Regeln',
};

/** Neue Betriebe starten in der sicheren Testphase: Es wird nichts geschrieben, nichts gesendet. */
export const DEFAULT_LEVEL: AutonomyLevel = 'observe';

export function atLeast(level: AutonomyLevel, required: AutonomyLevel): boolean {
  return AUTONOMY_LEVELS.indexOf(level) >= AUTONOMY_LEVELS.indexOf(required);
}

export interface AutonomyState {
  followUpLevel: AutonomyLevel;
  /** Front Desk. Fehlt bei älteren Aufrufern → „Nur beobachten“. */
  intakeLevel?: AutonomyLevel;
  paused: boolean;
  pausedAt: Date | null;
  pauseReason: string | null;
}

export type FollowUpPermission = 'none' | 'suggest' | 'draft' | 'draft_and_send_after_approval' | 'auto_send';

/** Was beim Nachfassen erlaubt ist. Pause verhindert jede Wirkung nach außen und jede Selbstfreigabe. */
export function followUpPermission(state: AutonomyState): FollowUpPermission {
  const l = state.followUpLevel;
  if (!atLeast(l, 'suggest')) return 'none';
  if (!atLeast(l, 'prepare')) return 'suggest';
  if (!atLeast(l, 'execute_after_approval')) return 'draft';
  if (l === 'autonomous' && !state.paused) return 'auto_send';
  return 'draft_and_send_after_approval';
}

export function maySendNow(state: AutonomyState): boolean {
  return !state.paused && atLeast(state.followUpLevel, 'execute_after_approval');
}

/**
 * Front Desk (Antworten an anfragende Kunden), eigene Stufe `intakeLevel`:
 *  observe / analyze / suggest  Auftragskarte, Priorität, Übergabe – keine Texte an Kunden.
 *  prepare                      zusätzlich Rückfrage-/Bestätigungsentwürfe. Versand durch Mitarbeiter.
 *  execute_after_approval       Entwürfe werden nach Freigabe von WERKFLOW versendet.
 *  autonomous                   Rückfragen, Eingangsbestätigungen und Sicherheitshinweise ohne Freigabe,
 *                               nur wenn der Text keine Preis- oder Terminzusage enthält und nicht pausiert ist.
 * Absagen werden nie ohne Freigabe versendet.
 */
export type IntakePermission = 'none' | 'draft' | 'draft_and_send_after_approval' | 'auto_send';

export function intakePermission(state: AutonomyState): IntakePermission {
  const l = state.intakeLevel ?? DEFAULT_LEVEL;
  if (!atLeast(l, 'prepare')) return 'none';
  if (!atLeast(l, 'execute_after_approval')) return 'draft';
  if (l === 'autonomous' && !state.paused) return 'auto_send';
  return 'draft_and_send_after_approval';
}

export function mayDispatchIntakeReplies(state: AutonomyState): boolean {
  return !state.paused && atLeast(state.intakeLevel ?? DEFAULT_LEVEL, 'execute_after_approval');
}
