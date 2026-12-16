/**
 * WERKFLOW FRONT DESK – Anfrageaufnahme über alle angebundenen Kanäle.
 *
 * Ablauf je Anfrage:
 *  1. Eingangsspeicher (intake_inbox): roh sichern, idempotent je Kanal-ID. Nichts geht verloren.
 *  2. Verarbeiten (in einem SAVEPOINT): Kunde erkennen, Anliegen verstehen, Kundenakte und Gedächtnis
 *     einbinden, Dubletten erkennen, Vorgang anlegen oder ergänzen, qualifizieren, zuweisen,
 *     benachrichtigen, Antwort je Autonomiestufe vorbereiten, alles protokollieren.
 *  3. Scheitert die Verarbeitung, bleibt der Eingang „failed“ und erscheint im Exception Center;
 *     `retryFailedIntake` verarbeitet ihn erneut.
 *
 * Kanäle: E-Mail (über die Postfach-Synchronisation), Website-Formular und WhatsApp (über den
 * HTTP-Server), Telefonnotiz (Mitarbeiter erfasst einen Anruf). Echte Telefonie: siehe integrations/telephony.ts.
 */
import type pg from 'pg';
import { withTenant, type Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { intakePermission, mayDispatchIntakeReplies } from '../domain/autonomy.js';
import {
  contentFingerprint, understandInquiry, CATEGORY_LABELS, PRIORITY_LABELS, PRIORITY_ORDER, priorityAtLeast,
  type FieldName, type Fields, type FieldValue, type InquiryText, type IntakeCategory, type Priority,
} from '../domain/intake/understand.js';
import {
  composeAcknowledgement, composeClarification, composeSafetyNotice, findCommitments, missingInformation, NEED_LABELS, type ComposedReply,
} from '../domain/intake/questions.js';
import { findMergeTarget, formatReference, INTAKE_TYPE_LABELS, intakeReplyMessageId, intakeTypeOf, mergeFields, type OpenCaseRef } from '../domain/intake/case.js';
import { toE164 } from '../domain/phone.js';
import { DAY_MS, normalizeEmail } from '../domain/text.js';
import type { MailProvider } from '../integrations/mail.js';
import type { WhatsAppCredentials, WhatsAppSender } from '../integrations/whatsapp.js';
import { withinServiceWindow } from '../integrations/whatsapp.js';
import { getAutonomy } from './autonomy.js';
import { retrieve } from './memory.js';
import { loadBusinessProfile, requalify } from './opportunity.js';
import { audit, loadSettings, loadUserRole, raiseAttention, resolveAttentionByKey } from './records.js';
import { SCORE_VERSION } from '../domain/opportunity/qualify.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export type IntakeChannel = 'email' | 'web_form' | 'whatsapp' | 'phone_note';

export interface IntakeAttachment { filename: string; mimeType: string; content?: Uint8Array | null }

export interface InquiryInput {
  channel: IntakeChannel;
  /** Kanal-ID (Message-ID, Formular-Einsendungs-ID, WhatsApp-Nachrichten-ID): Grundlage der Idempotenz. */
  externalId: string;
  connectionId?: string | null;
  receivedAt: Date;
  subject?: string | null;
  text: string;
  sender?: { name?: string | null; email?: string | null; phone?: string | null };
  form?: InquiryText['form'];
  attachments?: IntakeAttachment[];
  /** Bereits gespeicherte Nachricht (E-Mail-Weg). */
  messageId?: string | null;
  /** Bereits bekannter Kunde (E-Mail-Weg). */
  customerId?: string | null;
  /** Antwort auf eine Nachricht eines Vorgangs (über Message-ID erkannt). */
  replyToCaseId?: string | null;
  /** Mitarbeiter, der eine Telefonnotiz erfasst. */
  recordedBy?: string | null;
  /** Nachweise zum Eingang, z. B. Einwilligung im Formular (Text, Zeitpunkt). Wird mit dem Eingang gespeichert. */
  meta?: Record<string, unknown>;
}

/** Benachrichtigung außerhalb von WERKFLOW (Mail, SMS, Push). Ohne Notifier: nur in WERKFLOW sichtbar. */
export interface Notifier {
  readonly channel: string;
  notify(to: { userId: string; email: string }, text: string): Promise<void>;
}

export interface FrontDeskDeps { notifier?: Notifier | null }

export interface IntakeResult {
  inboxId: string;
  status: 'processed' | 'failed' | 'duplicate_delivery';
  caseId: string | null;
  reference: string | null;
  decision: 'new' | 'append' | 'duplicate' | null;
  error?: string;
}

export const FILE_RETENTION_DAYS = 365;
export const MAX_CLARIFICATIONS = 2;

// ------------------------------------------------------------------ Eingangsspeicher

function serialize(input: InquiryInput) {
  return {
    ...input,
    receivedAt: input.receivedAt.toISOString(),
    attachments: (input.attachments ?? []).map((a) => ({
      filename: a.filename, mimeType: a.mimeType, content: a.content ? Buffer.from(a.content).toString('base64') : null,
    })),
  };
}

function deserialize(p: Row): InquiryInput {
  return {
    ...p,
    receivedAt: new Date(p.receivedAt),
    attachments: (p.attachments ?? []).map((a: Row) => ({ filename: a.filename, mimeType: a.mimeType, content: a.content ? new Uint8Array(Buffer.from(a.content, 'base64')) : null })),
  } as InquiryInput;
}

/** Schritt 1: roh sichern. Gibt die Eingangs-ID zurück und ob es diese Einsendung schon gab. */
export async function stageInquiry(db: Db, tenantId: string, input: InquiryInput): Promise<{ inboxId: string; existing: Row | null }> {
  if (!input.externalId?.trim()) throw new Error('Anfrage ohne Kanal-ID kann nicht idempotent aufgenommen werden.');
  const ins = await db.query(
    `INSERT INTO intake_inbox (tenant_id, connection_id, channel, external_id, payload, received_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, channel, external_id) DO NOTHING RETURNING id`,
    [tenantId, input.connectionId ?? null, input.channel, input.externalId.trim(), JSON.stringify(serialize(input)), input.receivedAt],
  );
  if (ins.rows[0]) return { inboxId: ins.rows[0].id, existing: null };
  const { rows } = await db.query('SELECT * FROM intake_inbox WHERE channel = $1 AND external_id = $2', [input.channel, input.externalId.trim()]);
  return { inboxId: rows[0].id, existing: rows[0] };
}

/**
 * Schritt 2 mit Fehlerschutz: Verarbeitung in einem SAVEPOINT. Scheitert sie, wird nur sie zurückgerollt;
 * der Eingang bleibt als „failed“ gespeichert und der Fehler wird sichtbar.
 */
export async function processStaged(db: Db, tenantId: string, inboxId: string, deps: FrontDeskDeps = {}, now = new Date()): Promise<IntakeResult> {
  await db.query('SAVEPOINT intake_processing');
  try {
    const res = await processInbox(db, tenantId, inboxId, deps, now);
    await db.query('RELEASE SAVEPOINT intake_processing');
    return res;
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT intake_processing');
    const message = (err as Error).message.slice(0, 500);
    const { rows } = await db.query(
      `UPDATE intake_inbox SET status = 'failed', attempts = attempts + 1, error = $2 WHERE id = $1 RETURNING channel, attempts`,
      [inboxId, message],
    );
    await raiseAttention(db, tenantId, {
      kind: 'INTAKE_PROCESSING_FAILED', priority: 'urgent', dedupeKey: `intake-failed:${inboxId}`,
      explanation: `Eine eingegangene Anfrage (${CHANNEL_LABELS[rows[0]?.channel as IntakeChannel] ?? 'Kanal'}) konnte nicht verarbeitet werden: ${message}. Sie ist gesichert und wird nicht verworfen.`,
    }, now);
    await audit(db, tenantId, { actorType: 'system', action: 'intake.processing_failed', entityType: 'intake_inbox', entityId: inboxId, explanation: message, details: { attempts: rows[0]?.attempts } });
    return { inboxId, status: 'failed', caseId: null, reference: null, decision: null, error: message };
  }
}

/** Komplett in einer Transaktion (E-Mail-Weg, Telefonnotiz, Tests). */
export async function receiveInquiry(db: Db, tenantId: string, input: InquiryInput, deps: FrontDeskDeps = {}, now = new Date()): Promise<IntakeResult> {
  const { inboxId, existing } = await stageInquiry(db, tenantId, input);
  if (existing && existing.status === 'processed') {
    return { inboxId, status: 'duplicate_delivery', caseId: existing.case_id, reference: await referenceOf(db, existing.case_id), decision: 'duplicate' };
  }
  return processStaged(db, tenantId, inboxId, deps, now);
}

/** Öffentliche Kanäle: Erst sichern und festschreiben, dann verarbeiten – ein Verarbeitungsfehler kann den Eingang nicht mitreißen. */
export async function receiveInquiryDurable(pool: pg.Pool, tenantId: string, input: InquiryInput, deps: FrontDeskDeps = {}, now = new Date()): Promise<IntakeResult> {
  const staged = await withTenant(pool, tenantId, (db) => stageInquiry(db, tenantId, input));
  if (staged.existing && staged.existing.status === 'processed') {
    const ref = await withTenant(pool, tenantId, (db) => referenceOf(db, staged.existing!.case_id));
    return { inboxId: staged.inboxId, status: 'duplicate_delivery', caseId: staged.existing.case_id, reference: ref, decision: 'duplicate' };
  }
  return withTenant(pool, tenantId, (db) => processStaged(db, tenantId, staged.inboxId, deps, now));
}

export async function retryFailedIntake(db: Db, tenantId: string, userId: string | null, deps: FrontDeskDeps = {}, now = new Date()): Promise<IntakeResult[]> {
  if (userId) assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const { rows } = await db.query(`SELECT id FROM intake_inbox WHERE status IN ('failed', 'received') ORDER BY received_at`);
  const out: IntakeResult[] = [];
  for (const r of rows) out.push(await processStaged(db, tenantId, r.id, deps, now));
  return out;
}

async function referenceOf(db: Db, caseId: string | null): Promise<string | null> {
  if (!caseId) return null;
  const { rows } = await db.query('SELECT reference FROM intake_cases WHERE id = $1', [caseId]);
  return rows[0]?.reference ?? null;
}

const CHANNEL_LABELS: Record<IntakeChannel, string> = { email: 'E-Mail', web_form: 'Website-Formular', whatsapp: 'WhatsApp', phone_note: 'Telefonnotiz' };

// ------------------------------------------------------------------ Verarbeitung

async function processInbox(db: Db, tenantId: string, inboxId: string, deps: FrontDeskDeps, now: Date): Promise<IntakeResult> {
  const { rows } = await db.query('SELECT * FROM intake_inbox WHERE id = $1 FOR UPDATE', [inboxId]);
  const inbox = rows[0];
  if (!inbox) throw new Error('Eingang nicht gefunden.');
  if (inbox.status === 'processed') return { inboxId, status: 'duplicate_delivery', caseId: inbox.case_id, reference: await referenceOf(db, inbox.case_id), decision: 'duplicate' };
  const input = deserialize(inbox.payload);
  validateInput(input);

  // Kunde erkennen (nur eindeutig) bzw. aus den gelieferten Kontaktdaten anlegen.
  const senderEmail = input.sender?.email ?? input.form?.email ?? null;
  const senderPhone = toE164(input.sender?.phone ?? input.form?.phone ?? null);
  const customer = await resolveCustomer(db, tenantId, input, senderEmail, senderPhone);

  // Nachricht speichern (E-Mail ist bereits gespeichert).
  const messageId = input.messageId ?? await storeMessage(db, tenantId, input, customer?.id ?? null, senderEmail, senderPhone);

  // Verstehen.
  const u = understandInquiry({
    channel: input.channel, ref: `message:${messageId}`, subject: input.subject, text: input.text,
    sender: { name: input.sender?.name, email: senderEmail, phone: senderPhone }, form: input.form,
    attachments: (input.attachments ?? []).map((a) => ({ filename: a.filename, mimeType: a.mimeType })), receivedAt: input.receivedAt,
  });
  if (input.channel === 'phone_note' && u.fields.problem) u.fields.problem.source = { kind: 'staff_note', ref: input.recordedBy ? `user:${input.recordedBy}` : null, channel: 'phone_note' };

  // Kundenakte und Gedächtnis einbinden (mit Quelle), ohne Erkanntes zu überschreiben.
  const context = await customerContext(db, tenantId, customer?.id ?? null, now);
  for (const [k, v] of Object.entries(context.recordFields) as Array<[FieldName, FieldValue]>) if (!u.fields[k]) u.fields[k] = v;

  const existingCustomer = u.existingCustomerSignals.length > 0 || context.priorQuotes > 0 || context.priorCases > 0;
  const fingerprint = contentFingerprint(`${input.subject ?? ''} ${u.problem}`);

  // Dubletten / Zusammenführung.
  const open = await openCases(db);
  let decision: ReturnType<typeof findMergeTarget>;
  if (input.replyToCaseId && open.some((c) => c.id === input.replyToCaseId)) {
    decision = { kind: 'append', caseId: input.replyToCaseId, reason: 'Antwort auf eine Nachricht dieses Vorgangs.' };
  } else {
    decision = findMergeTarget({ customerId: customer?.id ?? null, category: u.category, fingerprint, at: input.receivedAt }, open);
  }

  let caseId: string;
  let created = false;
  if (decision.kind === 'new') {
    caseId = await createCase(db, tenantId, input, u, customer?.id ?? null, existingCustomer, context, fingerprint, decision.relatedCaseIds, now);
    created = true;
  } else {
    caseId = decision.caseId;
    await appendToCase(db, tenantId, caseId, input, u, decision.kind, now);
  }
  await db.query('INSERT INTO intake_case_messages (tenant_id, case_id, message_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [tenantId, caseId, messageId]);
  if (decision.kind !== 'duplicate') await storeFiles(db, tenantId, caseId, messageId, input.attachments ?? [], now);

  if (decision.kind !== 'duplicate') {
    await requalify(db, caseId, now);
    if (created) await assignAndNotify(db, tenantId, caseId, deps, now);
    else await escalateIfNeeded(db, tenantId, caseId, deps, now);
    await prepareReplies(db, tenantId, caseId, now);
  }

  // Rohdaten minimieren: Dateiinhalte liegen jetzt (mit Frist) am Vorgang.
  const minimal = { ...inbox.payload, attachments: (inbox.payload.attachments ?? []).map((a: Row) => ({ filename: a.filename, mimeType: a.mimeType, content: null })) };
  await db.query(`UPDATE intake_inbox SET status = 'processed', case_id = $2, processed_at = $3, attempts = attempts + 1, error = NULL, payload = $4 WHERE id = $1`,
    [inboxId, caseId, now, JSON.stringify(minimal)]);
  await resolveAttentionByKey(db, [`intake-failed:${inboxId}`], now);
  return { inboxId, status: 'processed', caseId, reference: await referenceOf(db, caseId), decision: decision.kind };
}

/** Fehlerhafte Daten werden abgewiesen statt halb übernommen. */
function validateInput(i: InquiryInput) {
  if (!['email', 'web_form', 'whatsapp', 'phone_note'].includes(i.channel)) throw new Error(`Unbekannter Kanal: ${i.channel}`);
  if (!(i.receivedAt instanceof Date) || Number.isNaN(i.receivedAt.getTime())) throw new Error('Eingangszeitpunkt fehlt oder ist ungültig.');
  if (typeof i.text !== 'string') throw new Error('Anfragetext fehlt.');
  if (!i.text.trim() && !(i.attachments ?? []).length && !i.subject?.trim()) throw new Error('Leere Anfrage ohne Text und Anhang.');
}

async function resolveCustomer(db: Db, tenantId: string, input: InquiryInput, email: string | null, phone: string | null): Promise<{ id: string } | null> {
  if (input.customerId) return { id: input.customerId };
  const validEmail = email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email)) ? normalizeEmail(email) : null;
  if (validEmail) {
    const known = await db.query(`SELECT customer_id FROM customer_identities WHERE kind = 'email' AND value = $1`, [validEmail]);
    if (known.rows[0]) return { id: known.rows[0].customer_id };
    const c = await db.query('SELECT id FROM customers WHERE email_normalized = $1', [validEmail]);
    if (c.rows[0]) return { id: c.rows[0].id };
  }
  if (phone) {
    const c = await db.query('SELECT id FROM customers WHERE phone_e164 = $1', [phone]);
    // Nur eindeutige Treffer. Teilen sich mehrere Kunden eine Nummer, wird nichts zugeordnet.
    if (c.rows.length === 1) return { id: c.rows[0].id };
    if (c.rows.length > 1) return null;
  }
  if (!validEmail && !phone) return null;
  // Neuer Kunde: nur mit dem, was er selbst angegeben hat. Name nur aus Formular bzw. Absender.
  const name = input.form?.name?.trim() || (input.sender?.name && /\s/.test(input.sender.name.trim()) ? input.sender.name.trim() : null);
  const { rows } = await db.query(
    `INSERT INTO customers (tenant_id, email, name, phone, phone_e164) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, email_normalized) DO UPDATE SET phone_e164 = coalesce(customers.phone_e164, EXCLUDED.phone_e164)
     RETURNING id`,
    [tenantId, validEmail, name, phone, phone],
  );
  return { id: rows[0].id };
}

