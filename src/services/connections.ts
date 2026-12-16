/**
 * Verbindungen zu externen Quellen: verbinden, testen, synchronisieren, reparieren, widerrufen.
 *
 * Einheitlich für alle Anbindungen: Sync-Protokoll (`sync_runs`), Fortschritt (`sync_cursors`),
 * klassifizierte Fehler mit verständlichem Lösungsweg im Exception Center, Wiederholung mit
 * wachsendem Abstand, Widerruf mit Wahl, was mit importierten Daten geschieht.
 *
 * Zugangsdaten: nur verschlüsselt (AES-256-GCM, an Mandant und Konto gebunden), nie im Klartext,
 * nie in Protokollen.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { DAY_MS } from '../domain/text.js';
import { ConnectorError, type ConnectionTestResult, type MailCursor, type MailScope, type MailSource } from '../integrations/connector.js';
import { ImapMailSource, type ImapSettings } from '../integrations/imap.js';
import { decryptSecret, encryptSecret, type KeyRing } from '../security/secrets.js';
import { ingestMessage } from './ingestion.js';
import { audit, loadUserRole, raiseAttention, resolveAttentionByKey } from './records.js';

export type SourceFactory = (s: ImapSettings) => MailSource;
export interface ConnectionDeps {
  keyRing: KeyRing;
  /** Standard: echter IMAP-Zugriff. */
  sourceFactory?: SourceFactory;
}

export interface ImapConnectInput {
  label?: string;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  /** Adresse des Betriebs, z. B. info@huber-sanitaer.de */
  account: string;
}

export class ConnectionFailed extends Error {
  constructor(public readonly test: ConnectionTestResult) {
    super(test.error?.message ?? test.notes.join(' '));
    this.name = 'ConnectionFailed';
  }
}

const aad = (tenantId: string, account: string) => `${tenantId}:imap:${account.toLowerCase()}`;
const defaultFactory: SourceFactory = (s) => new ImapMailSource(s);

/** Wiederholung mit wachsendem Abstand: 5, 10, 20 … Minuten, höchstens 6 Stunden. */
export function nextAttemptAt(lastSyncAt: Date | null, failures: number): Date | null {
  if (!lastSyncAt || failures === 0) return null;
  const minutes = Math.min(5 * 2 ** (failures - 1), 360);
  return new Date(lastSyncAt.getTime() + minutes * 60_000);
}

// ------------------------------------------------------------------ Verbinden

export async function connectImap(
  db: Db, tenantId: string, userId: string, input: ImapConnectInput, deps: ConnectionDeps, now = new Date(),
): Promise<{ connectionId: string; test: ConnectionTestResult }> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'integrations.manage');
  const source = (deps.sourceFactory ?? defaultFactory)({ ...input });
  let test: ConnectionTestResult;
  try { test = await source.test(); } finally { await source.close(); }
  // Ohne erfolgreichen Test wird nichts gespeichert, auch kein Passwort.
  if (!test.ok) throw new ConnectionFailed(test);

  const enc = encryptSecret(input.password, deps.keyRing, aad(tenantId, input.account));
  const cred = await db.query(
    `INSERT INTO integration_credentials (tenant_id, provider, account, ciphertext, key_version) VALUES ($1, 'imap', $2, $3, $4)
     ON CONFLICT (tenant_id, provider, account) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, key_version = EXCLUDED.key_version
     RETURNING id`,
    [tenantId, input.account.toLowerCase(), enc.ciphertext, enc.keyVersion],
  );
  const { rows } = await db.query(
    `INSERT INTO connections (tenant_id, kind, label, account, config, access, status, credential_id, created_by, created_at)
     VALUES ($1, 'imap', $2, $3, $4, 'read', 'connected', $5, $6, $7) RETURNING id`,
    [tenantId, input.label ?? `Postfach ${input.account}`, input.account.toLowerCase(),
      JSON.stringify({ host: input.host, port: input.port, secure: input.secure, user: input.user, folders: test.scopes }),
      cred.rows[0].id, userId, now],
  );
  const connectionId = rows[0].id as string;
  await audit(db, tenantId, {
    actorType: 'user', actorId: userId, action: 'connection.created', entityType: 'connection', entityId: connectionId,
    explanation: `Postfach ${input.account} verbunden (nur lesend). ${test.notes.join(' ')}`,
  });
  return { connectionId, test };
}

