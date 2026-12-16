/**
 * Betreiber-Werkzeug (läuft mit der Admin-Verbindung DATABASE_URL, nicht über die Oberfläche):
 *
 *   npm run account -- create-tenant --name "Huber Haustechnik" --owner inhaber@example.de [--display-name "Thomas Huber"]
 *   npm run account -- invite --tenant <uuid> --email person@example.de [--role staff|admin|viewer|owner]
 *
 * Gibt den einmaligen Einladungslink aus (72 Stunden gültig). WERKFLOW verschickt ihn nicht selbst:
 * Der Betreiber gibt ihn auf einem vertrauenswürdigen Weg weiter. Neue Betriebe starten in „Nur beobachten“.
 */
import { parseArgs } from 'node:util';
import { createPool, withTenant } from '../db/pool.js';
import type { Role } from '../domain/types.js';
import { createInvite } from '../services/auth.js';

const ROLES: Role[] = ['owner', 'admin', 'staff', 'viewer'];

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: { name: { type: 'string' }, owner: { type: 'string' }, 'display-name': { type: 'string' }, tenant: { type: 'string' }, email: { type: 'string' }, role: { type: 'string', default: 'staff' } },
  });
  const base = (process.env.PUBLIC_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const pool = createPool();
  try {
    if (command === 'create-tenant') {
      if (!values.name || !values.owner) throw new Error('Bitte --name und --owner angeben.');
      const email = values.owner.trim().toLowerCase();
      const client = await pool.connect();
      let tenantId: string, ownerId: string;
      try {
        await client.query('BEGIN');
        tenantId = (await client.query('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [values.name.trim()])).rows[0].id;
        ownerId = (await client.query(`INSERT INTO users (tenant_id, email, display_name, role) VALUES ($1, $2, $3, 'owner') RETURNING id`, [tenantId, email, values['display-name'] ?? null])).rows[0].id;
        await client.query('COMMIT');
      } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
      const inv = await withTenant(pool, tenantId, (db) => createInvite(db, tenantId, ownerId, email, 'owner'));
      console.log(`Betrieb angelegt: ${values.name} (${tenantId})`);
      console.log(`Einladungslink für ${email} (gültig bis ${inv.expiresAt.toISOString()}):\n${base}/einladung?token=${inv.token}`);
      return;
    }
    if (command === 'invite') {
      if (!values.tenant || !values.email) throw new Error('Bitte --tenant und --email angeben.');
      const role = values.role as Role;
      if (!ROLES.includes(role)) throw new Error(`Rolle muss eine von ${ROLES.join(', ')} sein.`);
      const tenantId = values.tenant;
      const owner = (await pool.query(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'owner' AND disabled_at IS NULL ORDER BY created_at LIMIT 1`, [tenantId])).rows[0];
      if (!owner) throw new Error('Betrieb nicht gefunden oder ohne aktiven Inhaber.');
      const inv = await withTenant(pool, tenantId, (db) => createInvite(db, tenantId, owner.id, values.email!, role));
      console.log(`Einladungslink für ${values.email} (${role}, gültig bis ${inv.expiresAt.toISOString()}):\n${base}/einladung?token=${inv.token}`);
      return;
    }
    throw new Error('Befehl: create-tenant oder invite');
  } finally {
    await pool.end();
  }
}

main().catch((err) => { console.error((err as Error).message); process.exit(1); });