async function storeMessage(db: Db, tenantId: string, input: InquiryInput, customerId: string | null, email: string | null, phone: string | null): Promise<string> {
  const externalId = `${input.channel}:${input.externalId}`.toLowerCase();
  const { rows } = await db.query(
    `INSERT INTO messages (tenant_id, customer_id, direction, channel, external_id, from_address, subject, body_text, sent_at, attachments, headers, source_connection_id)
     VALUES ($1, $2, 'inbound', $3, $4, $5, $6, $7, $8, $9, '{}', $10)
     ON CONFLICT (tenant_id, external_id) DO UPDATE SET customer_id = coalesce(messages.customer_id, EXCLUDED.customer_id) RETURNING id`,
    [tenantId, customerId, input.channel, externalId, (email ? normalizeEmail(email) : phone) ?? 'unbekannt',
      input.subject ?? CHANNEL_LABELS[input.channel], input.text, input.receivedAt,
      JSON.stringify((input.attachments ?? []).map((a) => ({ filename: a.filename, mimeType: a.mimeType }))), input.connectionId ?? null],
  );
  return rows[0].id;
}

interface CustomerContext {
  recordFields: Fields;
  priorQuotes: number;
  priorCases: number;
  addressForm: 'sie' | 'du' | null;
  doNotContact: boolean;
  json: Record<string, unknown>;
}

