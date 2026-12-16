/**
 * Front-Desk-Kanäle einrichten: Website-Formular und WhatsApp.
 *
 * Website-Formular: Der öffentliche Schlüssel steht im Formular-Code der Website. In der Datenbank liegt
 * nur sein SHA-256-Hash (routing_key). Ein Schlüssel kann jederzeit widerrufen und neu erzeugt werden.
 * WhatsApp: Phone-Number-ID als Routing-Schlüssel, Zugangstoken AES-256-GCM-verschlüsselt. Verbunden wird
 * nur nach erfolgreicher Prüfung bei Meta (ohne Erfolg wird nichts gespeichert).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { decryptSecret, encryptSecret, type KeyRing } from '../security/secrets.js';
import { graphBaseUrl, type WhatsAppCredentials } from '../integrations/whatsapp.js';
import { audit, loadUserRole } from './records.js';

export const hashFormKey = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

export interface WebFormConfig { allowedOrigins: string[]; requireConsent: boolean }

export async function createWebForm(db: Db, tenantId: string, userId: string, label: string, config: WebFormConfig, now = new Date()): Promise<{ connectionId: string; publicKey: string }> {
  assertCan((await loadUserRole(db, userId)).role, 'integrations.manage');
  for (const o of config.allowedOrigins) if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)) throw new Error(`Ungültige Website-Adresse: ${o}`);
  const publicKey = `wf_form_${randomBytes(18).toString('base64url')}`;
  const { rows } = await db.query(
    `INSERT INTO connections (tenant_id, kind, label, account, config, access, status, routing_key, created_by, created_at)
     VALUES ($1, 'web_form', $2, $2, $3, 'read', 'connected', $4, $5, $6) RETURNING id`,
    [tenantId, label, JSON.stringify(config), hashFormKey(publicKey), userId, now],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'connection.created', entityType: 'connection', entityId: rows[0].id,
    explanation: `Website-Formular „${label}“ eingerichtet (erlaubte Websites: ${config.allowedOrigins.join(', ') || 'keine Einschränkung'}).` });
  return { connectionId: rows[0].id, publicKey };
}

export async function loadFormConfig(db: Db, connectionId: string): Promise<WebFormConfig | null> {
  const { rows } = await db.query(`SELECT config FROM connections WHERE id = $1 AND kind = 'web_form' AND status <> 'revoked'`, [connectionId]);
  return rows[0] ? { allowedOrigins: rows[0].config.allowedOrigins ?? [], requireConsent: rows[0].config.requireConsent !== false } : null;
}

const aad = (tenantId: string, phoneNumberId: string) => `whatsapp:${tenantId}:${phoneNumberId}`;

export type WhatsAppVerifier = (c: WhatsAppCredentials) => Promise<{ ok: boolean; error?: string; displayPhone?: string }>;

/** Echte Prüfung bei Meta: GET {graph}/{phone-number-id}. */
export const verifyWithMeta: WhatsAppVerifier = async (c) => {
  try {
    const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(c.phoneNumberId)}?fields=display_phone_number,verified_name`, {
      headers: { Authorization: `Bearer ${c.accessToken}` }, signal: AbortSignal.timeout(10000),
    });
    const json = (await res.json().catch(() => ({}))) as { display_phone_number?: string; error?: { message?: string } };
    if (!res.ok) return { ok: false, error: json.error?.message ?? `Meta antwortet mit ${res.status}` };
    return { ok: true, displayPhone: json.display_phone_number ?? '' };
  } catch (err) {
    return { ok: false, error: `Meta nicht erreichbar: ${(err as Error).message}` };
  }
};

export async function connectWhatsApp(
  db: Db, tenantId: string, userId: string, creds: WhatsAppCredentials, deps: { keyRing: KeyRing; verify?: WhatsAppVerifier }, now = new Date(),
): Promise<string> {
  assertCan((await loadUserRole(db, userId)).role, 'integrations.manage');
  const check = await (deps.verify ?? verifyWithMeta)(creds);
  if (!check.ok) throw new Error(`WhatsApp-Verbindung fehlgeschlagen: ${check.error}`);
  const enc = encryptSecret(creds.accessToken, deps.keyRing, aad(tenantId, creds.phoneNumberId));
  const cred = await db.query(
    `INSERT INTO integration_credentials (tenant_id, provider, account, ciphertext, key_version) VALUES ($1, 'whatsapp', $2, $3, $4)
     ON CONFLICT (tenant_id, provider, account) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, key_version = EXCLUDED.key_version RETURNING id`,
    [tenantId, creds.phoneNumberId, enc.ciphertext, enc.keyVersion],
  );
  const { rows } = await db.query(
    `INSERT INTO connections (tenant_id, kind, label, account, config, access, status, routing_key, credential_id, created_by, created_at)
     VALUES ($1, 'whatsapp', $2, $3, '{}', 'read_write', 'connected', $3, $4, $5, $6) RETURNING id`,
    [tenantId, `WhatsApp ${check.displayPhone ?? ''}`.trim(), creds.phoneNumberId, cred.rows[0].id, userId, now],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'connection.created', entityType: 'connection', entityId: rows[0].id, explanation: 'WhatsApp Business verbunden (Prüfung bei Meta erfolgreich).' });
  return rows[0].id;
}

export async function loadWhatsAppCredentials(db: Db, tenantId: string, keyRing: KeyRing): Promise<WhatsAppCredentials | null> {
  const { rows } = await db.query(
    `SELECT c.account, k.ciphertext, k.key_version FROM connections c JOIN integration_credentials k ON k.id = c.credential_id
      WHERE c.kind = 'whatsapp' AND c.status <> 'revoked' LIMIT 1`,
  );
  if (!rows[0]) return null;
  return { phoneNumberId: rows[0].account, accessToken: decryptSecret(rows[0].ciphertext, rows[0].key_version, keyRing, aad(tenantId, rows[0].account)) };
}
