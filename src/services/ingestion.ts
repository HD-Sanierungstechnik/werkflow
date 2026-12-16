/**
 * Aufnahme von Nachrichten aus einem verbundenen Postfach.
 *
 * Idempotent: Dieselbe Mail (gleiche Message-ID) wird nur einmal verarbeitet, egal wie
 * oft die Synchronisation sie liefert. Ausgehende Mails werden auf Angebote geprüft,
 * eingehende als Antworten analysiert und dem richtigen Vorgang zugeordnet.
 */
import type { Db } from '../db/pool.js';
import type { Attachment } from '../domain/types.js';
import { detectDocument } from '../domain/quoteDetection.js';
import { analyzeReply, consequenceOf } from '../domain/replyAnalysis.js';
import { matchReplyToQuote, type QuoteCandidate } from '../domain/replyMatching.js';
import { normalizeEmail, normalizeMessageId } from '../domain/text.js';
import { extractQuoteFields, FIELD_LABELS, type QuoteField } from '../domain/documentFields.js';
import { pdfToText } from '../integrations/pdfText.js';
import { audit, upsertAttention } from './records.js';
import { receiveInquiry, type FrontDeskDeps } from './frontDesk.js';
import { understandInquiry } from '../domain/intake/understand.js';
import { INTAKE_ID_PATTERN } from '../domain/intake/case.js';
import { DAY_MS } from '../domain/text.js';

/** Nur frische Mails werden zu Anfragen; der Erstimport (12 Monate) erzeugt keine alten Vorgänge. */
export const INTAKE_MAX_AGE_DAYS = 14;
const REQUEST_WORDS = /\b(anfrage|angebot|kostenvoranschlag|termin|reparatur|wartung|bitte|hilfe|defekt|kaputt|undicht|notdienst|könnten sie|können sie|würden sie|benötige|brauche|suche)\b/i;

export interface IngestOptions {
  now?: Date;
  /** Front Desk für eingehende Anfragen (Standard: an). */
  intake?: boolean;
  intakeDeps?: FrontDeskDeps;
}

/** Anhang wie vom Postfach geliefert. `content` wird ausgewertet, aber nie gespeichert. */
export interface IncomingAttachment extends Attachment {
  content?: Uint8Array;
}

export interface IncomingMessage {
  direction: 'inbound' | 'outbound';
  externalId: string;
  inReplyTo?: string | null;
  references?: string[];
  fromAddress: string;
  toAddresses: string[];
  subject: string;
  bodyText: string;
  sentAt: Date;
  attachments?: IncomingAttachment[];
  headers?: Record<string, string>;
  /** Verbindung, aus der die Nachricht stammt (Herkunft für Sync-Protokoll und Widerruf). */
  sourceConnectionId?: string | null;
  /** Anzeigename des Gegenübers, falls vom Postfach geliefert. */
  counterpartName?: string | null;
}

export interface IngestResult {
  messageId: string;
  duplicate: boolean;
  quoteId?: string | null;
  replyMatchedQuoteId?: string | null;
  outcome: string;
}

async function findOrCreateCustomer(db: Db, tenantId: string, email: string, name: string | null): Promise<string> {
  const normalized = normalizeEmail(email);
  // Weitere Adressen eines (zusammengeführten oder importierten) Kunden zuerst.
  const known = await db.query(`SELECT customer_id FROM customer_identities WHERE kind = 'email' AND value = $1`, [normalized]);
  if (known.rows[0]) return known.rows[0].customer_id;
  const { rows } = await db.query(
    `INSERT INTO customers (tenant_id, email, name) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, email_normalized) DO UPDATE SET name = coalesce(customers.name, EXCLUDED.name)
     RETURNING id`,
    [tenantId, normalized, name],
  );
  return rows[0].id;
}

