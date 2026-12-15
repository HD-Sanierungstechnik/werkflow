/**
 * Persistent Business Memory – Service.
 *
 * Alle Funktionen laufen innerhalb einer Mandanten-Transaktion (`withTenant`).
 * Mandantentrennung erzwingt die Datenbank, Agentenrechte prüft dieser Service
 * VOR jeder Abfrage, Nutzerrechte vor jeder Änderung.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import {
  type AgentName,
  type Epistemic,
  type MemoryCandidate,
  type MemoryLayer,
  type MemoryRecord,
  type SubjectType,
  policyFor,
} from '../domain/memory/model.js';
import { reconcile, type ReconcileOutcome } from '../domain/memory/reconcile.js';
import { MemoryAccessDenied, agentMayRead, agentMayWrite } from '../domain/memory/agentAccess.js';
import {
  type FeedbackTag,
  deriveStepResponseInsight,
  detectPreferencePatterns,
  type FollowUpOutcome,
} from '../domain/memory/learning.js';
import { DAY_MS, normalizeEmail } from '../domain/text.js';
import { audit, loadUserRole } from './records.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export type Writer = AgentName | 'owner' | 'system';

function toRecord(r: Row): MemoryRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    layer: r.layer,
    subjectType: r.subject_type,
    subjectId: r.subject_id,
    key: r.key,
    value: r.value,
    summary: r.summary,
    status: r.status,
    epistemic: r.epistemic,
    confirmed: r.confirmed,
    confidence: Number(r.confidence),
    evidenceCount: r.evidence_count,
    sources: r.sources ?? [],
    containsPersonalData: r.contains_personal_data,
    validUntil: r.valid_until ? new Date(r.valid_until) : null,
    retentionUntil: r.retention_until ? new Date(r.retention_until) : null,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    supersedesId: r.supersedes_id,
  };
}

function retentionFrom(key: string, now: Date): Date | null {
  const days = policyFor(key)?.retentionDays;
  return days ? new Date(now.getTime() + days * DAY_MS) : null;
}

// ------------------------------------------------------------------ Schreiben

export interface RememberResult {
  outcome: ReconcileOutcome;
  recordId: string | null;
}

export async function remember(
  db: Db,
  tenantId: string,
  writer: Writer,
  candidate: MemoryCandidate,
  now = new Date(),
): Promise<RememberResult> {
  const policy = policyFor(candidate.key);
  if (writer !== 'owner' && writer !== 'system' && policy) {
    if (!agentMayWrite(writer, candidate.layer, candidate.key, policy.personalData)) {
      throw new MemoryAccessDenied(writer, `Schreiben von ${candidate.key}`);
    }
  }
  const { rows } = await db.query(
    `SELECT * FROM memory_records
      WHERE subject_type = $1 AND subject_id = $2 AND key = $3
        AND status IN ('active', 'proposed', 'conflicted')
      FOR UPDATE`,
    [candidate.subjectType, candidate.subjectId, candidate.key],
  );
  const existing = rows.map(toRecord);
  const outcome = reconcile(candidate, existing);
  const source = JSON.stringify([candidate.source]);
  const personal = policy?.personalData ?? false;
  const epistemic: Epistemic = candidate.epistemic ?? 'fact';
  let recordId: string | null = null;

  const insert = async (status: string, confidence: number, confirmed: boolean, supersedes: string | null, conflictWith: string | null) => {
    const res = await db.query(
      `INSERT INTO memory_records (tenant_id, layer, subject_type, subject_id, key, value, summary, status, epistemic,
         confirmed, confidence, sources, contains_personal_data, valid_until, retention_until, supersedes_id, conflict_with_id,
         created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18) RETURNING id`,
      [tenantId, candidate.layer, candidate.subjectType, candidate.subjectId, candidate.key, JSON.stringify(candidate.value),
        candidate.summary, status, epistemic, confirmed, confidence, source, personal, candidate.validUntil ?? null,
        personal ? retentionFrom(candidate.key, now) : null, supersedes, conflictWith, now],
    );
    return res.rows[0].id as string;
  };

  switch (outcome.kind) {
    case 'reject':
      break;
    case 'create':
      recordId = await insert(outcome.status, outcome.confidence, outcome.confirmed, null, null);
      break;
    case 'reinforce':
      await db.query(
        `UPDATE memory_records
            SET confidence = $2, evidence_count = evidence_count + 1, sources = sources || $3::jsonb,
                updated_at = $4, retention_until = CASE WHEN contains_personal_data THEN $5 ELSE retention_until END
          WHERE id = $1`,
        [outcome.targetId, outcome.confidence, source, now, retentionFrom(candidate.key, now)],
      );
      recordId = outcome.targetId;
      break;
    case 'supersede':
      await db.query(`UPDATE memory_records SET status = 'superseded', updated_at = $2 WHERE id = $1`, [outcome.targetId, now]);
      recordId = await insert(outcome.status, outcome.confidence, outcome.confirmed, outcome.targetId, null);
      break;
    case 'conflict':
      await db.query(`UPDATE memory_records SET status = 'conflicted', updated_at = $2 WHERE id = $1`, [outcome.targetId, now]);
      recordId = await insert('conflicted', SOURCE_CONFLICT_CONFIDENCE, false, null, outcome.targetId);
      await db.query(
        `INSERT INTO attention_items (tenant_id, kind, priority, explanation, dedupe_key)
         VALUES ($1, 'MEMORY_CONFLICT', 'normal', $2, $3) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [tenantId, `Widersprüchliche Information zu "${policy?.description ?? candidate.key}": ${outcome.reason} Bitte klären.`,
          `memory-conflict:${outcome.targetId}`],
      );
      break;
    case 'keep':
      recordId = outcome.targetId;
      break;
  }

  await audit(db, tenantId, {
    actorType: writer === 'owner' ? 'user' : writer === 'system' ? 'system' : 'agent',
    actorId: writer === 'owner' ? candidate.source.ref : writer,
    action: `memory.${outcome.kind}`,
    entityType: 'memory_record',
    entityId: recordId,
    explanation: 'reason' in outcome ? outcome.reason : null,
    details: { key: candidate.key, layer: candidate.layer, subjectType: candidate.subjectType, sourceKind: candidate.source.kind },
  });
  return { outcome, recordId };
}

const SOURCE_CONFLICT_CONFIDENCE = 0.5;

// ------------------------------------------------------------------ Abrufen

export interface RetrievalQuery {
  subjects: Array<{ type: SubjectType; id: string }>;
  keys?: string[];
  layers?: MemoryLayer[];
  /** Volltextsuche (deutsch) über die Zusammenfassungen unstrukturierter Erinnerungen. */
  text?: string;
  includeProposed?: boolean;
  limit?: number;
}