/** Vorhandene Betriebsinformationen zum Kunden, jeweils mit Herkunft. */
async function customerContext(db: Db, tenantId: string, customerId: string | null, now: Date): Promise<CustomerContext> {
  const empty: CustomerContext = { recordFields: {}, priorQuotes: 0, priorCases: 0, addressForm: null, doNotContact: false, json: {} };
  if (!customerId) return empty;
  const c = (await db.query('SELECT * FROM customers WHERE id = $1', [customerId])).rows[0];
  if (!c) return empty;
  const src = { kind: 'customer_record' as const, ref: `customer:${customerId}` };
  const recordFields: Fields = {};
  if (c.name) recordFields.name = { value: c.name, source: src, confidence: 0.9 };
  if (c.email) recordFields.email = { value: c.email, source: src, confidence: 0.9 };
  if (c.phone_e164 || c.phone) recordFields.phone = { value: c.phone_e164 ?? c.phone, source: src, confidence: 0.9 };
  if (c.street) recordFields.street = { value: c.street, source: src, confidence: 0.9 };
  if (c.postal_code) recordFields.postal_code = { value: c.postal_code, source: src, confidence: 0.9 };
  const quotes = await db.query(`SELECT id, quote_number, title, status, sent_at FROM quotes WHERE customer_id = $1 ORDER BY sent_at DESC LIMIT 10`, [customerId]);
  const cases = await db.query(`SELECT id, reference, category, status, first_received_at FROM intake_cases WHERE customer_id = $1 ORDER BY first_received_at DESC LIMIT 10`, [customerId]);
  const mem = await retrieve(db, 'customer', { subjects: [{ type: 'customer', id: customerId }] }, now);
  const form = mem.records.find((r) => r.key === 'contact.address_form' && r.status === 'active')?.value;
  return {
    recordFields, priorQuotes: quotes.rows.length, priorCases: cases.rows.length,
    addressForm: form === 'du' || form === 'sie' ? form : null, doNotContact: c.do_not_contact,
    json: {
      quotes: quotes.rows.map((q) => ({ id: q.id, number: q.quote_number, title: q.title, status: q.status, sentAt: q.sent_at, source: 'Angebote' })),
      previousCases: cases.rows.map((x) => ({ id: x.id, reference: x.reference, category: x.category, status: x.status, at: x.first_received_at, source: 'Front Desk' })),
      memory: mem.records.map((r) => ({ id: r.id, key: r.key, summary: r.summary, confirmed: r.confirmed, source: 'Gedächtnis' })),
      memoryConflicts: mem.conflicts.map((r) => r.summary),
      doNotContact: c.do_not_contact,
    },
  };
}

async function openCases(db: Db): Promise<OpenCaseRef[]> {
  const { rows } = await db.query(
    `SELECT id, reference, customer_id, category, content_fingerprint, last_activity_at, first_received_at
       FROM intake_cases WHERE status NOT IN ('converted', 'closed', 'spam')`,
  );
  return rows.map((r) => ({ id: r.id, reference: r.reference, customerId: r.customer_id, category: r.category, fingerprint: r.content_fingerprint,
    lastActivityAt: new Date(r.last_activity_at), firstReceivedAt: new Date(r.first_received_at) }));
}

async function nextReference(db: Db, tenantId: string, at: Date): Promise<string> {
  const year = at.getUTCFullYear();
  const { rows } = await db.query(
    `INSERT INTO intake_counters (tenant_id, year, last) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id) DO UPDATE SET last = CASE WHEN intake_counters.year = $2 THEN intake_counters.last + 1 ELSE 1 END, year = $2
     RETURNING last`,
    [tenantId, year],
  );
  return formatReference(year, rows[0].last);
}

/**
 * Mögliche Doppelanfrage (unsicher, wird NICHT zusammengeführt): gleiche Adresse und gleiche Leistung
 * innerhalb von 14 Tagen, aber anderer bzw. unbekannter Kunde (z. B. Mieter und Vermieter, zwei Kanäle).
 */
async function possibleDuplicate(db: Db, customerId: string | null, category: IntakeCategory, fields: Fields, at: Date): Promise<string | null> {
  const street = fields.street?.value?.toLowerCase().replace(/str\.?\b/, 'straße').replace(/\s+/g, ' ');
  const pc = fields.postal_code?.value;
  if (!street || !pc) return null;
  const { rows } = await db.query(
    `SELECT id, fields FROM intake_cases WHERE category = $1 AND status NOT IN ('spam')
        AND first_received_at > $2 AND (customer_id IS DISTINCT FROM $3) AND fields->'postal_code'->>'value' = $4`,
    [category, new Date(at.getTime() - 14 * DAY_MS), customerId, pc],
  );
  const hit = rows.find((r) => (r.fields?.street?.value ?? '').toLowerCase().replace(/str\.?\b/, 'straße').replace(/\s+/g, ' ') === street);
  return hit?.id ?? null;
}

