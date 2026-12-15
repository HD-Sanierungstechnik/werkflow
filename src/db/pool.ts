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