async function loadConnection(db: Db, connectionId: string) {
  const c = (await db.query(`SELECT * FROM connections WHERE id = $1`, [connectionId])).rows[0];
  if (!c) throw new Error('Verbindung nicht gefunden.');
  return c;
}

async function openSource(db: Db, tenantId: string, conn: Record<string, any>, deps: ConnectionDeps): Promise<MailSource> {
  const cred = (await db.query(`SELECT * FROM integration_credentials WHERE id = $1`, [conn.credential_id])).rows[0];
  if (!cred) throw new ConnectorError('auth', 'Für diese Verbindung sind keine Zugangsdaten mehr hinterlegt.');
  const password = decryptSecret(cred.ciphertext, cred.key_version, deps.keyRing, aad(tenantId, conn.account));
  const cfg = conn.config as { host: string; port: number; secure: boolean; user: string };
  return (deps.sourceFactory ?? defaultFactory)({ ...cfg, password, account: conn.account });
}

// ------------------------------------------------------------------ Synchronisieren

export interface SyncReport {
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  reason?: string;
  runId?: string;
  stats: { fetched: number; newMessages: number; duplicates: number; quotesDetected: number; repliesProcessed: number; resets: number };
  error?: { kind: string; message: string };
}

const ERROR_ATTENTION: Record<string, { kind: string; key: (id: string) => string }> = {
  auth: { kind: 'CONNECTION_AUTH_FAILED', key: (id) => `conn-auth:${id}` },
  unreachable: { kind: 'CONNECTION_UNREACHABLE', key: (id) => `conn-unreachable:${id}` },
  permission: { kind: 'CONNECTION_PERMISSION', key: (id) => `conn-permission:${id}` },
  protocol: { kind: 'CONNECTION_PROTOCOL', key: (id) => `conn-protocol:${id}` },
};
const allErrorKeys = (id: string) => Object.values(ERROR_ATTENTION).map((e) => e.key(id));