async function createCase(
  db: Db, tenantId: string, input: InquiryInput, u: ReturnType<typeof understandInquiry>, customerId: string | null,
  existingCustomer: boolean, context: CustomerContext, fingerprint: string, related: string[], now: Date,
): Promise<string> {
  const reference = await nextReference(db, tenantId, input.receivedAt);
  const missing = missingInformation({ category: u.category, priority: u.priority, fields: u.fields, photos: u.photos, problem: u.problem, channel: input.channel });
  const intakeType = intakeTypeOf(u.priority, existingCustomer);
  const place = u.fields.city?.value ?? u.fields.postal_code?.value ?? null;
  const title = `${u.category === 'other' ? (input.subject?.trim() || 'Anfrage') : CATEGORY_LABELS[u.category]}${place ? ` – ${place}` : ''}`.slice(0, 140);
  const dup = await possibleDuplicate(db, customerId, u.category, u.fields, input.receivedAt);
  const ctx = {
    ...context.json, photos: u.photos, documents: u.documents, nonBinding: u.nonBinding, categoryEvidence: u.categoryEvidence,
    existingCustomerSignals: u.existingCustomerSignals, addressForm: context.addressForm,
  };
  const status = missing.some((m) => m !== 'contact') ? 'new' : 'ready';
  const { rows } = await db.query(
    `INSERT INTO intake_cases (tenant_id, reference, customer_id, channel, status, intake_type, priority, priority_reasons, existing_customer,
        category, title, fields, missing, context, content_fingerprint, first_received_at, last_activity_at, related_case_ids, possible_duplicate_of)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,$17,$18) RETURNING id`,
    [tenantId, reference, customerId, input.channel, status, intakeType, u.priority, u.priorityReasons, existingCustomer, u.category, title,
      JSON.stringify(u.fields), missing, JSON.stringify(ctx), fingerprint, input.receivedAt, related, dup],
  );
  const caseId = rows[0].id as string;
  if (dup) {
    await raiseAttention(db, tenantId, {
      customerId, kind: 'INTAKE_POSSIBLE_DUPLICATE', priority: 'normal', dedupeKey: `intake-dup:${caseId}`,
      explanation: `${reference} betrifft dieselbe Adresse und Leistung wie eine andere Anfrage. WERKFLOW führt nicht automatisch zusammen. Bitte prüfen.`,
    }, now);
  }
  const sources = Object.entries(u.fields).map(([k, v]) => `${k}: ${v!.source.kind}`).join(', ');
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'customer', action: 'intake.case_created', entityType: 'intake_case', entityId: caseId,
    reasonCodes: [`TYPE_${intakeType.toUpperCase()}`, `PRIORITY_${u.priority.toUpperCase()}`, `CHANNEL_${input.channel.toUpperCase()}`, ...(dup ? ['POSSIBLE_DUPLICATE'] : [])],
    explanation: `${reference} angelegt: ${INTAKE_TYPE_LABELS[intakeType]}, ${CATEGORY_LABELS[u.category]} über ${CHANNEL_LABELS[input.channel]}. `
      + (u.priorityReasons.length ? `Priorität ${PRIORITY_LABELS[u.priority]}: ${u.priorityReasons.join('; ')}. ` : '')
      + (missing.length ? `Fehlt: ${missing.map((m) => NEED_LABELS[m]).join(', ')}.` : 'Angaben vollständig.'),
    details: { fieldSources: sources, related, categoryEvidence: u.categoryEvidence },
  });
  return caseId;
}

async function appendToCase(db: Db, tenantId: string, caseId: string, input: InquiryInput, u: ReturnType<typeof understandInquiry>, kind: 'append' | 'duplicate', now: Date) {
  const { rows } = await db.query('SELECT * FROM intake_cases WHERE id = $1 FOR UPDATE', [caseId]);
  const c = rows[0];
  if (kind === 'duplicate') {
    await db.query('UPDATE intake_cases SET last_activity_at = greatest(last_activity_at, $2) WHERE id = $1', [caseId, input.receivedAt]);
    await audit(db, tenantId, { actorType: 'agent', actorId: 'customer', action: 'intake.duplicate_linked', entityType: 'intake_case', entityId: caseId,
      reasonCodes: ['DUPLICATE'], explanation: `Gleiche Anfrage erneut eingegangen (${CHANNEL_LABELS[input.channel]}); an ${c.reference} angehängt, kein neuer Vorgang.` });
    return;
  }
  const { fields, changed } = mergeFields(c.fields ?? {}, u.fields);
  // Kategorie präzisieren, wenn der Vorgang noch „Sonstiges“ war.
  const category: IntakeCategory = c.category === 'other' && u.category !== 'other' ? u.category : c.category;
  const priority: Priority = PRIORITY_ORDER.indexOf(u.priority) > PRIORITY_ORDER.indexOf(c.priority) && u.priority !== 'non_binding' ? u.priority : c.priority;
  const ctx = c.context ?? {};
  const photos = (ctx.photos ?? 0) + u.photos;
  const documents = (ctx.documents ?? 0) + u.documents;
  const problem = fields.problem?.value ?? u.problem;
  const missing = missingInformation({ category, priority, fields, photos, problem: `${problem}\n${u.problem}`, channel: c.channel });
  const reasons = priority !== c.priority ? [...c.priority_reasons, ...u.priorityReasons] : c.priority_reasons;
  const status = c.status === 'new' || c.status === 'waiting_for_customer'
    ? (missing.some((m) => m !== 'contact') ? (c.status === 'waiting_for_customer' ? 'waiting_for_customer' : 'new') : 'ready')
    : c.status;
  await db.query(
    `UPDATE intake_cases SET fields = $2, category = $3, priority = $4, priority_reasons = $5, missing = $6, status = $7, last_activity_at = greatest(last_activity_at, $8),
            intake_type = $9, context = $10 WHERE id = $1`,
    [caseId, JSON.stringify(fields), category, priority, reasons, missing, status, input.receivedAt,
      intakeTypeOf(priority, c.existing_customer), JSON.stringify({ ...ctx, photos, documents }), ],
  );
  // Offene Rückfrage, die nach neuen Angaben nicht mehr stimmt, wird zurückgezogen.
  await db.query(`UPDATE intake_replies SET status = 'cancelled', cancel_reason = 'Kunde hat neue Angaben geschickt' WHERE case_id = $1 AND kind = 'clarification' AND status IN ('draft', 'approved')`, [caseId]);
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'customer', action: 'intake.case_updated', entityType: 'intake_case', entityId: caseId, reasonCodes: ['APPENDED'],
    explanation: `Neue Nachricht zu ${c.reference} (${CHANNEL_LABELS[input.channel]}). `
      + (changed.length ? `Ergänzt: ${changed.join(', ')}. ` : 'Keine neuen Angaben erkannt. ')
      + (missing.length ? `Noch offen: ${missing.map((m) => NEED_LABELS[m]).join(', ')}.` : 'Jetzt vollständig.')
      + (priority !== c.priority ? ` Priorität erhöht auf ${PRIORITY_LABELS[priority]}.` : ''),
  });
}