export interface RetrievalResult {
  records: MemoryRecord[];
  conflicts: MemoryRecord[];
  /** Was aufgrund fehlender Agentenrechte nicht geliefert wurde (Anzahl, keine Inhalte). */
  withheld: number;
}

export async function retrieve(db: Db, agent: AgentName, q: RetrievalQuery, now = new Date()): Promise<RetrievalResult> {
  if (q.subjects.length === 0) return { records: [], conflicts: [], withheld: 0 };
  const statuses = q.includeProposed ? ['active', 'proposed', 'conflicted'] : ['active', 'conflicted'];
  const params: unknown[] = [q.subjects.map((s) => s.type), q.subjects.map((s) => s.id), statuses, now];
  let where = `(subject_type, subject_id) IN (SELECT * FROM unnest($1::text[], $2::uuid[]))
               AND status = ANY($3) AND (valid_until IS NULL OR valid_until > $4)`;
  if (q.keys?.length) {
    params.push(q.keys);
    where += ` AND key = ANY($${params.length})`;
  }
  if (q.layers?.length) {
    params.push(q.layers);
    where += ` AND layer = ANY($${params.length})`;
  }
  if (q.text) {
    params.push(q.text);
    where += ` AND search @@ plainto_tsquery('german', $${params.length})`;
  }
  params.push(q.limit ?? 50);
  const { rows } = await db.query(
    `SELECT * FROM memory_records WHERE ${where}
      ORDER BY (confidence * CASE WHEN confirmed THEN 1.2 ELSE 1 END
                * exp(-extract(epoch FROM ($4 - updated_at)) / 86400.0 / 365.0)) DESC
      LIMIT $${params.length}`,
    params,
  );
  const all = rows.map(toRecord);
  const allowed = all.filter((r) => agentMayRead(agent, r.layer, r.key, r.containsPersonalData));
  return {
    records: allowed.filter((r) => r.status !== 'conflicted'),
    conflicts: allowed.filter((r) => r.status === 'conflicted'),
    withheld: all.length - allowed.length,
  };
}