export async function syncConnection(
  db: Db, tenantId: string, connectionId: string, deps: ConnectionDeps,
  opts: { now?: Date; batchSize?: number; initialWindowDays?: number; force?: boolean } = {},
): Promise<SyncReport> {
  const now = opts.now ?? new Date();
  const stats = { fetched: 0, newMessages: 0, duplicates: 0, quotesDetected: 0, repliesProcessed: 0, resets: 0 };
  const conn = await loadConnection(db, connectionId);
  if (conn.kind !== 'imap') return { status: 'skipped', reason: 'Diese Quelle wird per Datei-Import aktualisiert.', stats };
  if (conn.status === 'revoked') return { status: 'skipped', reason: 'Verbindung wurde widerrufen. Es wird nichts mehr abgerufen.', stats };
  if (conn.status === 'needs_reauth') return { status: 'skipped', reason: 'Zugangsdaten müssen erneuert werden.', stats };
  const retryAt = nextAttemptAt(conn.last_sync_at ? new Date(conn.last_sync_at) : null, conn.consecutive_failures);
  if (!opts.force && retryAt && now < retryAt) return { status: 'skipped', reason: `Nächster Versuch ab ${retryAt.toISOString()}.`, stats };

  const cursors = (await db.query(`SELECT * FROM sync_cursors WHERE connection_id = $1`, [connectionId])).rows;
  const trigger = cursors.length ? 'incremental' : 'initial';
  const run = await db.query(
    `INSERT INTO sync_runs (tenant_id, connection_id, trigger, started_at, status) VALUES ($1, $2, $3, $4, 'running') RETURNING id`,
    [tenantId, connectionId, trigger, now],
  );
  const runId = run.rows[0].id as string;
  const since = new Date(now.getTime() - (opts.initialWindowDays ?? 365) * DAY_MS);
  let source: MailSource | null = null;
  let failure: ConnectorError | null = null;

  try {
    source = await openSource(db, tenantId, conn, deps);
    // Erst Gesendet (Angebote entstehen), dann Posteingang (Antworten werden zugeordnet).
    for (const scope of ['sent', 'inbox'] as MailScope[]) {
      const row = cursors.find((c) => c.scope === scope);
      let cursor: MailCursor | null = row ? { uidValidity: row.uid_validity, lastUid: Number(row.last_uid) } : null;
      for (;;) {
        const batch = await source.fetch(scope, cursor, { since, limit: opts.batchSize ?? 200 });
        if (batch.resetDetected) stats.resets++;
        for (const m of batch.messages) {
          stats.fetched++;
          if (!m.fromAddress) continue;
          const r = await ingestMessage(db, tenantId, { ...m, sourceConnectionId: connectionId });
          if (r.duplicate) { stats.duplicates++; continue; }
          stats.newMessages++;
          if (r.quoteId) stats.quotesDetected++;
          if (r.replyMatchedQuoteId) stats.repliesProcessed++;
        }
        cursor = batch.cursor;
        await db.query(
          `INSERT INTO sync_cursors (tenant_id, connection_id, scope, uid_validity, last_uid, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (connection_id, scope) DO UPDATE SET uid_validity = EXCLUDED.uid_validity, last_uid = EXCLUDED.last_uid, updated_at = EXCLUDED.updated_at`,
          [tenantId, connectionId, scope, cursor.uidValidity, cursor.lastUid, now],
        );
        if (!batch.more) break;
      }
    }
  } catch (err) {
    failure = err instanceof ConnectorError ? err : new ConnectorError('protocol', (err as Error).message, err);
  } finally {
    await source?.close();
  }

  if (!failure) {
    await db.query(
      `UPDATE connections SET status = 'connected', consecutive_failures = 0, last_sync_at = $2, last_success_at = $2, last_error = NULL WHERE id = $1`,
      [connectionId, now],
    );
    await resolveAttentionByKey(db, allErrorKeys(connectionId), now);
    await db.query(`UPDATE sync_runs SET status = 'ok', finished_at = $2, stats = $3 WHERE id = $1`, [runId, now, JSON.stringify(stats)]);
    await audit(db, tenantId, {
      actorType: 'system', action: 'connection.synced', entityType: 'connection', entityId: connectionId,
      explanation: `${stats.newMessages} neue Nachrichten, ${stats.quotesDetected} Angebote erkannt.`, details: { ...stats, trigger },
    });
    return { status: 'ok', runId, stats };
  }

  const failures = Number(conn.consecutive_failures) + 1;
  const status = failure.kind === 'auth' ? 'needs_reauth' : failure.kind === 'unreachable' && failures < 3 ? conn.status : 'error';
  await db.query(
    `UPDATE connections SET status = $2, consecutive_failures = $3, last_sync_at = $4, last_error = $5 WHERE id = $1`,
    [connectionId, status, failures, now, failure.message],
  );
  const partial = stats.newMessages > 0;
  await db.query(`UPDATE sync_runs SET status = $2, finished_at = $3, stats = $4, error = $5 WHERE id = $1`, [
    runId, partial ? 'partial' : 'failed', now, JSON.stringify(stats), `${failure.kind}: ${failure.message}`,
  ]);
  // Ein einzelner Netzwerkaussetzer ist kein Alarm. Ab dem dritten Fehlschlag in Folge wird der Inhaber informiert.
  if (failure.kind !== 'unreachable' || failures >= 3) {
    const meta = ERROR_ATTENTION[failure.kind]!;
    await raiseAttention(db, tenantId, {
      kind: meta.kind, priority: failure.kind === 'auth' ? 'urgent' : 'normal',
      explanation: `${conn.label}: ${failure.message} ${RESOLUTION[failure.kind]}`, dedupeKey: meta.key(connectionId),
    }, now);
  }
  await audit(db, tenantId, {
    actorType: 'system', action: 'connection.sync_failed', entityType: 'connection', entityId: connectionId,
    reasonCodes: [failure.kind], explanation: failure.message, details: { ...stats, failures },
  });
  return { status: partial ? 'partial' : 'failed', runId, stats, error: { kind: failure.kind, message: failure.message } };
}

