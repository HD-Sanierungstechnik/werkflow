/**
 * Autonomie und Pause: Der Inhaber bestimmt, wie viel WERKFLOW selbst tut.
 * Jede Änderung wird als Entscheidung (mit Begründung) im Gedächtnis und im
 * Aktivitätsprotokoll festgehalten.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { AUTONOMY_LABELS, AUTONOMY_LEVELS, DEFAULT_LEVEL, type AutonomyLevel, type AutonomyState } from '../domain/autonomy.js';
import { audit, loadUserRole } from './records.js';
import { remember } from './memory.js';

export async function getAutonomy(db: Db): Promise<AutonomyState> {
  const { rows } = await db.query('SELECT * FROM autonomy_settings WHERE tenant_id = app_current_tenant()');
  const r = rows[0];
  if (!r) return { followUpLevel: DEFAULT_LEVEL, intakeLevel: DEFAULT_LEVEL, paused: false, pausedAt: null, pauseReason: null };
  return { followUpLevel: r.followup_level, intakeLevel: r.intake_level ?? DEFAULT_LEVEL, paused: r.paused, pausedAt: r.paused_at ? new Date(r.paused_at) : null, pauseReason: r.pause_reason };
}

async function recordDecision(db: Db, tenantId: string, userId: string, summary: string, value: unknown, now: Date) {
  await remember(db, tenantId, 'owner', {
    layer: 'decision', subjectType: 'tenant', subjectId: tenantId, key: 'decision.automation', value, summary,
    source: { kind: 'owner_explicit', ref: `user:${userId}`, at: now.toISOString(), agent: 'owner' },
  }, now);
}

export async function setFollowUpLevel(db: Db, tenantId: string, userId: string, level: AutonomyLevel, reason: string | null, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'settings.update');
  if (!AUTONOMY_LEVELS.includes(level)) throw new Error(`Unbekannte Stufe: ${level}`);
  const before = await getAutonomy(db);
  await db.query(
    `INSERT INTO autonomy_settings (tenant_id, followup_level, updated_at, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id) DO UPDATE SET followup_level = $2, updated_at = $3, updated_by = $4`,
    [tenantId, level, now, userId],
  );
  const summary = `Nachfassen: „${AUTONOMY_LABELS[before.followUpLevel]}“ → „${AUTONOMY_LABELS[level]}“${reason ? `. Grund: ${reason}` : ''}`;
  await recordDecision(db, tenantId, userId, summary, { from: before.followUpLevel, to: level, reason, at: now.toISOString() }, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'autonomy.level_changed', entityType: 'tenant', entityId: tenantId, explanation: summary });
}

/** Front Desk: wie viel WERKFLOW gegenüber anfragenden Kunden selbst tun darf. */
export async function setIntakeLevel(db: Db, tenantId: string, userId: string, level: AutonomyLevel, reason: string | null, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'settings.update');
  if (!AUTONOMY_LEVELS.includes(level)) throw new Error(`Unbekannte Stufe: ${level}`);
  const before = await getAutonomy(db);
  await db.query(
    `INSERT INTO autonomy_settings (tenant_id, intake_level, updated_at, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id) DO UPDATE SET intake_level = $2, updated_at = $3, updated_by = $4`,
    [tenantId, level, now, userId],
  );
  const summary = `Anfragen (Front Desk): „${AUTONOMY_LABELS[before.intakeLevel ?? DEFAULT_LEVEL]}“ → „${AUTONOMY_LABELS[level]}“${reason ? `. Grund: ${reason}` : ''}`;
  await recordDecision(db, tenantId, userId, summary, { area: 'intake', from: before.intakeLevel, to: level, reason, at: now.toISOString() }, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'autonomy.intake_level_changed', entityType: 'tenant', entityId: tenantId, explanation: summary });
}

/** Alles anhalten, was nach außen wirkt. Wirkt sofort, auch auf bereits freigegebene Mails. */
export async function pauseAutomation(db: Db, tenantId: string, userId: string, reason: string | null, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'followup.cancel'); // auch Mitarbeiter dürfen im Notfall anhalten
  await db.query(
    `INSERT INTO autonomy_settings (tenant_id, paused, paused_at, paused_by, pause_reason, updated_at, updated_by)
     VALUES ($1, true, $2, $3, $4, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET paused = true, paused_at = $2, paused_by = $3, pause_reason = $4, updated_at = $2, updated_by = $3`,
    [tenantId, now, userId, reason],
  );
  const summary = `Automatik angehalten${reason ? `. Grund: ${reason}` : ''}`;
  await recordDecision(db, tenantId, userId, summary, { paused: true, reason, at: now.toISOString() }, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'autonomy.paused', entityType: 'tenant', entityId: tenantId, explanation: summary });
}

/** Fortsetzen darf nur, wer Einstellungen ändern darf. */
export async function resumeAutomation(db: Db, tenantId: string, userId: string, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'settings.update');
  await db.query(
    `UPDATE autonomy_settings SET paused = false, paused_at = NULL, paused_by = NULL, pause_reason = NULL, updated_at = $1, updated_by = $2`,
    [now, userId],
  );
  await recordDecision(db, tenantId, userId, 'Automatik fortgesetzt', { paused: false, at: now.toISOString() }, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'autonomy.resumed', entityType: 'tenant', entityId: tenantId });
}
