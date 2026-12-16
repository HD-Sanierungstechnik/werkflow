/**
 * Revenue Agent: der Arbeitszyklus.
 *
 * Für jedes offene Angebot: Kontext laden (Verlauf, Follow-ups, Gedächtnis),
 * Kontextprüfung ausführen, Ergebnis umsetzen – Entwurf anlegen, Inhaber informieren
 * oder warten. Jeder Schritt ist idempotent: Ein zweiter Lauf erzeugt nichts doppelt.
 */
import type { Db } from '../db/pool.js';
import { PLANS, assertCan, mayAutoSend } from '../domain/access.js';
import { composeFollowUp } from '../domain/composer.js';
import { evaluateFollowUp, type Decision } from '../domain/contextCheck.js';
import { feedbackFromEdit, type FeedbackTag } from '../domain/memory/learning.js';
import { nextSendTime } from '../domain/calendar.js';
import { audit, loadPlan, loadSettings, loadUserRole, toCustomer, toFollowUp, toMessage, toQuote, upsertAttention } from './records.js';
import { recordFeedback, retrieveForFollowUp, type RevenueTaskContext } from './memory.js';
import { atLeast, followUpPermission, AUTONOMY_LABELS } from '../domain/autonomy.js';
import { getAutonomy } from './autonomy.js';
import type { Customer, Message, Plan, Quote, RevenueSettings } from '../domain/types.js';

export interface CycleReport {
  evaluated: number;
  draftsCreated: number;
  autoApproved: number;
  escalations: number;
  waiting: number;
  stopped: number;
}

export function outboundMessageIdFor(quoteId: string, step: number, domain = 'werkflow.app'): string {
  return `wf-${quoteId}-s${step}@${domain}`;
}

export async function runRevenueCycle(db: Db, tenantId: string, now = new Date()): Promise<CycleReport> {
  const settings = await loadSettings(db, tenantId);
  const plan = await loadPlan(db);
  const autonomy = await getAutonomy(db);
  const permission = followUpPermission(autonomy);
  const report: CycleReport = { evaluated: 0, draftsCreated: 0, autoApproved: 0, escalations: 0, waiting: 0, stopped: 0 };

  const quotes = await db.query(
    `SELECT q.*, coalesce(m.subject, 'Angebot ' || coalesce(q.quote_number, '') || ' ' || q.title) AS source_subject
       FROM quotes q LEFT JOIN messages m ON m.id = q.source_message_id
      WHERE q.status = 'open' ORDER BY q.sent_at`,
  );

  for (const row of quotes.rows) {
    report.evaluated++;
    if (row.detection_verdict === 'needs_review' && !row.confirmed_by) {
      report.waiting++;
      continue; // liegt bereits als Prüfauftrag beim Inhaber
    }
    const { decision, quote, customer, memory, thread } = await decideForQuote(db, tenantId, row, settings, plan, now);

    const changed = JSON.stringify({ a: decision.action, r: decision.reasons, e: decision.explanation }) !==
      JSON.stringify({ a: row.last_decision?.action, r: row.last_decision?.reasons, e: row.last_decision?.explanation });
    await db.query('UPDATE quotes SET last_decision = $2, last_evaluated_at = $3 WHERE id = $1', [quote.id, JSON.stringify(decision), now]);

    switch (decision.action) {
      case 'create_follow_up': {
        const step = decision.step as number;
        if (permission === 'none') {
          report.waiting++; // Stufe "beobachten/analysieren": nur im Radar sichtbar
          if (changed) await auditDecision(db, tenantId, quote.id, decision);
          break;
        }
        if (permission === 'suggest') {
          const created = await upsertAttention(db, tenantId, {
            quoteId: quote.id, customerId: quote.customerId, kind: 'FOLLOW_UP_SUGGESTED', priority: 'normal',
            explanation: `${decision.explanation} Empfehlung: beim Kunden nachfragen.`, dedupeKey: `suggest:${quote.id}:${step}`,
          });
          if (created) report.escalations++;
          if (changed) await auditDecision(db, tenantId, quote.id, decision);
          break;
        }
        const composed = composeFollowUp({
          step,
          totalSteps: settings.followUpDelaysDays.length,
          quote,
          customer,
          originalSubject: row.source_subject,
          settings,
          preferences: {
            ...(memory.tone ? { tone: memory.tone } : {}),
            ...(memory.addressForm ? { addressForm: memory.addressForm } : {}),
          },
        });
        const auto = permission === 'auto_send' && mayAutoSend(plan, { autoSendEnabled: true, autoSendSteps: settings.autoSendSteps }, step);
        const ins = await db.query(
          `INSERT INTO follow_ups (tenant_id, quote_id, step, status, subject, body_text, original_body_text, scheduled_for,
             outbound_message_id, auto_approved, approved_at, decision, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING RETURNING id`,
          [tenantId, quote.id, step, auto ? 'approved' : 'draft', composed.subject, composed.bodyText, decision.scheduledFor,
            outboundMessageIdFor(quote.id, step), auto, auto ? now : null,
            JSON.stringify({ ...decision, appliedPreferences: composed.appliedPreferences, memoryIds: memory.usedMemoryIds }), now],
        );
        if (ins.rows[0]) {
          report.draftsCreated++;
          if (auto) report.autoApproved++;
          await audit(db, tenantId, {
            actorType: 'agent', actorId: 'revenue', action: auto ? 'followup.auto_approved' : 'followup.drafted',
            entityType: 'follow_up', entityId: ins.rows[0].id, reasonCodes: decision.reasons, explanation: decision.explanation,
            details: { quoteId: quote.id, step, appliedPreferences: composed.appliedPreferences, memoryIds: memory.usedMemoryIds },
          });
        }
        break;
      }
      case 'escalate': {
        const kind = decision.reasons[0] ?? 'ESCALATION';
        const created = await upsertAttention(db, tenantId, {
          quoteId: quote.id, customerId: quote.customerId, kind,
          priority: kind === 'CUSTOMER_AWAITING_REPLY' || kind === 'COMPLAINT_IN_THREAD' ? 'urgent' : 'normal',
          explanation: decision.explanation, dedupeKey: `${kind}:${quote.id}:${thread.length}`,
        });
        if (created) report.escalations++;
        if (changed) await auditDecision(db, tenantId, quote.id, decision);
        break;
      }
      case 'stop':
        report.stopped++;
        if (decision.reasons.includes('MAX_FOLLOW_UPS_REACHED')) {
          await upsertAttention(db, tenantId, {
            quoteId: quote.id, customerId: quote.customerId, kind: 'SUGGEST_CLOSE', priority: 'normal',
            explanation: decision.explanation, dedupeKey: `suggest-close:${quote.id}`,
          });
        }
        if (changed) await auditDecision(db, tenantId, quote.id, decision);
        break;
      case 'wait':
        report.waiting++;
        if (changed) await auditDecision(db, tenantId, quote.id, decision);
        break;
    }
  }
  return report;
}