export const RESOLUTION: Record<string, string> = {
  auth: 'Bitte das Passwort bzw. App-Passwort in den Einstellungen neu eingeben. Bis dahin ruft WERKFLOW nichts ab; bereits Importiertes bleibt erhalten.',
  unreachable: 'WERKFLOW versucht es automatisch erneut. Bleibt der Fehler, bitte Servername und Port prüfen.',
  permission: 'Bitte prüfen, ob der Ordner im Postfach existiert und für dieses Konto lesbar ist.',
  protocol: 'Bitte Servereinstellungen prüfen. Bleibt der Fehler, hilft unser Support.',
};

// ------------------------------------------------------------------ Reparieren

export async function updateImapPassword(
  db: Db, tenantId: string, userId: string, connectionId: string, password: string, deps: ConnectionDeps, now = new Date(),
): Promise<ConnectionTestResult> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'integrations.manage');
  const conn = await loadConnection(db, connectionId);
  if (conn.status === 'revoked') throw new Error('Eine widerrufene Verbindung kann nicht repariert werden. Bitte neu verbinden.');
  const cfg = conn.config as { host: string; port: number; secure: boolean; user: string };
  const source = (deps.sourceFactory ?? defaultFactory)({ ...cfg, password, account: conn.account });
  let test: ConnectionTestResult;
  try { test = await source.test(); } finally { await source.close(); }
  if (!test.ok) throw new ConnectionFailed(test);
  const enc = encryptSecret(password, deps.keyRing, aad(tenantId, conn.account));
  await db.query(`UPDATE integration_credentials SET ciphertext = $2, key_version = $3 WHERE id = $1`, [conn.credential_id, enc.ciphertext, enc.keyVersion]);
  await db.query(`UPDATE connections SET status = 'connected', consecutive_failures = 0, last_error = NULL WHERE id = $1`, [connectionId]);
  await resolveAttentionByKey(db, allErrorKeys(connectionId), now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'connection.credentials_updated', entityType: 'connection', entityId: connectionId });
  return test;
}

// ------------------------------------------------------------------ Widerrufen

export interface RevokeReport { deletedMessages: number; deletedQuotes: number; deletedCustomers: number; keptData: boolean }

/**
 * Widerruf: Zugangsdaten werden gelöscht (kein weiterer Abruf möglich), die Verbindung bleibt als
 * Herkunftsnachweis mit Status „widerrufen“. Importierte Daten bleiben (`keep`) oder werden gelöscht
 * (`delete`), inklusive Kunden, die nur aus dieser Quelle stammen, und ihres Gedächtnisses.
 */