export async function ingestMessage(db: Db, tenantId: string, input: IncomingMessage, options: IngestOptions = {}): Promise<IngestResult> {
  const externalId = normalizeMessageId(input.externalId);
  const existing = await db.query('SELECT id FROM messages WHERE external_id = $1', [externalId]);
  if (existing.rows[0]) return { messageId: existing.rows[0].id, duplicate: true, outcome: 'duplicate' };

  const analysis = input.direction === 'inbound' ? analyzeReply({ ...input, headers: input.headers ?? {} }) : null;

  // Kunde bestimmen: bei ausgehenden Mails der (erste) Empfänger, bei eingehenden der Absender.
  let customerId: string | null = null;
  if (input.direction === 'outbound' && input.toAddresses[0]) {
    customerId = await findOrCreateCustomer(db, tenantId, input.toAddresses[0], input.counterpartName ?? null);
  } else if (input.direction === 'inbound' && analysis?.nature !== 'bounce') {
    customerId = await findOrCreateCustomer(db, tenantId, input.fromAddress, input.counterpartName ?? null);
  } else if (analysis?.nature === 'bounce') {
    customerId = await customerOfReferencedMessage(db, input);
  }

  const inserted = await db.query(
    `INSERT INTO messages (tenant_id, customer_id, direction, external_id, in_reply_to, "references", from_address,
       to_addresses, subject, body_text, sent_at, attachments, headers, analysis, source_connection_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (tenant_id, external_id) DO NOTHING RETURNING id`,
    [
      tenantId, customerId, input.direction, externalId, input.inReplyTo ? normalizeMessageId(input.inReplyTo) : null,
      (input.references ?? []).map(normalizeMessageId), normalizeEmail(input.fromAddress), input.toAddresses.map(normalizeEmail),
      input.subject, input.bodyText, input.sentAt,
      JSON.stringify((input.attachments ?? []).map((a) => ({ filename: a.filename, mimeType: a.mimeType }))),
      JSON.stringify(input.headers ?? {}), analysis ? JSON.stringify(analysis) : null, input.sourceConnectionId ?? null,
    ],
  );
  if (!inserted.rows[0]) {
    const again = await db.query('SELECT id FROM messages WHERE external_id = $1', [externalId]);
    return { messageId: again.rows[0].id, duplicate: true, outcome: 'duplicate' };
  }
  const messageId: string = inserted.rows[0].id;

  if (input.direction === 'outbound') {
    return { messageId, duplicate: false, ...(await handleOutbound(db, tenantId, messageId, customerId, input)) };
  }
  return { messageId, duplicate: false, ...(await handleInbound(db, tenantId, messageId, customerId, input, analysis!, options)) };
}

async function customerOfReferencedMessage(db: Db, input: IncomingMessage): Promise<string | null> {
  const ids = [input.inReplyTo, ...(input.references ?? [])].filter((x): x is string => !!x).map(normalizeMessageId);
  // Bounces zitieren die Original-Message-ID oft nur im Text.
  const inBody = [...input.bodyText.matchAll(/Message-ID:\s*<([^>]+)>/gi)].map((m) => normalizeMessageId(m[1] as string));
  const all = [...ids, ...inBody];
  if (all.length === 0) return null;
  const { rows } = await db.query(
    `SELECT customer_id FROM messages WHERE external_id = ANY($1) AND direction = 'outbound' AND customer_id IS NOT NULL LIMIT 1`,
    [all],
  );
  return rows[0]?.customer_id ?? null;
}