export interface QuoteEvaluation {
  decision: Decision;
  quote: Quote;
  customer: Customer;
  memory: RevenueTaskContext;
  thread: Message[];
}

/**
 * Vollständige Entscheidung für ein Angebot: Kontextprüfung plus Gedächtnis und Tarif.
 * Wird im Zyklus UND unmittelbar vor dem Versand erneut ausgeführt.
 */
export async function decideForQuote(
  db: Db,
  tenantId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  row: Record<string, any>,
  settings: RevenueSettings,
  plan: Plan,
  now: Date,
  opts: { excludeFollowUpId?: string } = {},
): Promise<QuoteEvaluation> {
  const quote = toQuote(row);
  const customer = toCustomer((await db.query('SELECT * FROM customers WHERE id = $1', [quote.customerId])).rows[0]);
  const thread = (
    await db.query('SELECT * FROM messages WHERE customer_id = $1 AND sent_at >= $2 ORDER BY sent_at', [
      quote.customerId,
      new Date(quote.sentAt.getTime() - 60_000),
    ])
  ).rows.map(toMessage);
  const followUps = (await db.query('SELECT * FROM follow_ups WHERE quote_id = $1', [quote.id])).rows
    .map(toFollowUp)
    .filter((f) => f.id !== opts.excludeFollowUpId);
  const memory = await retrieveForFollowUp(db, tenantId, quote.customerId, quote.id, now);

  let decision: Decision = evaluateFollowUp({ quote, customer, thread, followUps, settings, now });

  // Gedächtnis und Tarif können eine Kontaktaufnahme zusätzlich verhindern – nie erzwingen.
  if (decision.action === 'create_follow_up') {
    if (memory.noContactBefore && memory.noContactBefore > now) {
      decision = { ...decision, action: 'wait', reasons: ['NO_CONTACT_AGREED'], nextCheckAt: memory.noContactBefore, scheduledFor: null, step: null,
        explanation: `Mit dem Kunden ist vereinbart, sich nicht vor dem ${memory.noContactBefore.toLocaleDateString('de-DE')} zu melden.` };
    } else if (memory.preferredChannel && memory.preferredChannel !== 'email') {
      decision = { ...decision, action: 'escalate', reasons: ['PREFERS_OTHER_CHANNEL'], step: null, scheduledFor: null,
        explanation: `Der Kunde möchte per ${memory.preferredChannel} kontaktiert werden. Bitte persönlich nachfassen.` };
    } else if (!opts.excludeFollowUpId && (await monthlyLimitReached(db, plan, now))) {
      decision = { ...decision, action: 'escalate', reasons: ['PLAN_LIMIT_REACHED'], step: null, scheduledFor: null,
        explanation: 'Das monatliche Kontingent an Nachfass-Mails ist ausgeschöpft.' };
    }
  }
  return { decision, quote, customer, memory, thread };
}