/** Wert eines einwertigen Schlüssels – nur wenn eindeutig und nicht umstritten. */
function single<T = unknown>(result: RetrievalResult, key: string, subjectId: string): T | null {
  if (result.conflicts.some((r) => r.key === key && r.subjectId === subjectId)) return null;
  const r = result.records.find((x) => x.key === key && x.subjectId === subjectId && x.status === 'active');
  return (r?.value as T) ?? null;
}

export interface RevenueTaskContext {
  tone: 'standard' | 'zurueckhaltend' | null;
  addressForm: 'sie' | 'du' | null;
  preferredChannel: string | null;
  noContactBefore: Date | null;
  agreements: string[];
  usedMemoryIds: string[];
  openConflicts: string[];
}

/**
 * Active Retrieval für den Revenue Agent: lädt gezielt nur, was für ein Nachfassen
 * gebraucht wird – Präferenzen des Betriebs, Kontaktpräferenzen des Kunden,
 * Vereinbarungen und Sperrfristen. Nichts sonst.
 */
export async function retrieveForFollowUp(db: Db, tenantId: string, customerId: string, quoteId: string, now = new Date()): Promise<RevenueTaskContext> {
  const res = await retrieve(
    db,
    'revenue',
    {
      subjects: [
        { type: 'tenant', id: tenantId },
        { type: 'customer', id: customerId },
        { type: 'quote', id: quoteId },
      ],
      keys: [
        'followup.tone', 'communication.address_form', 'contact.address_form', 'contact.preferred_channel',
        'followup.no_contact_before', 'customer.agreement',
      ],
    },
    now,
  );
  const noContact = single<string>(res, 'followup.no_contact_before', quoteId) ?? single<string>(res, 'followup.no_contact_before', customerId);
  return {
    tone: single(res, 'followup.tone', tenantId),
    addressForm: single(res, 'contact.address_form', customerId) ?? single(res, 'communication.address_form', tenantId),
    preferredChannel: single(res, 'contact.preferred_channel', customerId),
    noContactBefore: noContact ? new Date(noContact) : null,
    agreements: res.records.filter((r) => r.key === 'customer.agreement').map((r) => r.summary),
    usedMemoryIds: res.records.map((r) => r.id),
    openConflicts: res.conflicts.map((r) => r.summary),
  };
}

export interface CustomerRecall {
  customer: { id: string; name: string | null; email: string | null; doNotContact: boolean };
  history: Array<{ quoteId: string; title: string; quoteNumber: string | null; status: string; sentAt: Date }>;
  lastContactAt: Date | null;
  memories: MemoryRecord[];
}

/** Erkennt einen wiederkehrenden Kunden an seiner Adresse und liefert seinen Kontext. */
export async function recallCustomerByEmail(db: Db, tenantId: string, agent: AgentName, email: string): Promise<CustomerRecall | null> {
  const { rows } = await db.query('SELECT * FROM customers WHERE email_normalized = $1', [normalizeEmail(email)]);
  const c = rows[0];
  if (!c) return null;
  const quotes = await db.query(
    'SELECT id, title, quote_number, status, sent_at FROM quotes WHERE customer_id = $1 ORDER BY sent_at DESC LIMIT 20',
    [c.id],
  );
  const last = await db.query('SELECT max(sent_at) AS at FROM messages WHERE customer_id = $1', [c.id]);
  const mem = await retrieve(db, agent, { subjects: [{ type: 'customer', id: c.id }] });
  return {
    customer: { id: c.id, name: c.name, email: c.email, doNotContact: c.do_not_contact },
    history: quotes.rows.map((q) => ({ quoteId: q.id, title: q.title, quoteNumber: q.quote_number, status: q.status, sentAt: new Date(q.sent_at) })),
    lastContactAt: last.rows[0]?.at ? new Date(last.rows[0].at) : null,
    memories: mem.records,
  };
  void tenantId;
}

