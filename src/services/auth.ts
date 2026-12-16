/**
 * Anmeldung, Sitzungen, Einladungen (Ansatz aus AI Front Desk, an WERKFLOW angepasst).
 *
 * - Passwörter mit scrypt, nie im Klartext. Gleiche Antwortzeit, ob es das Konto gibt oder nicht.
 * - Sitzungs-Token: 32 Zufallsbytes im httpOnly-Cookie, in der Datenbank nur als SHA-256-Hash.
 * - CSRF-Token je Sitzung für jede ändernde Anfrage.
 * - Begrenzung der Anmeldeversuche je IP und je Konto (zentral in der Datenbank).
 * - Anders als in AI Front Desk gibt es keine Rolle, die RLS umgeht: Wo der Mandant noch unbekannt ist,
 *   helfen nur eng begrenzte SECURITY-DEFINER-Funktionen (Migration 005).
 * - Keine offene Registrierung: Betriebe werden angelegt, Personen eingeladen.
 */
import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { withAppRole, withTenant, type Db } from '../db/pool.js';
import { assertCan, PermissionDenied } from '../domain/access.js';
import type { Role } from '../domain/types.js';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../security/password.js';
import { audit, loadUserRole } from './records.js';

export const SESSION_DAYS = 14;
export const INVITE_HOURS = 72;
export const MIN_PASSWORD_LENGTH = 10;

export interface SessionContext {
  sessionId: string;
  userId: string;
  tenantId: string;
  role: Role;
  email: string;
  displayName: string | null;
  tenantName: string;
  csrfToken: string;
}