async function storeFiles(db: Db, tenantId: string, caseId: string, messageId: string, files: IntakeAttachment[], now: Date) {
  for (const f of files) {
    const size = f.content?.byteLength ?? 0;
    await db.query(
      `INSERT INTO intake_files (tenant_id, case_id, message_id, filename, mime_type, size_bytes, content, retention_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tenantId, caseId, messageId, f.filename.slice(0, 200), f.mimeType, size, f.content ? Buffer.from(f.content) : null, new Date(now.getTime() + FILE_RETENTION_DAYS * DAY_MS)],
    );
  }
}

// ------------------------------------------------------------------ Übergabe und Benachrichtigung

async function routeFor(db: Db, category: string): Promise<{ userId: string; min: Priority; reason: string }> {
  const { rows } = await db.query(
    `SELECT r.user_id, r.notify_min_priority, r.category FROM intake_routing r WHERE r.category IN ($1, '*') ORDER BY (r.category = '*')`, [category],
  );
  if (rows[0]) return { userId: rows[0].user_id, min: rows[0].notify_min_priority, reason: rows[0].category === '*' ? 'Zuständig für alle Anfragen' : `Zuständig für ${CATEGORY_LABELS[category as IntakeCategory] ?? category}` };
  const owner = await db.query(`SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1`);
  return { userId: owner.rows[0].id, min: 'urgent', reason: 'Keine Zuständigkeit hinterlegt: an den Inhaber' };
}

async function assignAndNotify(db: Db, tenantId: string, caseId: string, deps: FrontDeskDeps, now: Date) {
  const c = (await db.query('SELECT * FROM intake_cases WHERE id = $1', [caseId])).rows[0];
  const route = await routeFor(db, c.category);
  await db.query('UPDATE intake_cases SET assigned_to = $2, assignment_reason = $3 WHERE id = $1', [caseId, route.userId, route.reason]);
  await audit(db, tenantId, { actorType: 'agent', actorId: 'customer', action: 'intake.assigned', entityType: 'intake_case', entityId: caseId, explanation: `${c.reference} → ${route.reason}.` });
  await notifyFor(db, tenantId, c, route, deps, now);
}

async function escalateIfNeeded(db: Db, tenantId: string, caseId: string, deps: FrontDeskDeps, now: Date) {
  const c = (await db.query('SELECT * FROM intake_cases WHERE id = $1', [caseId])).rows[0];
  if (!c.assigned_to) return assignAndNotify(db, tenantId, caseId, deps, now);
  const route = { userId: c.assigned_to, min: (await routeFor(db, c.category)).min, reason: c.assignment_reason };
  await notifyFor(db, tenantId, c, route, deps, now);
}

/** Wichtige Ereignisse: ab Schwelle der Zuständigkeit (Standard: dringend). Notfälle zusätzlich an alle Inhaber. */
async function notifyFor(db: Db, tenantId: string, c: Row, route: { userId: string; min: Priority }, deps: FrontDeskDeps, now: Date) {
  const recipients = new Set<string>();
  if (priorityAtLeast(c.priority, route.min)) recipients.add(route.userId);
  if (c.priority === 'emergency') for (const r of (await db.query(`SELECT id FROM users WHERE role = 'owner'`)).rows) recipients.add(r.id);
  if (!recipients.size) return;
  const place = [c.fields?.street?.value, c.fields?.postal_code?.value, c.fields?.city?.value].filter(Boolean).join(' ');
  const phone = c.fields?.phone?.value;
  const text = `${PRIORITY_LABELS[c.priority as Priority]}: ${c.title} (${c.reference}).${place ? ` Ort: ${place}.` : ''}${phone ? ` Rückruf: ${phone}.` : ''}`
    + (c.priority_reasons?.length ? ` Grund: ${c.priority_reasons.join('; ')}.` : '');
  for (const userId of recipients) {
    const ins = await db.query(
      `INSERT INTO notifications (tenant_id, user_id, case_id, kind, priority, text, dedupe_key, created_at)
       VALUES ($1,$2,$3,'intake',$4,$5,$6,$7) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING RETURNING id`,
      [tenantId, userId, c.id, c.priority, text, `intake:${c.id}:${c.priority}:${userId}`, now],
    );
    if (!ins.rows[0] || !deps.notifier) continue;
    const u = (await db.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0];
    try {
      await deps.notifier.notify({ userId, email: u.email }, text);
      await db.query('UPDATE notifications SET delivered_via = array_append(delivered_via, $2) WHERE id = $1', [ins.rows[0].id, deps.notifier.channel]);
    } catch (err) {
      // Fehlerhafte Integrationen werden sichtbar: die Benachrichtigung bleibt in WERKFLOW, der Fehler im Exception Center.
      await raiseAttention(db, tenantId, {
        kind: 'NOTIFICATION_FAILED', priority: 'urgent', dedupeKey: `notify-failed:${deps.notifier.channel}`,
        explanation: `Benachrichtigung per ${deps.notifier.channel} fehlgeschlagen (${(err as Error).message}). Zuletzt betroffen: ${c.reference}. Die Meldung ist in WERKFLOW sichtbar.`,
      }, now);
    }
  }
}

// ------------------------------------------------------------------ Antworten an Kunden

function replyChannel(c: Row, lastInboundAt: Date | null, now: Date): { channel: 'email' | 'whatsapp' | 'manual'; to: string | null } {
  if (c.channel === 'whatsapp' && c.fields?.phone?.value && withinServiceWindow(lastInboundAt, now)) return { channel: 'whatsapp', to: c.fields.phone.value };
  if (c.fields?.email?.value) return { channel: 'email', to: c.fields.email.value };
  return { channel: 'manual', to: c.fields?.phone?.value ?? null };
}

/** Bereitet je Autonomiestufe Rückfrage, Sicherheitshinweis oder Eingangsbestätigung vor. */
async function prepareReplies(db: Db, tenantId: string, caseId: string, now: Date) {
  const state = await getAutonomy(db);
  const perm = intakePermission(state);
  if (perm === 'none') return;
  const c = (await db.query('SELECT * FROM intake_cases WHERE id = $1', [caseId])).rows[0];
  if (['converted', 'closed', 'spam'].includes(c.status)) return;
  if (c.context?.doNotContact) return; // Widerspruch gegen Kontakt wirkt immer.
  const settings = await loadSettings(db, tenantId);
  const last = await db.query(
    `SELECT max(m.sent_at) AS at FROM messages m JOIN intake_case_messages cm ON cm.message_id = m.id WHERE cm.case_id = $1 AND m.direction = 'inbound'`, [caseId]);
  const lastInbound = last.rows[0]?.at ? new Date(last.rows[0].at) : null;
  const target = replyChannel(c, lastInbound, now);
  const base = {
    category: c.category as IntakeCategory, fields: c.fields as Fields, reference: c.reference,
    addressForm: (c.context?.addressForm ?? settings.addressForm) as 'sie' | 'du', companyName: settings.companyName, signature: settings.signature,
  };
  const existing = await db.query(
    `SELECT kind, count(*)::int AS n, count(*) FILTER (WHERE status IN ('draft', 'approved', 'sending'))::int AS open
       FROM intake_replies WHERE case_id = $1 AND status IN ('sent', 'sending', 'approved', 'draft') GROUP BY kind`, [caseId]);
  const count = (k: string) => existing.rows.find((r) => r.kind === k)?.n ?? 0;
  const openCount = (k: string) => existing.rows.find((r) => r.kind === k)?.open ?? 0;

  let kind: 'safety' | 'clarification' | 'acknowledgement' | null = null;
  let reply: ComposedReply | null = null;
  if (c.priority === 'emergency' && (c.category === 'gas_smell' || c.category === 'water_leak') && count('safety') === 0) {
    kind = 'safety'; reply = composeSafetyNotice(c.category, base);
  } else if (c.missing.some((m: string) => m !== 'contact')) {
    const sentClarifications = (await db.query(`SELECT count(*)::int AS n FROM intake_replies WHERE case_id = $1 AND kind = 'clarification' AND status = 'sent'`, [caseId])).rows[0].n;
    if (sentClarifications >= MAX_CLARIFICATIONS) {
      // Nicht endlos nachfragen: nach zwei Rückfragen übernimmt ein Mensch.
      await raiseAttention(db, tenantId, { customerId: c.customer_id, kind: 'INTAKE_NEEDS_CALL', priority: 'normal', dedupeKey: `intake-call:${caseId}`,
        explanation: `${c.reference}: Nach ${sentClarifications} Rückfragen fehlt noch ${c.missing.map((m: keyof typeof NEED_LABELS) => NEED_LABELS[m]).join(', ')}. Bitte persönlich klären.` }, now);
      return;
    }
    if (openCount('clarification') === 0) { kind = 'clarification'; reply = composeClarification({ ...base, missing: c.missing }); }
  } else if (count('acknowledgement') === 0 && count('clarification') === 0) {
    kind = 'acknowledgement'; reply = composeAcknowledgement({ ...base, missing: [] });
  }
  if (!kind || !reply) return;

  const seq = (await db.query(`SELECT count(*)::int AS n FROM intake_replies WHERE case_id = $1 AND kind = $2`, [caseId, kind])).rows[0].n + 1;
  const commitments = findCommitments(reply.body);
  const auto = perm === 'auto_send' && target.channel !== 'manual' && commitments.length === 0;
  await db.query(
    `INSERT INTO intake_replies (tenant_id, case_id, kind, channel, to_address, subject, body_text, original_body_text, questions, status, auto_approved, approved_at, outbound_message_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
    [tenantId, caseId, kind, target.channel, target.to, reply.subject, reply.body, reply.questions, auto ? 'approved' : 'draft', auto, auto ? now : null,
      intakeReplyMessageId(caseId, kind, seq), now],
  );
  if (kind === 'clarification') await db.query(`UPDATE intake_cases SET status = 'waiting_for_customer' WHERE id = $1 AND status IN ('new', 'ready')`, [caseId]);
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'customer', action: `intake.reply_${auto ? 'auto_approved' : 'drafted'}`, entityType: 'intake_case', entityId: caseId,
    reasonCodes: [`REPLY_${kind.toUpperCase()}`, `CHANNEL_${target.channel.toUpperCase()}`],
    explanation: `${kind === 'clarification' ? `Rückfrage (${reply.questions.length} Frage(n))` : kind === 'safety' ? 'Sicherheitshinweis' : 'Eingangsbestätigung'} `
      + (auto ? 'wird ohne Freigabe gesendet (Stufe „Selbstständig“, keine Preis-/Terminzusage im Text).' : target.channel === 'manual' ? 'vorbereitet; kein schriftlicher Kanal, bitte anrufen.' : 'als Entwurf zur Freigabe vorbereitet.'),
  });
}