// ------------------------------------------------------------------ Inhaber-Kontrolle

export async function listMemory(db: Db, userId: string, filter: { layer?: MemoryLayer; status?: string[] } = {}): Promise<MemoryRecord[]> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.read');
  const params: unknown[] = [filter.status ?? ['active', 'proposed', 'conflicted']];
  let where = 'status = ANY($1)';
  if (filter.layer) {
    params.push(filter.layer);
    where += ` AND layer = $2`;
  }
  const { rows } = await db.query(`SELECT * FROM memory_records WHERE ${where} ORDER BY layer, key, updated_at DESC`, params);
  return rows.map(toRecord);
}

async function loadRecord(db: Db, id: string): Promise<MemoryRecord> {
  const { rows } = await db.query('SELECT * FROM memory_records WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw new Error('Erinnerung nicht gefunden.');
  return toRecord(rows[0]);
}

/** Inhaber korrigiert eine Information: neuer, bestätigter Wert ersetzt den alten überall. */
export async function correctMemory(db: Db, tenantId: string, userId: string, id: string, value: unknown, summary: string, now = new Date()): Promise<string> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.edit');
  const old = await loadRecord(db, id);
  await db.query(`UPDATE memory_records SET status = 'superseded', updated_at = $2 WHERE id = $1`, [id, now]);
  const res = await remember(
    db,
    tenantId,
    'owner',
    {
      layer: old.layer, subjectType: old.subjectType, subjectId: old.subjectId, key: old.key, value, summary,
      source: { kind: 'owner_explicit', ref: `user:${userId}`, at: now.toISOString(), agent: 'owner' },
    },
    now,
  );
  // Verlauf verknüpfen: Die Korrektur ersetzt nachvollziehbar den alten Wert.
  await db.query('UPDATE memory_records SET supersedes_id = $2 WHERE id = $1 AND supersedes_id IS NULL AND id <> $2', [res.recordId, id]);
  return res.recordId as string;
}

/** Inhaber bestätigt einen Vorschlag oder löst einen Widerspruch zugunsten dieses Werts. */
export async function confirmMemory(db: Db, tenantId: string, userId: string, id: string, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.edit');
  const rec = await loadRecord(db, id);
  await db.query(
    `UPDATE memory_records SET status = 'superseded', updated_at = $4
      WHERE subject_type = $1 AND subject_id = $2 AND key = $3 AND id <> $5
        AND status IN ('active', 'proposed', 'conflicted') AND $6 = false`,
    [rec.subjectType, rec.subjectId, rec.key, now, id, policyFor(rec.key)?.multiValued ?? false],
  );
  await db.query(
    `UPDATE memory_records SET status = 'active', confirmed = true, confidence = 1, updated_at = $2,
       sources = sources || $3::jsonb WHERE id = $1`,
    [id, now, JSON.stringify([{ kind: 'owner_explicit', ref: `user:${userId}`, at: now.toISOString(), agent: 'owner' }])],
  );
  await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE dedupe_key = ANY($1)`, [
    [`memory-conflict:${id}`, `memory-proposal:${id}`, ...(rec.supersedesId ? [`memory-conflict:${rec.supersedesId}`] : [])],
    now,
  ]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'memory.confirm', entityType: 'memory_record', entityId: id, details: { key: rec.key } });
}

/**
 * Löschen: Inhalt wird sofort und unwiderruflich entfernt (Wert, Zusammenfassung, Quellen).
 * Es bleibt nur ein leerer Grabstein für das Protokoll, damit nachvollziehbar ist,
 * DASS gelöscht wurde – nicht WAS.
 */
export async function deleteMemory(db: Db, tenantId: string, userId: string, id: string, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.delete');
  const rec = await loadRecord(db, id);
  // Auch alle früheren, ersetzten Fassungen dieser Information werden geleert.
  await db.query(
    `WITH RECURSIVE chain AS (
       SELECT id, supersedes_id FROM memory_records WHERE id = $1
       UNION
       SELECT m.id, m.supersedes_id FROM memory_records m JOIN chain c ON m.id = c.supersedes_id WHERE m.status = 'superseded'
     )
     UPDATE memory_records SET status = 'deleted', value = NULL, summary = '[gelöscht]', sources = '[]', updated_at = $2
      WHERE id IN (SELECT id FROM chain)`,
    [id, now],
  );
  await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE dedupe_key = ANY($1)`, [
    [`memory-conflict:${id}`, `memory-proposal:${id}`],
    now,
  ]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'memory.delete', entityType: 'memory_record', entityId: id, details: { key: rec.key, layer: rec.layer } });
}