async function handleOutbound(db: Db, tenantId: string, messageId: string, customerId: string | null, input: IncomingMessage) {
  // Eigene Nachfass-Mails (aus dem Gesendet-Ordner synchronisiert) sind keine neuen Angebote.
  const own = await db.query('SELECT 1 FROM follow_ups WHERE outbound_message_id = $1', [normalizeMessageId(input.externalId)]);
  if (own.rows[0]) return { outcome: 'own_follow_up' };

  const detection = detectDocument({ ...input, direction: 'outbound', attachments: input.attachments ?? [] });

  // Antwort des Betriebs innerhalb eines bekannten Verlaufs ohne neues Angebotsdokument:
  // normale Korrespondenz, kein neues Angebot. (Ein überarbeitetes Angebot hat einen Anhang.)
  const refs = [input.inReplyTo, ...(input.references ?? [])].filter((x): x is string => !!x).map(normalizeMessageId);
  const hasQuoteAttachment = (input.attachments ?? []).some((a) => /angebot|kostenvoranschlag|kva|offerte/i.test(a.filename));
  if (refs.length > 0 && !hasQuoteAttachment && detection.documentType !== 'order_confirmation') {
    const known = await db.query('SELECT 1 FROM messages WHERE external_id = ANY($1) LIMIT 1', [refs]);
    if (known.rows[0]) return { outcome: 'correspondence' };
  }

  // Auftragsbestätigung zu einem bekannten Angebot: Vorschlag "angenommen", Nachfassen stoppt.
  if (detection.documentType === 'order_confirmation' && customerId) {
    const q = await db.query(
      `SELECT id FROM quotes WHERE customer_id = $1 AND status = 'open'
         AND ($2::text IS NULL OR quote_number = $2) ORDER BY sent_at DESC`,
      [customerId, detection.quoteNumber],
    );
    if (q.rows.length === 1) {
      const quoteId = q.rows[0].id;
      await db.query(`UPDATE quotes SET suggested_status = 'accepted' WHERE id = $1`, [quoteId]);
      await cancelActiveFollowUps(db, quoteId, 'order_confirmation_sent', input.sentAt);
      await upsertAttention(db, tenantId, {
        quoteId, customerId, kind: 'SUGGEST_ACCEPTED', priority: 'normal',
        explanation: 'Auftragsbestätigung verschickt. Angebot als gewonnen markieren?', dedupeKey: `suggest-accepted:${quoteId}`,
      });
      await audit(db, tenantId, {
        actorType: 'agent', actorId: 'revenue', action: 'quote.order_confirmation_detected', entityType: 'quote', entityId: quoteId,
        explanation: detection.reasons.join(' '),
      });
    }
    return { outcome: 'order_confirmation' };
  }

  if (detection.verdict === 'not_quote' || !customerId) return { outcome: 'no_quote' };

  const doc = await readQuoteDocument(input);
  const { rows } = await db.query(
    `INSERT INTO quotes (tenant_id, customer_id, source_message_id, quote_number, title, sent_at, detection_verdict, detection,
       amount_net_cents, valid_until, data_gaps, field_sources, source_connection_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (tenant_id, source_message_id) DO NOTHING RETURNING id`,
    [tenantId, customerId, messageId, detection.quoteNumber ?? doc.fields?.quoteNumber ?? null, cleanTitle(input.subject), input.sentAt,
      detection.verdict, JSON.stringify(detection), doc.fields?.amountNetCents ?? null, doc.fields?.validUntil ?? null,
      doc.gaps, JSON.stringify(doc.sources), input.sourceConnectionId ?? null],
  );
  const quoteId: string | null = rows[0]?.id ?? null;
  if (quoteId) {
    await audit(db, tenantId, {
      actorType: 'agent', actorId: 'revenue', action: detection.verdict === 'quote' ? 'quote.detected' : 'quote.needs_review',
      entityType: 'quote', entityId: quoteId, explanation: detection.reasons.join(' '), details: { score: detection.score },
    });
    if (doc.readable && doc.fields && doc.fields.missing.some((f) => f !== 'quote_number' || !detection.quoteNumber)) {
      const missing = doc.fields.missing.filter((f) => f !== 'quote_number' || !detection.quoteNumber);
      await upsertAttention(db, tenantId, {
        quoteId, customerId, kind: 'DOCUMENT_INCOMPLETE', priority: 'normal',
        explanation: `Im Angebot „${input.subject}“ fehlt: ${missing.map((f) => FIELD_LABELS[f]).join(', ')}. WERKFLOW lässt die Felder leer, bis Sie sie ergänzen. ${doc.fields.notes.join(' ')}`.trim(),
        dedupeKey: `doc-incomplete:${quoteId}`,
      });
    }
    if (detection.verdict === 'needs_review') {
      await upsertAttention(db, tenantId, {
        quoteId, customerId, kind: 'QUOTE_NEEDS_REVIEW', priority: 'normal',
        explanation: `Ist "${input.subject}" ein Angebot? WERKFLOW ist sich nicht sicher und fasst erst nach Bestätigung nach.`,
        dedupeKey: `quote-review:${quoteId}`,
      });
    }
  }
  return { outcome: detection.verdict, quoteId };
}

/**
 * Liest Angebotsdaten aus PDF-Anhängen mit Textebene. Gescannte PDFs (ohne Text) werden nicht geraten:
 * Dann bleiben alle Felder leer und der Grund steht in `data_gaps`.
 */
async function readQuoteDocument(input: IncomingMessage): Promise<{
  readable: boolean; fields: ReturnType<typeof extractQuoteFields> | null; gaps: string[]; sources: Record<string, unknown>;
}> {
  const pdfs = (input.attachments ?? []).filter((a) => a.mimeType === 'application/pdf' && a.content);
  for (const a of pdfs) {
    const text = await pdfToText(a.content as Uint8Array);
    if (!text) continue;
    const fields = extractQuoteFields(text);
    const sources: Record<string, unknown> = {};
    for (const [k, line] of Object.entries(fields.evidence)) sources[k] = { document: a.filename, line };
    return { readable: true, fields, gaps: fields.missing as string[], sources };
  }
  const gaps: (QuoteField | string)[] = ['amount_net', 'valid_until'];
  if (pdfs.length) gaps.push('document_without_text');
  return { readable: false, fields: null, gaps: gaps as string[], sources: {} };
}

