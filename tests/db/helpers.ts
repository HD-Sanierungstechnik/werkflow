/**
 * Testumgebung gegen eine ECHTE PostgreSQL-Datenbank (TEST_DATABASE_URL).
 * Die Datenbank wird pro Testdatei vollständig neu aufgebaut.
 */
import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';
import type { MailProvider, OutgoingMail } from '../../src/integrations/mail.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgresql://root@%2Fvar%2Frun%2Fpostgresql/werkflow_test';

export async function freshDb(): Promise<pg.Pool> {
  const admin = new pg.Pool({ connectionString: TEST_DB, max: 5 });
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(admin);
  return admin;
}

/** Legt einen Betrieb samt Inhaber an (als Admin, außerhalb der RLS). */
export async function seedTenant(pool: pg.Pool, name: string, plan = 'starter', settings: object = {}, level = 'execute_after_approval') {
  const t = (await pool.query('INSERT INTO tenants (name, plan) VALUES ($1, $2) RETURNING id', [name, plan])).rows[0].id as string;
  const mk = async (role: string) =>
    (await pool.query('INSERT INTO users (tenant_id, email, role) VALUES ($1, $2, $3) RETURNING id', [t, `${role}@${t.slice(0, 8)}.de`, role])).rows[0].id as string;
  const owner = await mk('owner');
  const staff = await mk('staff');
  const viewer = await mk('viewer');
  await pool.query('INSERT INTO revenue_settings (tenant_id, settings) VALUES ($1, $2)', [
    t, JSON.stringify({ senderName: 'Thomas Huber', companyName: name, signature: name, ...settings }),
  ]);
  // Wie ein Inhaber nach der Testphase: Nachfassen nach Freigabe.
  if (level) await pool.query('INSERT INTO autonomy_settings (tenant_id, followup_level) VALUES ($1, $2)', [t, level]);
  return { tenantId: t, owner, staff, viewer };
}

/**
 * TEST-ATTRAPPE eines Postfachs. Keine echte Integration – simuliert Versand,
 * Ausfälle und den Gesendet-Ordner, um die Versandlogik zu prüfen.
 */
export class FakeMailbox implements MailProvider {
  readonly name = 'test-fake';
  sent: OutgoingMail[] = [];
  failNext = 0;
  /** Simuliert: Mail ist raus, aber die Bestätigung geht verloren (Absturz). */
  crashAfterSend = false;
  async send(mail: OutgoingMail) {
    if (this.failNext > 0) { this.failNext--; throw new Error('SMTP 451 temporär nicht verfügbar'); }
    this.sent.push(mail);
    if (this.crashAfterSend) throw new Error('Verbindung nach Versand abgebrochen');
  }
  async wasSent(messageId: string) { return this.sent.some((m) => m.messageId === messageId); }
}

export const pdf = (filename: string) => ({ filename, mimeType: 'application/pdf' });