/** Datenexport (DSGVO Art. 15/20): alle gespeicherten Erinnerungen inkl. Herkunft. */
export async function exportMemory(db: Db, tenantId: string, userId: string, customerId?: string): Promise<object> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.export');
  const { rows } = await db.query(
    `SELECT * FROM memory_records WHERE status <> 'deleted' AND ($1::uuid IS NULL OR (subject_type = 'customer' AND subject_id = $1))
      ORDER BY layer, key`,
    [customerId ?? null],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'memory.export', entityType: customerId ? 'customer' : 'tenant', entityId: customerId ?? tenantId });
  return {
    exportedAt: new Date().toISOString(),
    records: rows.map(toRecord).map((r) => ({
      layer: r.layer, key: r.key, value: r.value, summary: r.summary, status: r.status, confirmed: r.confirmed,
      confidence: r.confidence, sources: r.sources, createdAt: r.createdAt, updatedAt: r.updatedAt, retentionUntil: r.retentionUntil,
    })),
  };
}

/** Recht auf Löschung: alle Erinnerungen zu einem Kunden endgültig entfernen. */
export async function eraseCustomerMemory(db: Db, tenantId: string, userId: string, customerId: string): Promise<number> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'memory.delete');
  const { rowCount } = await db.query(`DELETE FROM memory_records WHERE subject_type = 'customer' AND subject_id = $1`, [customerId]);
  await db.query(`DELETE FROM memory_feedback_events WHERE subject_id = $1`, [customerId]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'memory.erase_customer', entityType: 'customer', entityId: customerId, details: { deleted: rowCount ?? 0 } });
  return rowCount ?? 0;
}

// ------------------------------------------------------------------ Lernen

export async function recordFeedback(db: Db, tenantId: string, userId: string | null, tags: FeedbackTag[], subjectId: string, now = new Date()): Promise<void> {
  for (const tag of tags) {
    await db.query('INSERT INTO memory_feedback_events (tenant_id, tag, subject_id, user_id, at) VALUES ($1,$2,$3,$4,$5)', [
      tenantId, tag, subjectId, userId, now,
    ]);
  }
}

/** Leitet aus wiederholten Korrekturen Präferenz-VORSCHLÄGE ab. Wirksam erst nach Bestätigung. */
export async function learnPreferences(db: Db, tenantId: string, now = new Date()): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT f.tag, f.subject_id, f.at FROM memory_feedback_events f
      WHERE f.at > coalesce((SELECT max(m.updated_at) FROM memory_records m
                              WHERE m.subject_type = 'tenant' AND m.status = 'deleted'
                                AND m.key = CASE f.tag WHEN 'too_pushy' THEN 'followup.tone'
                                                       WHEN 'too_long' THEN 'communication.style'
                                                       ELSE 'communication.address_form' END), '-infinity')`,
  );
  const proposals = detectPreferencePatterns(
    rows.map((r) => ({ tag: r.tag, subjectId: r.subject_id, at: new Date(r.at) })),
    now,
  );
  const created: string[] = [];
  for (const p of proposals) {
    const res = await remember(
      db,
      tenantId,
      'system',
      {
        layer: 'preference', subjectType: 'tenant', subjectId: tenantId, key: p.key, value: p.value,
        summary: `${p.summary} (abgeleitet aus ${p.evidence} Korrekturen an ${p.distinctSubjects} Vorgängen)`,
        source: { kind: 'observed', ref: `feedback:${p.tag}`, at: now.toISOString(), agent: 'system' },
        epistemic: 'hypothesis',
      },
      now,
    );
    if (res.recordId && (res.outcome.kind === 'create' || res.outcome.kind === 'supersede')) {
      created.push(res.recordId);
      await db.query(
        `INSERT INTO attention_items (tenant_id, kind, priority, explanation, dedupe_key)
         VALUES ($1, 'MEMORY_PROPOSAL', 'normal', $2, $3) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [tenantId, `WERKFLOW schlägt eine neue Regel vor: ${p.summary}. Bestätigen oder verwerfen.`, `memory-proposal:${res.recordId}`],
      );
    }
  }
  return created;
}