function cleanTitle(subject: string): string {
  return (
    subject
      .replace(/^((re|aw|wg|fw|fwd):\s*)+/i, '')
      .replace(/^(ihr |unser )?(angebot|kostenvoranschlag|kva)\s*(nr\.?|nummer)?\s*[:.]?\s*([a-z]{0,4}[-/]?\d[\d\-/]*)?\s*[:\-–]?\s*/i, '')
      .trim() || subject.trim()
  );
}

async function cancelActiveFollowUps(db: Db, quoteId: string, reason: string, at: Date): Promise<number> {
  // 'sending' wird bewusst nicht angefasst: Diese Mail ist bereits beim Versand.
  const { rowCount } = await db.query(
    `UPDATE follow_ups SET status = 'cancelled', cancel_reason = $2, cancelled_at = $3 WHERE quote_id = $1 AND status IN ('draft', 'approved')`,
    [quoteId, reason, at],
  );
  return rowCount ?? 0;
}

async function handleInbound(
  db: Db,
  tenantId: string,
  messageId: string,
  customerId: string | null,
  input: IncomingMessage,
  analysis: ReturnType<typeof analyzeReply>,
  options: IngestOptions = {},
) {
  const consequence = consequenceOf(analysis);
  if (analysis.nature === 'auto_reply') return { outcome: 'auto_reply' };

  // Kandidaten: Angebote des Mandanten mit allen bekannten ausgehenden Message-IDs.
  const { rows } = await db.query(
    `SELECT q.id, q.quote_number, q.status, c.email,
            array_remove(array_append(array_agg(f.outbound_message_id), sm.external_id), NULL) AS known_ids
       FROM quotes q
       JOIN customers c ON c.id = q.customer_id
       LEFT JOIN messages sm ON sm.id = q.source_message_id
       LEFT JOIN follow_ups f ON f.quote_id = q.id
      WHERE q.status = 'open' OR q.sent_at > now() - interval '365 days'
      GROUP BY q.id, c.email, sm.external_id`,
  );
  const candidates: QuoteCandidate[] = rows.map((r) => ({
    quoteId: r.id, quoteNumber: r.quote_number, customerEmail: r.email, isOpen: r.status === 'open', knownMessageIds: r.known_ids ?? [],
  }));
  const match = matchReplyToQuote({ ...input, inReplyTo: input.inReplyTo ?? null, references: input.references ?? [] }, candidates);

  if (consequence.markCustomerDoNotContact && customerId) {
    await db.query(`UPDATE customers SET do_not_contact = true, opted_out_at = now() WHERE id = $1`, [customerId]);
    await db.query(
      `UPDATE follow_ups SET status = 'cancelled', cancel_reason = 'customer_opted_out', cancelled_at = $2
        WHERE status IN ('draft', 'approved') AND quote_id IN (SELECT id FROM quotes WHERE customer_id = $1)`,
      [customerId, input.sentAt],
    );
    await db.query(
      `UPDATE intake_replies SET status = 'cancelled', cancel_reason = 'Kunde hat Kontakt widersprochen'
        WHERE status IN ('draft', 'approved') AND case_id IN (SELECT id FROM intake_cases WHERE customer_id = $1)`,
      [customerId],
    );
  }

  if (!match.quoteId && match.method === 'none' && analysis.nature === 'human' && options.intake !== false) {
    const intake = await maybeIntake(db, tenantId, messageId, customerId, input, options);
    if (intake) return { outcome: intake, replyMatchedQuoteId: null };
  }

  if (!match.quoteId) {
    if (match.method === 'ambiguous') {
      await upsertAttention(db, tenantId, {
        customerId, kind: 'AMBIGUOUS_REPLY', priority: 'normal',
        explanation: `Antwort von ${normalizeEmail(input.fromAddress)} passt zu mehreren Angeboten. Bitte zuordnen.`,
        dedupeKey: `ambiguous:${messageId}`,
      });
      // Sicherheit vor Bequemlichkeit: alle betroffenen Angebote pausieren.
      for (const q of match.candidates) if (consequence.cancelPendingFollowUps) await cancelActiveFollowUps(db, q, 'customer_replied', input.sentAt);
    }
    await audit(db, tenantId, {
      actorType: 'agent', actorId: 'revenue', action: 'reply.unmatched', entityType: 'message', entityId: messageId,
      reasonCodes: [match.method.toUpperCase()], explanation: consequence.summary,
    });
    return { outcome: `unmatched_${match.method}`, replyMatchedQuoteId: null };
  }

  const quoteId = match.quoteId;
  let cancelled = 0;
  if (consequence.cancelPendingFollowUps) cancelled = await cancelActiveFollowUps(db, quoteId, analysis.nature === 'bounce' ? 'bounce' : 'customer_replied', input.sentAt);
  if (consequence.suggestedQuoteStatus) {
    await db.query('UPDATE quotes SET suggested_status = $2 WHERE id = $1', [quoteId, consequence.suggestedQuoteStatus]);
  }
  if (consequence.ownerAttention !== 'none') {
    await upsertAttention(db, tenantId, {
      quoteId, customerId, kind: `REPLY_${(analysis.intent ?? analysis.nature).toUpperCase()}`, priority: consequence.ownerAttention,
      explanation: consequence.summary, dedupeKey: `reply:${messageId}`,
    });
  }
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'revenue', action: 'reply.processed', entityType: 'quote', entityId: quoteId,
    reasonCodes: [`INTENT_${(analysis.intent ?? analysis.nature).toUpperCase()}`, `MATCH_${match.method.toUpperCase()}`],
    explanation: consequence.summary, details: { messageId, cancelledFollowUps: cancelled, signals: analysis.signals },
  });
  // Nur über den Absender zugeordnet, keine Antwort im Verlauf, aber erkennbar ein neues Anliegen
  // (z. B. Heizungsausfall eines Kunden mit offenem Angebot): zusätzlich als Anfrage aufnehmen.
  let intake: string | null = null;
  if (match.method === 'sender' && !input.inReplyTo && !(input.references ?? []).length && analysis.nature === 'human' && options.intake !== false) {
    const u = understandInquiry({ channel: 'email', ref: `message:${messageId}`, subject: input.subject, text: input.bodyText, receivedAt: input.sentAt });
    if (u.category !== 'other') intake = await maybeIntake(db, tenantId, messageId, customerId, input, options);
  }
  return { outcome: intake ?? analysis.intent ?? analysis.nature, replyMatchedQuoteId: quoteId };
}

