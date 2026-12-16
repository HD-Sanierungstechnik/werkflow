/**
 * Datenbankzugriff mit erzwungener Mandantentrennung.
 *
 * Alle fachlichen Zugriffe laufen über `withTenant`: Die Transaktion wechselt in die
 * Rolle werkflow_app (ohne RLS-Umgehung) und setzt app.tenant_id. Dadurch filtert
 * PostgreSQL selbst – ein vergessenes WHERE tenant_id im Code kann keine fremden
 * Daten preisgeben.
 */
import pg from 'pg';

export type Db = pg.PoolClient;

export function createPool(connectionString = process.env.DATABASE_URL): pg.Pool {
  if (!connectionString) throw new Error('DATABASE_URL ist nicht gesetzt.');
  return new pg.Pool({ connectionString, max: 10 });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function withTenant<T>(pool: pg.Pool, tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('Ungültige Mandanten-ID.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE werkflow_app');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Für den Hintergrund-Worker: Mandantenliste ohne RLS-Umgehung. */
export async function listTenantIds(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE werkflow_app');
    const { rows } = await client.query<{ id: string }>('SELECT app_list_tenant_ids() AS id');
    await client.query('COMMIT');
    return rows.map((r) => r.id);
  } finally {
    client.release();
  }
}

/**
 * Für öffentliche Eingänge (Website-Formular, WhatsApp): Routing-Schlüssel → Mandant + Verbindung.
 * Ohne RLS-Umgehung; die SECURITY-DEFINER-Funktion gibt nur aktive Verbindungen der zwei Kanalarten preis.
 */
export async function resolveIntakeRoute(pool: pg.Pool, kind: 'web_form' | 'whatsapp', routingKey: string): Promise<{ tenantId: string; connectionId: string } | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE werkflow_app');
    const { rows } = await client.query('SELECT tenant_id, connection_id FROM app_resolve_intake_route($1, $2)', [kind, routingKey]);
    await client.query('COMMIT');
    return rows[0] ? { tenantId: rows[0].tenant_id, connectionId: rows[0].connection_id } : null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Ohne Mandant, aber als werkflow_app (ohne RLS-Umgehung): nur für Anmeldung, Sitzung aus Cookie,
 * Einladungslinks und Anmelde-Begrenzung. Mandantendaten sind hier nur über die eng begrenzten
 * SECURITY-DEFINER-Funktionen erreichbar.
 */
export async function withAppRole<T>(pool: pg.Pool, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE werkflow_app');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