/** Ergebnisse auswerten: Antwortquoten je Nachfass-Schritt aus echten Versanddaten. */
export async function updateFollowUpInsights(db: Db, tenantId: string, now = new Date()): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT f.step,
            EXISTS (SELECT 1 FROM messages m
                     WHERE m.customer_id = q.customer_id AND m.direction = 'inbound'
                       AND m.sent_at > f.sent_at
                       AND coalesce(m.analysis->>'nature', 'human') = 'human') AS replied
       FROM follow_ups f JOIN quotes q ON q.id = f.quote_id
      WHERE f.status = 'sent' AND f.sent_at < $1`,
    [new Date(now.getTime() - 7 * DAY_MS)], // Antwortfenster von 7 Tagen abwarten
  );
  const insight = deriveStepResponseInsight(rows.map((r) => ({ step: r.step, replied: r.replied }) as FollowUpOutcome));
  if (!insight) return null;
  const res = await remember(
    db,
    tenantId,
    'system',
    {
      layer: 'learning', subjectType: 'tenant', subjectId: tenantId, key: insight.key, value: insight.data,
      summary: insight.summary, epistemic: insight.epistemic,
      source: { kind: 'system_record', ref: 'follow_ups', at: now.toISOString(), agent: 'system' },
    },
    now,
  );
  return res.recordId;
}

// ------------------------------------------------------------------ Konsolidierung

export interface ConsolidationReport {
  expired: number;
  purgedPersonalData: number;
  mergedDuplicates: number;
  preferenceProposals: number;
}

/** Regelmäßiger Pflegeprozess (z. B. nächtlich pro Mandant). */
export async function consolidate(db: Db, tenantId: string, now = new Date()): Promise<ConsolidationReport> {
  const expired = await db.query(
    `UPDATE memory_records SET status = 'expired', updated_at = $1
      WHERE status IN ('active', 'proposed') AND valid_until IS NOT NULL AND valid_until <= $1`,
    [now],
  );
  // Datenminimierung: Personenbezogene Erinnerungen nach Ablauf der Aufbewahrung endgültig löschen.
  const purged = await db.query(
    `DELETE FROM memory_records WHERE contains_personal_data AND retention_until IS NOT NULL AND retention_until <= $1`,
    [now],
  );
  // Duplikate zusammenführen: gleiche Information mehrfach aktiv → älteste behalten, Belege übernehmen.
  const dups = await db.query(
    `WITH ranked AS (
       SELECT id, first_value(id) OVER w AS keep_id, row_number() OVER w AS rn
         FROM memory_records
        WHERE status = 'active'
       WINDOW w AS (PARTITION BY subject_type, subject_id, key, value ORDER BY confirmed DESC, created_at)
     ), merged AS (
       UPDATE memory_records k SET
         evidence_count = k.evidence_count + agg.extra,
         sources = k.sources || agg.srcs,
         confirmed = k.confirmed OR agg.any_confirmed,
         updated_at = $1
       FROM (SELECT r.keep_id, sum(m.evidence_count)::int AS extra, jsonb_agg(s) AS srcs, bool_or(m.confirmed) AS any_confirmed
               FROM ranked r JOIN memory_records m ON m.id = r.id, jsonb_array_elements(m.sources) s
              WHERE r.rn > 1 GROUP BY r.keep_id) agg
       WHERE k.id = agg.keep_id
       RETURNING k.id
     )
     UPDATE memory_records SET status = 'superseded', updated_at = $1
      WHERE id IN (SELECT id FROM ranked WHERE rn > 1)`,
    [now],
  );
  const proposals = await learnPreferences(db, tenantId, now);
  const report = {
    expired: expired.rowCount ?? 0,
    purgedPersonalData: purged.rowCount ?? 0,
    mergedDuplicates: dups.rowCount ?? 0,
    preferenceProposals: proposals.length,
  };
  await audit(db, tenantId, { actorType: 'system', action: 'memory.consolidate', entityType: 'tenant', entityId: tenantId, details: { ...report } });
  return report;
}