/**
 * Front Desk: Ist diese Mail eine Kundenanfrage? Nur frische, persönliche Mails von außen, keine Rundmails,
 * keine Antworten in bekannter Korrespondenz. Im Zweifel bleibt es eine normale Nachricht (kein Vorgang).
 */
async function maybeIntake(db: Db, tenantId: string, messageId: string, customerId: string | null, input: IncomingMessage, options: IngestOptions): Promise<string | null> {
  const now = options.now ?? new Date();
  if (now.getTime() - input.sentAt.getTime() > INTAKE_MAX_AGE_DAYS * DAY_MS) return null;
  const h = input.headers ?? {};
  if (h['list-id'] || h['list-unsubscribe'] || /bulk|list|junk/i.test(h['precedence'] ?? '')) return null;
  const from = normalizeEmail(input.fromAddress);
  const own = await db.query('SELECT 1 FROM users WHERE lower(email) = $1', [from]);
  if (own.rows[0]) return null;

  const refs = [input.inReplyTo, ...(input.references ?? [])].filter((x): x is string => !!x).map(normalizeMessageId);
  let replyToCaseId: string | null = null;
  for (const r of refs) { const m = INTAKE_ID_PATTERN.exec(r); if (m) { replyToCaseId = m[1]!.toLowerCase(); break; } }
  if (!replyToCaseId && refs.length) {
    const known = await db.query(`SELECT 1 FROM messages WHERE external_id = ANY($1) AND direction = 'outbound' LIMIT 1`, [refs]);
    if (known.rows[0]) return null; // Antwort in laufender Korrespondenz des Betriebs
  }
  let relevant = !!replyToCaseId;
  if (!relevant && customerId) {
    const open = await db.query(`SELECT 1 FROM intake_cases WHERE customer_id = $1 AND status NOT IN ('converted', 'closed', 'spam') LIMIT 1`, [customerId]);
    relevant = !!open.rows[0];
  }
  if (!relevant) {
    const u = understandInquiry({ channel: 'email', ref: `message:${messageId}`, subject: input.subject, text: input.bodyText, receivedAt: input.sentAt });
    relevant = u.category !== 'other' || REQUEST_WORDS.test(`${input.subject}\n${u.problem}`);
  }
  if (!relevant) return null;
  const res = await receiveInquiry(db, tenantId, {
    channel: 'email', externalId: normalizeMessageId(input.externalId), connectionId: input.sourceConnectionId ?? null, receivedAt: input.sentAt,
    subject: input.subject, text: input.bodyText, sender: { name: input.counterpartName ?? null, email: from },
    attachments: (input.attachments ?? []).map((a) => ({ filename: a.filename, mimeType: a.mimeType, content: a.mimeType.startsWith('image/') ? a.content ?? null : null })),
    messageId, customerId, replyToCaseId,
  }, options.intakeDeps ?? {}, now);
  return res.status === 'failed' ? 'intake_failed' : `intake_${res.decision}`;
}
