/** Zeilen-Mapping und kleine gemeinsame Datenbankhelfer. */
import type { Db } from '../db/pool.js';
import type { Customer, FollowUp, Message, Quote, RevenueSettings } from '../domain/types.js';
import { DEFAULT_SETTINGS } from '../domain/types.js';
import type { Plan } from '../domain/types.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export function toMessage(r: Row): Message {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    direction: r.direction,
    channel: r.channel,
    externalId: r.external_id,
    inReplyTo: r.in_reply_to,
    references: r.references ?? [],
    fromAddress: r.from_address,
    toAddresses: r.to_addresses ?? [],
    subject: r.subject,
    bodyText: r.body_text,
    sentAt: new Date(r.sent_at),
    attachments: r.attachments ?? [],
    headers: r.headers ?? {},
  };
}

export function toQuote(r: Row): Quote {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    customerId: r.customer_id,
    quoteNumber: r.quote_number,
    title: r.title,
    amountNetCents: r.amount_net_cents === null ? null : Number(r.amount_net_cents),
    sentAt: new Date(r.sent_at),
    validUntil: r.valid_until ? new Date(r.valid_until) : null,
    sourceMessageId: r.source_message_id,
    status: r.status,
  };
}

export function toCustomer(r: Row): Customer {
  return { id: r.id, tenantId: r.tenant_id, name: r.name, email: r.email, doNotContact: r.do_not_contact };
}

export function toFollowUp(r: Row): FollowUp {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    quoteId: r.quote_id,
    step: r.step,
    status: r.status,
    subject: r.subject,
    bodyText: r.body_text,
    scheduledFor: new Date(r.scheduled_for),
    sentAt: r.sent_at ? new Date(r.sent_at) : null,
    outboundMessageId: r.outbound_message_id,
    createdAt: new Date(r.created_at),
  };
}

export interface AuditInput {
  actorType: 'system' | 'agent' | 'user';
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  reasonCodes?: string[];
  explanation?: string | null;
  details?: Record<string, unknown>;
}

/** Jede automatisierte Aktion wird hier dokumentiert: wer, was, warum. */
export async function audit(db: Db, tenantId: string, e: AuditInput): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, entity_type, entity_id, reason_codes, explanation, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      e.actorType,
      e.actorId ?? null,
      e.action,
      e.entityType,
      e.entityId ?? null,
      e.reasonCodes ?? [],
      e.explanation ?? null,
      JSON.stringify(e.details ?? {}),
    ],
  );
}

export async function loadSettings(db: Db, tenantId: string): Promise<RevenueSettings> {
  const { rows } = await db.query('SELECT settings FROM revenue_settings WHERE tenant_id = $1', [tenantId]);
  const stored = (rows[0]?.settings ?? {}) as Partial<RevenueSettings>;
  return {
    ...DEFAULT_SETTINGS,
    senderName: '',
    companyName: '',
    signature: '',
    ...stored,
    sendWindow: { ...DEFAULT_SETTINGS.sendWindow, ...(stored.sendWindow ?? {}) },
  };
}

export async function loadPlan(db: Db): Promise<Plan> {
  const { rows } = await db.query('SELECT plan FROM tenants WHERE id = app_current_tenant()');
  if (!rows[0]) throw new Error('Mandant nicht gefunden.');
  return rows[0].plan as Plan;
}

export async function loadUserRole(db: Db, userId: string): Promise<{ id: string; role: import('../domain/types.js').Role }> {
  const { rows } = await db.query('SELECT id, role FROM users WHERE id = $1', [userId]);
  if (!rows[0]) throw new Error('Nutzer gehört nicht zu diesem Betrieb.');
  return { id: rows[0].id, role: rows[0].role };
}

export async function upsertAttention(
  db: Db,
  tenantId: string,
  item: { quoteId?: string | null; customerId?: string | null; kind: string; priority: 'urgent' | 'normal'; explanation: string; dedupeKey: string },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO attention_items (tenant_id, quote_id, customer_id, kind, priority, explanation, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
    [tenantId, item.quoteId ?? null, item.customerId ?? null, item.kind, item.priority, item.explanation, item.dedupeKey],
  );
  return (rowCount ?? 0) > 0;
}

/** Wie `upsertAttention`, öffnet einen erledigten Punkt aber erneut (z. B. Verbindungsfehler tritt wieder auf). */
export async function raiseAttention(
  db: Db,
  tenantId: string,
  item: { quoteId?: string | null; customerId?: string | null; kind: string; priority: 'urgent' | 'normal'; explanation: string; dedupeKey: string },
  now = new Date(),
): Promise<void> {
  await db.query(
    `INSERT INTO attention_items (tenant_id, quote_id, customer_id, kind, priority, explanation, dedupe_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id, dedupe_key) DO UPDATE
       SET explanation = EXCLUDED.explanation, priority = EXCLUDED.priority, status = 'open', resolved_at = NULL,
           created_at = CASE WHEN attention_items.status = 'resolved' THEN EXCLUDED.created_at ELSE attention_items.created_at END`,
    [tenantId, item.quoteId ?? null, item.customerId ?? null, item.kind, item.priority, item.explanation, item.dedupeKey, now],
  );
}

export async function resolveAttentionByKey(db: Db, keys: string[], now = new Date()): Promise<void> {
  if (!keys.length) return;
  await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE dedupe_key = ANY($1) AND status = 'open'`, [keys, now]);
}
