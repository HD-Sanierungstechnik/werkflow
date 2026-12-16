/**
 * Datei-Import (CSV/Excel-Export aus Fachsoftware) als Quelle wie jede andere Verbindung.
 *
 * Erneuter Import desselben Exports erkennt neue, geänderte und fehlende Datensätze.
 * Lokale Änderungen in WERKFLOW werden nie still überschrieben: Weicht die Quelle von einem
 * Wert ab, den jemand in WERKFLOW geändert hat, entsteht ein Konflikt zur Entscheidung.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { readCustomerCsv, readQuoteCsv, type QuoteRow } from '../domain/csv.js';
import { loadMatchPool, resolveCustomer } from './customerMatching.js';
import { audit, loadUserRole, raiseAttention } from './records.js';

export async function createFileSource(db: Db, tenantId: string, userId: string, label: string, now = new Date()): Promise<string> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'integrations.manage');
  const { rows } = await db.query(
    `INSERT INTO connections (tenant_id, kind, label, account, access, status, created_by, created_at)
     VALUES ($1, 'csv', $2, $2, 'read', 'connected', $3, $4) RETURNING id`,
    [tenantId, label, userId, now],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'connection.created', entityType: 'connection', entityId: rows[0].id, explanation: `Datei-Quelle „${label}“ angelegt.` });
  return rows[0].id;
}

async function startRun(db: Db, tenantId: string, connectionId: string, userId: string, now: Date) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'integrations.manage');
  const conn = (await db.query(`SELECT * FROM connections WHERE id = $1`, [connectionId])).rows[0];
  if (!conn || conn.kind !== 'csv') throw new Error('Datei-Quelle nicht gefunden.');
  if (conn.status === 'revoked') throw new Error('Diese Quelle wurde widerrufen. Import nicht möglich.');
  const run = await db.query(
    `INSERT INTO sync_runs (tenant_id, connection_id, trigger, started_at, status) VALUES ($1, $2, 'import', $3, 'running') RETURNING id`,
    [tenantId, connectionId, now],
  );
  return run.rows[0].id as string;
}

async function finishRun(db: Db, tenantId: string, connectionId: string, runId: string, stats: Record<string, unknown>, rejected: { line: number; reason: string }[], now: Date) {
  await db.query(`UPDATE sync_runs SET status = $2, finished_at = $3, stats = $4 WHERE id = $1`, [
    runId, rejected.length ? 'partial' : 'ok', now, JSON.stringify({ ...stats, rejected }),
  ]);
  await db.query(`UPDATE connections SET last_sync_at = $2, last_success_at = $2 WHERE id = $1`, [connectionId, now]);
  if (rejected.length) {
    await raiseAttention(db, tenantId, {
      kind: 'IMPORT_ROWS_REJECTED', priority: 'normal', dedupeKey: `import-rejected:${connectionId}`,
      explanation: `${rejected.length} Zeile(n) wurden nicht übernommen: ${rejected.slice(0, 5).map((r) => `Zeile ${r.line}: ${r.reason}`).join(' ')}`,
    }, now);
  }
}

const hash = (o: unknown) => createHash('sha256').update(JSON.stringify(o)).digest('hex');

export interface CustomerImportReport { created: number; matchedByNumber: number; matchedByEmail: number; reviewCandidates: number; rejected: number; missingColumns: string[] }

export async function importCustomers(db: Db, tenantId: string, userId: string, connectionId: string, csv: string, now = new Date()): Promise<CustomerImportReport> {
  const runId = await startRun(db, tenantId, connectionId, userId, now);
  const parsed = readCustomerCsv(csv);
  const report: CustomerImportReport = { created: 0, matchedByNumber: 0, matchedByEmail: 0, reviewCandidates: 0, rejected: parsed.rejected.length, missingColumns: parsed.missingColumns };
  if (!parsed.missingColumns.length) {
    const pool = await loadMatchPool(db);
    for (const row of parsed.rows) {
      const r = await resolveCustomer(db, tenantId, connectionId, row, pool);
      if (r.how === 'created') report.created++;
      else if (r.how === 'customer_number') report.matchedByNumber++;
      else report.matchedByEmail++;
      report.reviewCandidates += r.reviewCandidates;
      const ext = row.customerNumber ?? row.email ?? `zeile-${row.line}`;
      await db.query(
        `INSERT INTO external_records (tenant_id, connection_id, entity_type, external_id, entity_id, content_hash, data, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'customer', $3, $4, $5, $6, $7, $7)
         ON CONFLICT (connection_id, entity_type, external_id) DO UPDATE SET entity_id = EXCLUDED.entity_id, content_hash = EXCLUDED.content_hash,
           data = EXCLUDED.data, last_seen_at = EXCLUDED.last_seen_at, missing_since = NULL`,
        [tenantId, connectionId, ext, r.customerId, hash(row), JSON.stringify({ ...row, line: undefined }), now],
      );
    }
  }
  await finishRun(db, tenantId, connectionId, runId, { ...report }, parsed.rejected, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'import.customers', entityType: 'connection', entityId: connectionId, details: { ...report } });
  return report;
}

export interface QuoteImportReport {
  created: number; linkedToMailQuote: number; unchanged: number; updated: number; conflicts: number;
  incomplete: number; missingFromExport: number; rejected: number; missingColumns: string[];
}

type Tracked = { amount_net_cents: number | null; valid_until: string | null; status: string; title: string };
const tracked = (r: QuoteRow): Tracked => ({
  amount_net_cents: r.amountNetCents, valid_until: r.validUntil?.toISOString() ?? null, status: r.status ?? 'open', title: r.title,
});

export async function importQuotes(db: Db, tenantId: string, userId: string, connectionId: string, csv: string, now = new Date()): Promise<QuoteImportReport> {
  const runId = await startRun(db, tenantId, connectionId, userId, now);
  const parsed = readQuoteCsv(csv);
  const report: QuoteImportReport = {
    created: 0, linkedToMailQuote: 0, unchanged: 0, updated: 0, conflicts: 0, incomplete: 0, missingFromExport: 0,
    rejected: parsed.rejected.length, missingColumns: parsed.missingColumns,
  };
  if (parsed.missingColumns.length) {
    await finishRun(db, tenantId, connectionId, runId, { ...report }, parsed.rejected, now);
    return report;
  }
  const pool = await loadMatchPool(db);
  const seen: string[] = [];
  for (const row of parsed.rows) {
    seen.push(row.quoteNumber);
    if (row.gaps.length) report.incomplete++;
    const t = tracked(row);
    const h = hash(t);
    const ext = (await db.query(`SELECT * FROM external_records WHERE connection_id = $1 AND entity_type = 'quote' AND external_id = $2`, [connectionId, row.quoteNumber])).rows[0];

    if (!ext) {
      const cust = await resolveCustomer(db, tenantId, connectionId, { customerNumber: row.customerNumber, name: row.customerName, email: row.email }, pool);
      // Dasselbe Angebot wurde evtl. schon aus dem Postfach erkannt: verknüpfen statt doppelt anlegen.
      const mailQuote = (await db.query(`SELECT id FROM quotes WHERE customer_id = $1 AND upper(quote_number) = upper($2)`, [cust.customerId, row.quoteNumber])).rows[0];
      let quoteId: string;
      if (mailQuote) {
        quoteId = mailQuote.id;
        await db.query(
          `UPDATE quotes SET amount_net_cents = coalesce(amount_net_cents, $2), valid_until = coalesce(valid_until, $3),
                  data_gaps = CASE WHEN $2::bigint IS NOT NULL THEN array_remove(data_gaps, 'amount_net') ELSE data_gaps END,
                  external_ref = $4 WHERE id = $1`,
          [quoteId, row.amountNetCents, row.validUntil, row.quoteNumber],
        );
        await db.query(`UPDATE quotes SET data_gaps = array_remove(data_gaps, 'valid_until') WHERE id = $1 AND valid_until IS NOT NULL`, [quoteId]);
        report.linkedToMailQuote++;
      } else {
        const closed = row.status === 'accepted' || row.status === 'declined';
        const ins = await db.query(
          `INSERT INTO quotes (tenant_id, customer_id, source_message_id, source_connection_id, external_ref, quote_number, title, amount_net_cents,
             sent_at, valid_until, status, status_changed_at, detection_verdict, detection, data_gaps, field_sources)
           VALUES ($1,$2,NULL,$3,$4,$4,$5,$6,$7,$8,$9,$10,'imported',$11,$12,$13) RETURNING id`,
          [tenantId, cust.customerId, connectionId, row.quoteNumber, row.title, row.amountNetCents, row.date, row.validUntil,
            row.status ?? 'open', closed ? now : null, JSON.stringify({ source: 'file_import', line: row.line, reasons: ['Aus Datei-Import der Fachsoftware.'] }),
            row.gaps, JSON.stringify({ all: { document: 'Datei-Import', line: row.line } })],
        );
        quoteId = ins.rows[0].id;
        report.created++;
        await audit(db, tenantId, { actorType: 'system', action: 'quote.imported', entityType: 'quote', entityId: quoteId, explanation: `Angebot ${row.quoteNumber} aus Datei-Import.` });
      }
      await db.query(
        `INSERT INTO external_records (tenant_id, connection_id, entity_type, external_id, entity_id, content_hash, data, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'quote', $3, $4, $5, $6, $7, $7)`,
        [tenantId, connectionId, row.quoteNumber, quoteId, h, JSON.stringify(t), now],
      );
      continue;
    }

    if (ext.content_hash === h) {
      await db.query(`UPDATE external_records SET last_seen_at = $2, missing_since = NULL WHERE connection_id = $1 AND entity_type = 'quote' AND external_id = $3`, [connectionId, now, row.quoteNumber]);
      report.unchanged++;
      continue;
    }

    // Geändert in der Quelle. Übernehmen nur, wo WERKFLOW noch den zuletzt importierten Wert hat.
    const prev = ext.data as Tracked;
    const q = (await db.query(`SELECT * FROM quotes WHERE id = $1`, [ext.entity_id])).rows[0];
    if (!q) continue;
    const local: Tracked = {
      amount_net_cents: q.amount_net_cents === null ? null : Number(q.amount_net_cents),
      valid_until: q.valid_until ? new Date(q.valid_until).toISOString() : null, status: q.status, title: q.title,
    };
    const conflicts: string[] = [];
    const apply: Partial<Tracked> = {};
    for (const k of Object.keys(t) as (keyof Tracked)[]) {
      if (t[k] === prev[k]) continue;                       // in der Quelle unverändert
      if (local[k] === prev[k]) (apply as Record<string, unknown>)[k] = t[k]; // lokal unverändert → übernehmen
      else if (local[k] !== t[k]) conflicts.push(k);       // beide geändert, unterschiedlich → Konflikt
    }
    if (Object.keys(apply).length) {
      await db.query(
        `UPDATE quotes SET amount_net_cents = $2, valid_until = $3, title = $4, status = $5,
                status_changed_at = CASE WHEN status <> $5 THEN $6 ELSE status_changed_at END WHERE id = $1`,
        [q.id, apply.amount_net_cents !== undefined ? apply.amount_net_cents : local.amount_net_cents,
          apply.valid_until !== undefined ? apply.valid_until : local.valid_until, apply.title ?? local.title, apply.status ?? local.status, now],
      );
      if (apply.status && apply.status !== 'open') {
        await db.query(`UPDATE follow_ups SET status = 'cancelled', cancel_reason = 'quote_closed', cancelled_at = $2 WHERE quote_id = $1 AND status IN ('draft', 'approved')`, [q.id, now]);
      }
      report.updated++;
    }
    if (conflicts.length) {
      report.conflicts++;
      const labels: Record<string, string> = { amount_net_cents: 'Nettobetrag', valid_until: 'Gültig bis', status: 'Status', title: 'Titel' };
      await raiseAttention(db, tenantId, {
        quoteId: q.id, customerId: q.customer_id, kind: 'SYNC_CONFLICT', priority: 'normal', dedupeKey: `conflict:${q.id}`,
        explanation: `Angebot ${row.quoteNumber}: ${conflicts.map((c) => labels[c]).join(', ')} wurde in WERKFLOW und in der Fachsoftware unterschiedlich geändert. WERKFLOW hat nichts überschrieben. Welcher Wert gilt?`,
      }, now);
    }
    await db.query(
      `UPDATE external_records SET content_hash = $3, data = $4, last_seen_at = $5, missing_since = NULL WHERE connection_id = $1 AND entity_type = 'quote' AND external_id = $2`,
      [connectionId, row.quoteNumber, h, JSON.stringify(t), now],
    );
  }

  // Nicht mehr im Export: nur markieren, nie löschen (der Export kann gefiltert sein).
  const missing = await db.query(
    `UPDATE external_records SET missing_since = $3 WHERE connection_id = $1 AND entity_type = 'quote' AND missing_since IS NULL AND NOT (external_id = ANY($2))`,
    [connectionId, seen, now],
  );
  report.missingFromExport = missing.rowCount ?? 0;
  if (report.incomplete) {
    await raiseAttention(db, tenantId, {
      kind: 'IMPORT_INCOMPLETE', priority: 'normal', dedupeKey: `import-gaps:${connectionId}`,
      explanation: `${report.incomplete} importierte Angebote ohne Nettobetrag oder Gültigkeitsdatum. WERKFLOW lässt diese Felder leer, statt sie zu schätzen.`,
    }, now);
  }
  await finishRun(db, tenantId, connectionId, runId, { ...report }, parsed.rejected, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'import.quotes', entityType: 'connection', entityId: connectionId, details: { ...report } });
  return report;
}