async function auditDecision(db: Db, tenantId: string, quoteId: string, d: Decision) {
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'revenue', action: `decision.${d.action}`, entityType: 'quote', entityId: quoteId,
    reasonCodes: d.reasons, explanation: d.explanation,
  });
}

async function monthlyLimitReached(db: Db, plan: keyof typeof PLANS, now: Date): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM follow_ups WHERE created_at >= date_trunc('month', $1::timestamptz) AND status <> 'cancelled'`,
    [now],
  );
  return rows[0].n >= PLANS[plan].maxFollowUpsPerMonth;
}

// ------------------------------------------------------------------ Aktionen des Inhabers

export async function approveFollowUp(
  db: Db,
  tenantId: string,
  userId: string,
  followUpId: string,
  edit?: { bodyText?: string; subject?: string; reasons?: FeedbackTag[] },
  now = new Date(),
): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'followup.approve');
  const autonomy = await getAutonomy(db);
  if (!atLeast(autonomy.followUpLevel, 'execute_after_approval')) {
    throw new Error(`In der Stufe „${AUTONOMY_LABELS[autonomy.followUpLevel]}“ versendet WERKFLOW keine Mails. Text kopieren oder Stufe ändern.`);
  }
  const { rows } = await db.query(`SELECT * FROM follow_ups WHERE id = $1 FOR UPDATE`, [followUpId]);
  const f = rows[0];
  if (!f) throw new Error('Nachfass-Mail nicht gefunden.');
  if (f.status !== 'draft') throw new Error(`Nur Entwürfe können freigegeben werden (Status: ${f.status}).`);

  const body = edit?.bodyText ?? f.body_text;
  const settings = await loadSettings(db, tenantId);
  const scheduled = new Date(Math.max(new Date(f.scheduled_for).getTime(), now.getTime()));
  await db.query(
    `UPDATE follow_ups SET status = 'approved', body_text = $2, subject = $3, approved_by = $4, approved_at = $5, scheduled_for = $6
      WHERE id = $1`,
    [followUpId, body, edit?.subject ?? f.subject, userId, now, nextSendTime(scheduled, settings.sendWindow)],
  );
  if (edit?.bodyText && edit.bodyText.trim() !== f.original_body_text.trim()) {
    const tags = feedbackFromEdit(f.original_body_text, edit.bodyText, edit.reasons ?? []);
    if (tags.length) await recordFeedback(db, tenantId, userId, tags, f.quote_id, now);
  }
  await audit(db, tenantId, {
    actorType: 'user', actorId: userId, action: edit?.bodyText ? 'followup.edited_and_approved' : 'followup.approved',
    entityType: 'follow_up', entityId: followUpId,
  });
}

export async function cancelFollowUp(
  db: Db,
  tenantId: string,
  userId: string,
  followUpId: string,
  reasons: FeedbackTag[] = [],
  now = new Date(),
): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'followup.cancel');
  const { rows } = await db.query(
    `UPDATE follow_ups SET status = 'cancelled', cancel_reason = 'owner_rejected', cancelled_at = $2
      WHERE id = $1 AND status IN ('draft', 'approved') RETURNING quote_id`,
    [followUpId, now],
  );
  if (!rows[0]) throw new Error('Nachfass-Mail kann nicht mehr verworfen werden (bereits im Versand oder abgeschlossen).');
  if (reasons.length) await recordFeedback(db, tenantId, userId, reasons, rows[0].quote_id, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'followup.cancelled', entityType: 'follow_up', entityId: followUpId, reasonCodes: reasons });
}

export async function setQuoteStatus(
  db: Db,
  tenantId: string,
  userId: string,
  quoteId: string,
  status: 'accepted' | 'declined' | 'withdrawn' | 'open',
  now = new Date(),
): Promise<void> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'quote.update_status');
  const { rowCount } = await db.query(
    `UPDATE quotes SET status = $2, suggested_status = NULL, status_changed_at = $3, status_changed_by = $4,
            confirmed_by = coalesce(confirmed_by, $4)
      WHERE id = $1`,
    [quoteId, status, now, userId],
  );
  if (!rowCount) throw new Error('Angebot nicht gefunden.');
  if (status !== 'open') {
    await db.query(
      `UPDATE follow_ups SET status = 'cancelled', cancel_reason = 'quote_closed', cancelled_at = $2 WHERE quote_id = $1 AND status IN ('draft', 'approved')`,
      [quoteId, now],
    );
  }
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: `quote.status_${status}`, entityType: 'quote', entityId: quoteId });
}