// ------------------------------------------------------------------ Mitarbeiter-Aktionen

async function caseOrThrow(db: Db, caseId: string): Promise<Row> {
  const { rows } = await db.query('SELECT * FROM intake_cases WHERE id = $1', [caseId]);
  if (!rows[0]) throw new Error('Vorgang nicht gefunden.');
  return rows[0];
}

/** Telefonnotiz: heute der verlässliche Weg für Anrufe (echte Telefonie: siehe integrations/telephony.ts). */
export async function recordPhoneNote(
  db: Db, tenantId: string, userId: string,
  note: { callerName?: string | null; callerPhone?: string | null; email?: string | null; text: string; street?: string; postalCode?: string; city?: string; calledAt?: Date },
  deps: FrontDeskDeps = {}, now = new Date(),
): Promise<IntakeResult> {
  assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const at = note.calledAt ?? now;
  return receiveInquiry(db, tenantId, {
    channel: 'phone_note', externalId: `${userId}:${at.toISOString()}`, receivedAt: at, text: note.text, recordedBy: userId,
    sender: { name: note.callerName ?? null, phone: note.callerPhone ?? null, email: note.email ?? null },
    // Was der Mitarbeiter ausdrücklich notiert, zählt wie ein ausgefülltes Feld.
    form: { name: note.callerName ?? undefined, phone: note.callerPhone ?? undefined, email: note.email ?? undefined, street: note.street, postal_code: note.postalCode, city: note.city },
  }, deps, now);
}

export async function listCases(db: Db, userId: string, filter: { status?: string[]; assignedTo?: string } = {}) {
  assertCan((await loadUserRole(db, userId)).role, 'dashboard.read');
  const params: unknown[] = [filter.status ?? ['new', 'ready', 'waiting_for_customer', 'in_progress']];
  let where = 'c.status = ANY($1)';
  if (filter.assignedTo) { params.push(filter.assignedTo); where += ` AND c.assigned_to = $${params.length}`; }
  const { rows } = await db.query(
    `SELECT c.id, c.reference, c.title, c.status, c.intake_type, c.priority, c.category, c.missing, c.score, c.next_step, c.assigned_to,
            c.first_received_at, c.last_activity_at, cu.name AS customer_name
       FROM intake_cases c LEFT JOIN customers cu ON cu.id = c.customer_id WHERE ${where} ORDER BY c.rank_key DESC, c.first_received_at`,
    params,
  );
  return rows;
}

/** Auftragskarte mit allen Angaben samt Quelle, Nachrichten, Dateien, Antworten, Bewertung und Verlauf. */
export async function getCase(db: Db, userId: string, caseId: string) {
  assertCan((await loadUserRole(db, userId)).role, 'dashboard.read');
  const c = await caseOrThrow(db, caseId);
  const messages = await db.query(
    `SELECT m.id, m.channel, m.direction, m.from_address, m.subject, m.body_text, m.sent_at FROM messages m
       JOIN intake_case_messages cm ON cm.message_id = m.id WHERE cm.case_id = $1 ORDER BY m.sent_at`, [caseId]);
  const files = await db.query('SELECT id, filename, mime_type, size_bytes, (content IS NOT NULL) AS has_content, retention_until FROM intake_files WHERE case_id = $1', [caseId]);
  const replies = await db.query('SELECT id, kind, channel, status, subject, body_text, auto_approved, sent_at, cancel_reason, last_error FROM intake_replies WHERE case_id = $1 ORDER BY created_at', [caseId]);
  const history = await db.query(`SELECT action, explanation, reason_codes, actor_type, at FROM audit_events WHERE entity_type = 'intake_case' AND entity_id = $1 ORDER BY at`, [caseId]);
  return {
    ...c,
    labels: { intakeType: INTAKE_TYPE_LABELS[c.intake_type as keyof typeof INTAKE_TYPE_LABELS], priority: PRIORITY_LABELS[c.priority as Priority], category: CATEGORY_LABELS[c.category as IntakeCategory] },
    missingLabels: (c.missing as Array<keyof typeof NEED_LABELS>).map((m) => NEED_LABELS[m]),
    messages: messages.rows, files: files.rows, replies: replies.rows, history: history.rows,
  };
}

export async function assignCase(db: Db, tenantId: string, userId: string, caseId: string, toUserId: string, now = new Date()) {
  assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const target = await loadUserRole(db, toUserId); // gehört zum Betrieb (RLS)
  const c = await caseOrThrow(db, caseId);
  await db.query('UPDATE intake_cases SET assigned_to = $2, assignment_reason = $3, last_activity_at = greatest(last_activity_at, $4) WHERE id = $1',
    [caseId, target.id, 'Von Hand zugewiesen', now]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.assigned', entityType: 'intake_case', entityId: caseId, explanation: `${c.reference} von Hand zugewiesen.` });
}

/** Angabe korrigieren oder ergänzen. Quelle wird „Mitarbeiter“; automatische Erkennung überschreibt das nie. */
export async function correctField(db: Db, tenantId: string, userId: string, caseId: string, field: FieldName, value: string | null, now = new Date()) {
  assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const c = await caseOrThrow(db, caseId);
  const fields: Fields = { ...(c.fields ?? {}) };
  const before = fields[field]?.value ?? null;
  if (value === null || value.trim() === '') delete fields[field];
  else fields[field] = { value: field === 'phone' ? (toE164(value) ?? value.trim()) : value.trim(), source: { kind: 'staff_note', ref: `user:${userId}` }, confidence: 1 };
  const ctx = c.context ?? {};
  const missing = missingInformation({ category: c.category, priority: c.priority, fields, photos: ctx.photos ?? 0, problem: fields.problem?.value ?? '', channel: c.channel });
  await db.query('UPDATE intake_cases SET fields = $2, missing = $3 WHERE id = $1', [caseId, JSON.stringify(fields), missing]);
  await requalify(db, caseId, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.field_corrected', entityType: 'intake_case', entityId: caseId,
    explanation: `${field}: „${before ?? '–'}“ → „${value ?? '–'}“`, details: { field } });
}