export async function revokeConnection(
  db: Db, tenantId: string, userId: string, connectionId: string, data: 'keep' | 'delete', now = new Date(),
): Promise<RevokeReport> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'integrations.manage');
  if (data === 'delete') assertCan(user.role, 'memory.delete');
  const conn = await loadConnection(db, connectionId);
  if (conn.status === 'revoked') throw new Error('Verbindung ist bereits widerrufen.');

  await db.query(`UPDATE connections SET status = 'revoked', revoked_at = $2, revoked_by = $3, credential_id = NULL WHERE id = $1`, [connectionId, now, userId]);
  if (conn.credential_id) await db.query(`DELETE FROM integration_credentials WHERE id = $1`, [conn.credential_id]);
  await db.query(`DELETE FROM sync_cursors WHERE connection_id = $1`, [connectionId]);
  await resolveAttentionByKey(db, [...allErrorKeys(connectionId), `import-gaps:${connectionId}`, `import-rejected:${connectionId}`], now);

  const report: RevokeReport = { deletedMessages: 0, deletedQuotes: 0, deletedCustomers: 0, keptData: data === 'keep' };
  if (data === 'delete') {
    const affected = (await db.query(
      `SELECT DISTINCT customer_id FROM (
         SELECT customer_id FROM messages WHERE source_connection_id = $1
         UNION SELECT customer_id FROM quotes WHERE source_connection_id = $1
         UNION SELECT customer_id FROM customer_identities WHERE connection_id = $1) x WHERE customer_id IS NOT NULL`,
      [connectionId],
    )).rows.map((r) => r.customer_id as string);
    report.deletedQuotes = (await db.query(`DELETE FROM quotes WHERE source_connection_id = $1`, [connectionId])).rowCount ?? 0;
    report.deletedMessages = (await db.query(`DELETE FROM messages WHERE source_connection_id = $1`, [connectionId])).rowCount ?? 0;
    await db.query(`DELETE FROM customer_identities WHERE connection_id = $1`, [connectionId]);
    await db.query(`DELETE FROM external_records WHERE connection_id = $1`, [connectionId]);
    // Kunden ohne verbleibende Herkunft (keine Nachricht, kein Angebot, keine Kennung aus anderer Quelle).
    const orphans = (await db.query(
      `SELECT c.id FROM customers c WHERE c.id = ANY($1)
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.customer_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.customer_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM customer_identities i WHERE i.customer_id = c.id)`,
      [affected],
    )).rows.map((r) => r.id as string);
    if (orphans.length) {
      await db.query(`DELETE FROM memory_records WHERE subject_type = 'customer' AND subject_id = ANY($1)`, [orphans]);
      await db.query(`DELETE FROM memory_feedback_events WHERE subject_id = ANY($1)`, [orphans]);
      report.deletedCustomers = (await db.query(`DELETE FROM customers WHERE id = ANY($1)`, [orphans])).rowCount ?? 0;
    }
  }
  await audit(db, tenantId, {
    actorType: 'user', actorId: userId, action: 'connection.revoked', entityType: 'connection', entityId: connectionId,
    explanation: data === 'keep'
      ? 'Verbindung widerrufen, Zugangsdaten gelöscht. Bereits importierte Daten bleiben erhalten.'
      : 'Verbindung widerrufen, Zugangsdaten und alle daraus importierten Daten gelöscht.',
    details: { ...report },
  });
  return report;
}

// ------------------------------------------------------------------ Übersicht

const STATUS_TEXT: Record<string, string> = {
  connected: 'Verbunden (nur lesend)',
  error: 'Störung',
  needs_reauth: 'Anmeldung erneuern',
  revoked: 'Widerrufen',
};

export async function listConnections(db: Db, userId: string) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const { rows } = await db.query(
    `SELECT c.id, c.kind, c.label, c.account, c.access, c.status, c.last_sync_at, c.last_success_at, c.last_error, c.consecutive_failures,
            (SELECT row_to_json(r) FROM (SELECT trigger, started_at, status, stats, error FROM sync_runs s
               WHERE s.connection_id = c.id ORDER BY started_at DESC LIMIT 1) r) AS last_run
       FROM connections c ORDER BY c.created_at`,
  );
  return rows.map((r) => ({ ...r, statusText: STATUS_TEXT[r.status] ?? r.status }));
}

export async function getSyncLog(db: Db, userId: string, connectionId: string, limit = 20) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  return (await db.query(
    `SELECT id, trigger, started_at, finished_at, status, stats, error FROM sync_runs WHERE connection_id = $1 ORDER BY started_at DESC LIMIT $2`,
    [connectionId, limit],
  )).rows;
}