export class AuthError extends Error {
  constructor(message: string, readonly code: 'invalid_credentials' | 'rate_limited' | 'invalid_invite' | 'weak_password' | 'exists') { super(message); }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

async function hitRateLimit(db: Db, key: string, limit: number, windowSeconds: number, now: Date) {
  const windowStart = new Date(Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000);
  const { rows } = await db.query(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ($1, $2, 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1 RETURNING count`,
    [hashToken(key), windowStart],
  );
  return { allowed: rows[0].count <= limit, retryAfterSeconds: Math.ceil((windowStart.getTime() + windowSeconds * 1000 - now.getTime()) / 1000) };
}

function validatePassword(pw: string) {
  if (pw.length < MIN_PASSWORD_LENGTH) throw new AuthError(`Das Passwort braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`, 'weak_password');
  if (pw.length > 200) throw new AuthError('Das Passwort ist zu lang.', 'weak_password');
}

async function createSession(db: Db, tenantId: string, userId: string, meta: { ip?: string; userAgent?: string }, now: Date) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
  await db.query(
    `INSERT INTO sessions (tenant_id, user_id, token_hash, csrf_token, ip, user_agent, created_at, last_seen_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8)`,
    [tenantId, userId, hashToken(token), randomBytes(24).toString('base64url'), meta.ip?.slice(0, 64) ?? null, meta.userAgent?.slice(0, 300) ?? null, now, expiresAt],
  );
  return { token, expiresAt };
}

export async function login(pool: pg.Pool, email: string, password: string, meta: { ip?: string; userAgent?: string } = {}, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
  const e = email.trim().toLowerCase();
  // Zähler in eigener Transaktion: Auch ein fehlgeschlagener Versuch zählt.
  const [byIp, byEmail] = await withAppRole(pool, async (db) => [
    await hitRateLimit(db, `login-ip:${meta.ip ?? 'unbekannt'}`, 30, 900, now),
    await hitRateLimit(db, `login-email:${e}`, 8, 900, now),
  ]);
  if (!byIp!.allowed || !byEmail!.allowed) {
    throw new AuthError(`Zu viele Anmeldeversuche. Bitte in ${Math.ceil(Math.max(byIp!.retryAfterSeconds, byEmail!.retryAfterSeconds) / 60)} Minuten erneut versuchen.`, 'rate_limited');
  }
  const account = await withAppRole(pool, async (db) => (await db.query('SELECT * FROM app_login_lookup($1)', [e])).rows[0] ?? null);
  const ok = await verifyPassword(password, account?.password_hash ?? DUMMY_HASH);
  if (!account || !ok) throw new AuthError('E-Mail-Adresse oder Passwort ist falsch.', 'invalid_credentials');
  return withTenant(pool, account.tenant_id, async (db) => {
    const s = await createSession(db, account.tenant_id, account.user_id, meta, now);
    await audit(db, account.tenant_id, { actorType: 'user', actorId: account.user_id, action: 'auth.login', entityType: 'user', entityId: account.user_id, explanation: 'Anmeldung' });
    return s;
  });
}

export async function resolveSession(pool: pg.Pool, token: string | undefined | null, now = new Date()): Promise<SessionContext | null> {
  if (!token || token.length < 20 || token.length > 100) return null;
  const row = await withAppRole(pool, async (db) => (await db.query('SELECT * FROM app_session_resolve($1)', [hashToken(token)])).rows[0] ?? null);
  if (!row) return null;
  if (now.getTime() - new Date(row.last_seen_at).getTime() > 3_600_000) {
    await withTenant(pool, row.tenant_id, (db) => db.query('UPDATE sessions SET last_seen_at = $2 WHERE id = $1', [row.session_id, now]));
  }
  return { sessionId: row.session_id, userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email, displayName: row.display_name, tenantName: row.tenant_name, csrfToken: row.csrf_token };
}

export async function logout(pool: pg.Pool, session: SessionContext): Promise<void> {
  await withTenant(pool, session.tenantId, async (db) => {
    await db.query('DELETE FROM sessions WHERE id = $1', [session.sessionId]);
    await audit(db, session.tenantId, { actorType: 'user', actorId: session.userId, action: 'auth.logout', entityType: 'user', entityId: session.userId });
  });
}

/** Inhaber/Admin lädt eine Person ein (legt das Konto an, falls nötig). Liefert den einmaligen Token für den Link. */
export async function createInvite(db: Db, tenantId: string, byUserId: string, email: string, role: Role, now = new Date()): Promise<{ userId: string; token: string; expiresAt: Date }> {
  const inviter = await loadUserRole(db, byUserId);
  assertCan(inviter.role, 'settings.update');
  if (role === 'owner' && inviter.role !== 'owner') throw new PermissionDenied(inviter.role, 'settings.update');
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error('Ungültige E-Mail-Adresse.');
  const existing = (await db.query('SELECT id FROM users WHERE lower(email) = $1', [e])).rows[0];
  const userId: string = existing?.id ?? (await db.query('INSERT INTO users (tenant_id, email, role) VALUES ($1, $2, $3) RETURNING id', [tenantId, e, role])).rows[0].id;
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + INVITE_HOURS * 3_600_000);
  await db.query(`UPDATE account_invites SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`, [userId, now]); // alte Links ungültig
  await db.query('INSERT INTO account_invites (tenant_id, user_id, token_hash, created_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6)', [tenantId, userId, hashToken(token), byUserId, now, expiresAt]);
  await audit(db, tenantId, { actorType: 'user', actorId: byUserId, action: 'auth.invited', entityType: 'user', entityId: userId, explanation: `Einladung für ${e} (${role}), gültig ${INVITE_HOURS} Stunden.` });
  return { userId, token, expiresAt };
}

export async function describeInvite(pool: pg.Pool, token: string): Promise<{ email: string; tenantName: string } | null> {
  if (!token || token.length > 100) return null;
  const row = await withAppRole(pool, async (db) => (await db.query('SELECT * FROM app_invite_resolve($1)', [hashToken(token)])).rows[0] ?? null);
  return row ? { email: row.email, tenantName: row.tenant_name } : null;
}

/** Einladung annehmen: Passwort setzen, Link entwerten, alle alten Sitzungen beenden, direkt anmelden. */
export async function acceptInvite(pool: pg.Pool, token: string, password: string, meta: { ip?: string; userAgent?: string } = {}, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
  validatePassword(password);
  const row = await withAppRole(pool, async (db) => (await db.query('SELECT * FROM app_invite_resolve($1)', [hashToken(token)])).rows[0] ?? null);
  if (!row) throw new AuthError('Der Einladungslink ist ungültig oder abgelaufen.', 'invalid_invite');
  const hash = await hashPassword(password);
  return withTenant(pool, row.tenant_id, async (db) => {
    const used = await db.query('UPDATE account_invites SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id', [row.invite_id, now]);
    if (!used.rows[0]) throw new AuthError('Der Einladungslink wurde bereits benutzt.', 'invalid_invite');
    try {
      await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [row.user_id, hash]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new AuthError('Mit dieser E-Mail-Adresse gibt es bereits ein Konto in einem anderen Betrieb.', 'exists');
      throw err;
    }
    await db.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id]);
    await audit(db, row.tenant_id, { actorType: 'user', actorId: row.user_id, action: 'auth.password_set', entityType: 'user', entityId: row.user_id, explanation: 'Passwort über Einladungslink gesetzt.' });
    return createSession(db, row.tenant_id, row.user_id, meta, now);
  });
}

export async function changePassword(pool: pg.Pool, session: SessionContext, current: string, next: string): Promise<void> {
  validatePassword(next);
  const hash = await hashPassword(next);
  await withTenant(pool, session.tenantId, async (db) => {
    const row = (await db.query('SELECT password_hash FROM users WHERE id = $1', [session.userId])).rows[0];
    if (!row?.password_hash || !(await verifyPassword(current, row.password_hash))) throw new AuthError('Das aktuelle Passwort ist falsch.', 'invalid_credentials');
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [session.userId, hash]);
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [session.userId, session.sessionId]);
    await audit(db, session.tenantId, { actorType: 'user', actorId: session.userId, action: 'auth.password_changed', entityType: 'user', entityId: session.userId, explanation: 'Passwort geändert, andere Sitzungen beendet.' });
  });
}

/** Konto sperren (z. B. Mitarbeiter verlässt den Betrieb): sofort alle Sitzungen weg. */
export async function disableUser(db: Db, tenantId: string, byUserId: string, userId: string, now = new Date()): Promise<void> {
  assertCan((await loadUserRole(db, byUserId)).role, 'settings.update');
  if (userId === byUserId) throw new Error('Das eigene Konto kann nicht gesperrt werden.');
  await db.query('UPDATE users SET disabled_at = $2 WHERE id = $1', [userId, now]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  await audit(db, tenantId, { actorType: 'user', actorId: byUserId, action: 'auth.user_disabled', entityType: 'user', entityId: userId, explanation: 'Konto gesperrt, Sitzungen beendet.' });
}