/** Leistung korrigieren (z. B. „Sonstiges“ → „Badsanierung“). */
export async function correctCategory(db: Db, tenantId: string, userId: string, caseId: string, category: IntakeCategory, now = new Date()) {
  assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const c = await caseOrThrow(db, caseId);
  const ctx = c.context ?? {};
  const missing = missingInformation({ category, priority: c.priority, fields: c.fields, photos: ctx.photos ?? 0, problem: c.fields?.problem?.value ?? '', channel: c.channel });
  await db.query('UPDATE intake_cases SET category = $2, missing = $3 WHERE id = $1', [caseId, category, missing]);
  await requalify(db, caseId, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.category_corrected', entityType: 'intake_case', entityId: caseId,
    explanation: `Leistung: ${CATEGORY_LABELS[c.category as IntakeCategory]} → ${CATEGORY_LABELS[category]}` });
}

export async function setCaseStatus(db: Db, tenantId: string, userId: string, caseId: string, status: 'in_progress' | 'closed' | 'spam', reason: string | null, now = new Date()) {
  assertCan((await loadUserRole(db, userId)).role, 'intake.manage');
  const c = await caseOrThrow(db, caseId);
  await db.query(`UPDATE intake_cases SET status = $2, closed_at = CASE WHEN $2 IN ('closed', 'spam') THEN $3::timestamptz ELSE NULL END WHERE id = $1`, [caseId, status, now]);
  if (status !== 'in_progress') {
    await db.query(`UPDATE intake_replies SET status = 'cancelled', cancel_reason = $2 WHERE case_id = $1 AND status IN ('draft', 'approved')`, [caseId, `Vorgang ${status === 'spam' ? 'als Spam markiert' : 'geschlossen'}`]);
  }
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: `intake.status_${status}`, entityType: 'intake_case', entityId: caseId,
    explanation: `${c.reference}: ${status === 'spam' ? 'als Spam markiert' : status === 'closed' ? 'geschlossen' : 'in Bearbeitung'}${reason ? `. Grund: ${reason}` : ''}` });
}

/**
 * Entwurf freigeben (optional bearbeitet). Enthält der Text Preis- oder Terminangaben, muss das ausdrücklich
 * bestätigt werden: Das ist dann eine bewusste Zusage eines Menschen und wird so protokolliert.
 */
export async function approveIntakeReply(
  db: Db, tenantId: string, userId: string, replyId: string,
  opts: { bodyText?: string; confirmCommitments?: boolean } = {}, now = new Date(),
): Promise<{ commitments: string[] }> {
  assertCan((await loadUserRole(db, userId)).role, 'followup.approve');
  const { rows } = await db.query(`SELECT * FROM intake_replies WHERE id = $1 FOR UPDATE`, [replyId]);
  const r = rows[0];
  if (!r) throw new Error('Entwurf nicht gefunden.');
  if (r.status !== 'draft') throw new Error(`Entwurf ist nicht mehr offen (Status: ${r.status}).`);
  const body = opts.bodyText?.trim() || r.body_text;
  const commitments = findCommitments(body);
  if (commitments.length && !opts.confirmCommitments) {
    throw new Error(`Der Text enthält eine mögliche Zusage (${commitments.join(', ')}). Bitte ausdrücklich bestätigen.`);
  }
  if (r.channel === 'manual') throw new Error('Kein schriftlicher Kanal bekannt: bitte den Kunden anrufen und den Entwurf verwerfen.');
  await db.query(`UPDATE intake_replies SET status = 'approved', body_text = $2, approved_by = $3, approved_at = $4 WHERE id = $1`, [replyId, body, userId, now]);
  await audit(db, tenantId, {
    actorType: 'user', actorId: userId, action: 'intake.reply_approved', entityType: 'intake_case', entityId: r.case_id,
    reasonCodes: commitments.length ? ['COMMITMENT_CONFIRMED_BY_USER'] : [],
    explanation: `${r.kind === 'decline' ? 'Absage' : 'Antwort'} freigegeben${body !== r.original_body_text ? ' (bearbeitet)' : ''}${commitments.length ? `; enthält bewusst: ${commitments.join(', ')}` : ''}.`,
  });
  return { commitments };
}

export async function cancelIntakeReply(db: Db, tenantId: string, userId: string, replyId: string, reason: string | null) {
  assertCan((await loadUserRole(db, userId)).role, 'followup.cancel');
  const { rows } = await db.query(`UPDATE intake_replies SET status = 'cancelled', cancel_reason = $2 WHERE id = $1 AND status IN ('draft', 'approved') RETURNING case_id`, [replyId, reason ?? 'verworfen']);
  if (rows[0]) await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.reply_cancelled', entityType: 'intake_case', entityId: rows[0].case_id, explanation: reason ?? 'Entwurf verworfen.' });
}

/**
 * Absage vorbereiten – nur wenn der Inhaber das im Profil erlaubt hat und die Anfrage abgelehnt ist.
 * Versand immer erst nach Freigabe, auch in Stufe „Selbstständig“. Keine Begründung über die Person.
 */
export async function draftDecline(db: Db, tenantId: string, userId: string, caseId: string, now = new Date()): Promise<string> {
  assertCan((await loadUserRole(db, userId)).role, 'opportunity.decide');
  const profile = await loadBusinessProfile(db);
  if (!profile.declineDraftsAllowed) throw new Error('Absagen vorzubereiten ist im Profil nicht freigegeben.');
  const c = await caseOrThrow(db, caseId);
  if (c.decision !== 'rejected') throw new Error('Die Anfrage ist nicht als abgelehnt markiert.');
  const settings = await loadSettings(db, tenantId);
  const du = (c.context?.addressForm ?? settings.addressForm) === 'du';
  const q = c.qualification ?? {};
  const why = q.criteria?.area === 'outside' ? 'der Einsatzort liegt außerhalb unseres Einsatzgebiets'
    : q.criteria?.serviceFit === 'not_offered' ? 'diese Leistung bieten wir nicht an' : 'wir können den Auftrag derzeit nicht übernehmen';
  const name = c.fields?.name?.value;
  const body = [
    du ? (name ? `Hallo ${name},` : 'Hallo,') : (name ? `Guten Tag ${name},` : 'Guten Tag,'), '',
    `vielen Dank für ${du ? 'deine' : 'Ihre'} Anfrage (${c.reference}). Leider müssen wir absagen: ${why}.`,
    `Wir bitten um Verständnis und wünschen ${du ? 'dir' : 'Ihnen'} viel Erfolg bei der Suche nach einem passenden Betrieb.`, '',
    'Viele Grüße', settings.signature || settings.companyName,
  ].join('\n');
  const ch = replyChannel(c, null, now);
  const { rows } = await db.query(
    `INSERT INTO intake_replies (tenant_id, case_id, kind, channel, to_address, subject, body_text, original_body_text, status, outbound_message_id, created_at)
     VALUES ($1,$2,'decline',$3,$4,$5,$6,$6,'draft',$7,$8) RETURNING id`,
    [tenantId, caseId, ch.channel === 'whatsapp' ? 'manual' : ch.channel, ch.to, `${du ? 'Deine' : 'Ihre'} Anfrage (${c.reference})`, body, intakeReplyMessageId(caseId, 'decline', 1), now],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.decline_drafted', entityType: 'intake_case', entityId: caseId, explanation: 'Absage als Entwurf vorbereitet (Versand nur nach Freigabe).' });
  return rows[0].id;
}

// ------------------------------------------------------------------ Versand

export interface IntakeDispatchDeps {
  mail?: MailProvider | null;
  fromAddress?: string;
  whatsapp?: { sender: WhatsAppSender; credentials: WhatsAppCredentials } | null;
}

export interface IntakeDispatchReport { sent: number; cancelled: number; failed: number; blockedByAutonomy: boolean; skippedNoProvider: number }

/**
 * Freigegebene Antworten senden – genau einmal (Beanspruchen, Prüfung unmittelbar vor dem Versand,
 * deterministische Message-ID, Gesendet-Abgleich). Pause und Stufe wirken auch auf Freigegebenes.
 */
export async function dispatchIntakeReplies(pool: pg.Pool, tenantId: string, deps: IntakeDispatchDeps, now = new Date()): Promise<IntakeDispatchReport> {
  const report: IntakeDispatchReport = { sent: 0, cancelled: 0, failed: 0, blockedByAutonomy: false, skippedNoProvider: 0 };
  const allowed = await withTenant(pool, tenantId, async (db) => mayDispatchIntakeReplies(await getAutonomy(db)));
  if (!allowed) return { ...report, blockedByAutonomy: true };
  const ids = await withTenant(pool, tenantId, async (db) => (await db.query(`SELECT id FROM intake_replies WHERE status = 'approved' ORDER BY created_at`)).rows.map((r) => r.id as string));
  for (const id of ids) {
    const claim = await withTenant(pool, tenantId, async (db) => {
      const { rows } = await db.query(`UPDATE intake_replies SET status = 'sending', attempts = attempts + 1 WHERE id = $1 AND status = 'approved' RETURNING *`, [id]);
      const r = rows[0];
      if (!r) return null;
      const c = (await db.query(`SELECT c.*, cu.do_not_contact FROM intake_cases c LEFT JOIN customers cu ON cu.id = c.customer_id WHERE c.id = $1`, [r.case_id])).rows[0];
      // Prüfung unmittelbar vor dem Versand.
      let stop: string | null = null;
      if (c.do_not_contact) stop = 'Kunde hat Kontakt widersprochen';
      else if (['spam', 'converted'].includes(c.status) || (c.status === 'closed' && r.kind !== 'decline')) stop = 'Vorgang ist abgeschlossen';
      else if (r.auto_approved && findCommitments(r.body_text).length) stop = 'Automatischer Text enthält eine mögliche Zusage';
      else if (r.kind === 'clarification') {
        const newer = await db.query(
          `SELECT 1 FROM messages m JOIN intake_case_messages cm ON cm.message_id = m.id WHERE cm.case_id = $1 AND m.direction = 'inbound' AND m.sent_at > $2 LIMIT 1`,
          [r.case_id, r.created_at]);
        if (newer.rows[0]) stop = 'Kunde hat inzwischen geschrieben';
      }
      if (stop) {
        await db.query(`UPDATE intake_replies SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [id, stop]);
        await audit(db, tenantId, { actorType: 'system', action: 'intake.reply_cancelled', entityType: 'intake_case', entityId: r.case_id, explanation: `Versand gestoppt: ${stop}.` });
        return null;
      }
      const settings = await loadSettings(db, tenantId);
      return { r, c, settings };
    });
    if (!claim) { report.cancelled++; continue; }
    const { r } = claim;
    try {
      if (r.channel === 'email') {
        if (!deps.mail || !deps.fromAddress) throw new NoProvider('Kein Postfach für den Versand verbunden.');
        if (!(await deps.mail.wasSent(r.outbound_message_id))) {
          const inbound = await withTenant(pool, tenantId, async (db) => (await db.query(
            `SELECT m.external_id FROM messages m JOIN intake_case_messages cm ON cm.message_id = m.id WHERE cm.case_id = $1 AND m.channel = 'email' AND m.direction = 'inbound' ORDER BY m.sent_at DESC LIMIT 1`, [r.case_id])).rows[0]?.external_id ?? null);
          await deps.mail.send({ messageId: r.outbound_message_id, inReplyTo: inbound, references: inbound ? [inbound] : [], from: deps.fromAddress, to: [r.to_address], subject: r.subject, bodyText: r.body_text });
        }
      } else if (r.channel === 'whatsapp') {
        if (!deps.whatsapp) throw new NoProvider('WhatsApp-Versand ist nicht verbunden.');
        await deps.whatsapp.sender.sendText(deps.whatsapp.credentials, String(r.to_address).replace(/^\+/, ''), r.body_text);
      } else {
        throw new NoProvider('Kein schriftlicher Kanal: bitte anrufen.');
      }
      await withTenant(pool, tenantId, async (db) => {
        await db.query(`UPDATE intake_replies SET status = 'sent', sent_at = $2, last_error = NULL WHERE id = $1`, [id, now]);
        const c = claim.c;
        await db.query(
          `INSERT INTO messages (tenant_id, customer_id, direction, channel, external_id, from_address, to_addresses, subject, body_text, sent_at)
           VALUES ($1,$2,'outbound',$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, external_id) DO NOTHING RETURNING id`,
          [tenantId, c.customer_id, r.channel, r.outbound_message_id, deps.fromAddress ?? 'werkflow', [r.to_address], r.subject, r.body_text, now],
        ).then(async (m) => { if (m.rows[0]) await db.query('INSERT INTO intake_case_messages (tenant_id, case_id, message_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [tenantId, r.case_id, m.rows[0].id]); });
        await audit(db, tenantId, { actorType: 'system', action: 'intake.reply_sent', entityType: 'intake_case', entityId: r.case_id, explanation: `${r.kind} per ${r.channel} gesendet.` });
        await resolveAttentionByKey(db, [`intake-reply-failed:${r.channel}`], now);
      });
      report.sent++;
    } catch (err) {
      const msg = (err as Error).message;
      const noProvider = err instanceof NoProvider;
      await withTenant(pool, tenantId, async (db) => {
        const final = noProvider || r.attempts >= 3;
        await db.query(`UPDATE intake_replies SET status = $2, last_error = $3 WHERE id = $1`, [id, final ? 'failed' : 'approved', msg]);
        if (final) {
          await raiseAttention(db, tenantId, { kind: 'INTAKE_REPLY_FAILED', priority: 'urgent', dedupeKey: `intake-reply-failed:${r.channel}`,
            explanation: `Antwort an Kunden (${claim.c.reference}) nicht gesendet: ${msg}` }, now);
        }
        await audit(db, tenantId, { actorType: 'system', action: 'intake.reply_failed', entityType: 'intake_case', entityId: r.case_id, explanation: msg });
      });
      if (noProvider) report.skippedNoProvider++;
      report.failed++;
    }
  }
  return report;
}

class NoProvider extends Error {}

// ------------------------------------------------------------------ Zuständigkeiten, Datenminimierung

export async function setRouting(db: Db, tenantId: string, userId: string, category: IntakeCategory | '*', assigneeId: string, notifyMinPriority: Priority = 'urgent') {
  assertCan((await loadUserRole(db, userId)).role, 'settings.update');
  await loadUserRole(db, assigneeId);
  await db.query(
    `INSERT INTO intake_routing (tenant_id, category, user_id, notify_min_priority) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id, category) DO UPDATE SET user_id = $3, notify_min_priority = $4`,
    [tenantId, category, assigneeId, notifyMinPriority],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'intake.routing_changed', entityType: 'tenant', entityId: tenantId,
    explanation: `Zuständigkeit ${category === '*' ? 'alle Anfragen' : CATEGORY_LABELS[category]} geändert; Benachrichtigung ab ${PRIORITY_LABELS[notifyMinPriority]}.` });
}

/** Fotos/Dokumente nach Ablauf der Frist wirklich löschen (Inhalt entfernt, Eintrag bleibt als Nachweis). */
export async function purgeExpiredIntakeFiles(db: Db, now = new Date()): Promise<number> {
  const { rowCount } = await db.query('UPDATE intake_files SET content = NULL WHERE retention_until < $1 AND content IS NOT NULL', [now]);
  return rowCount ?? 0;
}

export async function listNotifications(db: Db, userId: string, unreadOnly = true) {
  const { rows } = await db.query(
    `SELECT id, case_id, kind, priority, text, created_at, read_at, delivered_via FROM notifications WHERE user_id = $1 ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC`,
    [userId],
  );
  return rows;
}

export { SCORE_VERSION };
export type { FieldValue };
