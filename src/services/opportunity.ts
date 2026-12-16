/**
 * WERKFLOW OPPORTUNITY INTELLIGENCE – Service.
 *
 * Qualifiziert Vorgänge aus dem Front Desk mit nachvollziehbaren Kriterien, erfasst tatsächliche
 * Ergebnisse (angenommen, abgelehnt, Angebot versendet, gewonnen, verloren), leitet daraus
 * Vorschläge ab (nie still wirksam) und liefert das Dashboard der offenen Chancen und Entscheidungen.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { CATEGORIES, CATEGORY_LABELS, PRIORITY_LABELS, type Fields, type IntakeCategory, type Priority } from '../domain/intake/understand.js';
import { findCommitments, type NeedKey } from '../domain/intake/questions.js';
import { INTAKE_TYPE_LABELS, type IntakeType } from '../domain/intake/case.js';
import {
  FLAG_LABELS, NEXT_STEP_LABELS, qualify, rankKey, SCORE_VERSION,
  type BusinessProfile, type CategoryHistory, type Qualification,
} from '../domain/opportunity/qualify.js';
import { categoryStats, deriveProposals, OUTCOME_LABELS, summarizeStats, type Outcome, type OutcomeRow, type Proposal } from '../domain/opportunity/learning.js';
import { DAY_MS } from '../domain/text.js';
import { audit, loadUserRole } from './records.js';
import { remember } from './memory.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export const HISTORY_MONTHS = 24;

// ------------------------------------------------------------------ Profil

export async function loadBusinessProfile(db: Db): Promise<BusinessProfile> {
  const { rows } = await db.query('SELECT * FROM opportunity_profile WHERE tenant_id = app_current_tenant()');
  const r = rows[0];
  if (r) {
    return {
      offeredCategories: r.offered_categories ?? null,
      servicePostalPrefixes: r.service_postal_prefixes ?? null,
      declineDraftsAllowed: r.decline_drafts_allowed,
    };
  }
  return { offeredCategories: null, servicePostalPrefixes: null, declineDraftsAllowed: false };
}

/** Der Inhaber legt Leistungen und Tätigkeitsgebiet fest. Jede Änderung ist eine dokumentierte Entscheidung. */
export async function setBusinessProfile(
  db: Db, tenantId: string, userId: string,
  p: { offeredCategories?: IntakeCategory[] | null; servicePostalPrefixes?: string[] | null; declineDraftsAllowed?: boolean },
  now = new Date(),
): Promise<BusinessProfile> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'settings.update');
  if (p.offeredCategories) for (const c of p.offeredCategories) if (!CATEGORIES.includes(c)) throw new Error(`Unbekannte Leistung: ${c}`);
  if (p.servicePostalPrefixes) for (const x of p.servicePostalPrefixes) if (!/^\d{1,5}$/.test(x)) throw new Error(`Ungültige PLZ bzw. PLZ-Bereich: ${x}`);
  const before = await loadBusinessProfile(db);
  const next: BusinessProfile = {
    offeredCategories: p.offeredCategories !== undefined ? p.offeredCategories : before.offeredCategories,
    servicePostalPrefixes: p.servicePostalPrefixes !== undefined ? p.servicePostalPrefixes : before.servicePostalPrefixes,
    declineDraftsAllowed: p.declineDraftsAllowed ?? before.declineDraftsAllowed,
  };
  await db.query(
    `INSERT INTO opportunity_profile (tenant_id, offered_categories, service_postal_prefixes, decline_drafts_allowed, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id) DO UPDATE SET offered_categories = $2, service_postal_prefixes = $3, decline_drafts_allowed = $4, updated_by = $5, updated_at = $6`,
    [tenantId, next.offeredCategories, next.servicePostalPrefixes, next.declineDraftsAllowed, userId, now],
  );
  const summary = `Anfrage-Profil: Leistungen ${next.offeredCategories ? next.offeredCategories.map((c) => CATEGORY_LABELS[c]).join(', ') : 'nicht hinterlegt'}; `
    + `Gebiet ${next.servicePostalPrefixes?.length ? next.servicePostalPrefixes.join(', ') : 'nicht hinterlegt'}; `
    + `Absagen vorbereiten: ${next.declineDraftsAllowed ? 'ja (Versand nur nach Freigabe)' : 'nein'}`;
  await remember(db, tenantId, 'owner', {
    layer: 'decision', subjectType: 'tenant', subjectId: tenantId, key: 'decision.rule', value: { area: 'opportunity_profile', ...next }, summary,
    source: { kind: 'owner_explicit', ref: `user:${userId}`, at: now.toISOString(), agent: 'owner' },
  }, now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'opportunity.profile_changed', entityType: 'tenant', entityId: tenantId, explanation: summary });
  return next;
}

// ------------------------------------------------------------------ Qualifizierung

/** Belegte Zahlen je Leistung aus den eigenen Vorgängen und verknüpften Angeboten. */
export async function loadCategoryHistory(db: Db, category: IntakeCategory, now = new Date()): Promise<CategoryHistory> {
  const since = new Date(now.getTime() - HISTORY_MONTHS * 30 * DAY_MS);
  const { rows } = await db.query(
    `SELECT o.outcome, count(DISTINCT o.case_id)::int AS n
       FROM opportunity_outcomes o JOIN intake_cases c ON c.id = o.case_id
      WHERE c.category = $1 AND o.at >= $2 GROUP BY o.outcome`,
    [category, since],
  );
  const n = (o: Outcome) => rows.find((r) => r.outcome === o)?.n ?? 0;
  return { category, quotesSent: n('quote_sent'), won: n('won'), lost: n('lost'), acceptedRequests: n('accepted'), rejectedRequests: n('rejected'), sinceMonths: HISTORY_MONTHS };
}

export interface CaseForQualification {
  id: string;
  customerId: string | null;
  category: IntakeCategory;
  priority: Priority;
  fields: Fields;
  missing: NeedKey[];
  photos: number;
  documents: number;
  problem: string;
  nonBinding: boolean;
  possibleDuplicateOf: string | null;
}

export async function qualifyCase(db: Db, c: CaseForQualification, now = new Date()): Promise<{ qualification: Qualification; rank: number }> {
  const profile = await loadBusinessProfile(db);
  let won: number | null = null;
  if (c.customerId) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM quotes WHERE customer_id = $1 AND status = 'accepted'`, [c.customerId]);
    won = rows[0].n;
  }
  let dupRef: string | null = null;
  if (c.possibleDuplicateOf) {
    const { rows } = await db.query('SELECT reference FROM intake_cases WHERE id = $1', [c.possibleDuplicateOf]);
    dupRef = rows[0]?.reference ?? null;
  }
  const history = c.category === 'other' ? null : await loadCategoryHistory(db, c.category, now);
  const qualification = qualify({
    category: c.category, priority: c.priority, fields: c.fields, missing: c.missing, photos: c.photos, documents: c.documents,
    problem: c.problem, nonBinding: c.nonBinding, customerWonQuotes: won, possibleDuplicateOf: dupRef, profile, history,
  });
  return { qualification, rank: rankKey(c.priority, qualification) };
}

/** Bewertet einen gespeicherten Vorgang neu (nach Korrektur, neuen Angaben oder Profiländerung). */
export async function requalify(db: Db, caseId: string, now = new Date()): Promise<Qualification> {
  const { rows } = await db.query('SELECT * FROM intake_cases WHERE id = $1', [caseId]);
  const r = rows[0];
  if (!r) throw new Error('Vorgang nicht gefunden.');
  const ctx = r.context ?? {};
  const { qualification, rank } = await qualifyCase(db, {
    id: r.id, customerId: r.customer_id, category: r.category, priority: r.priority, fields: r.fields, missing: r.missing,
    photos: ctx.photos ?? 0, documents: ctx.documents ?? 0, problem: r.fields?.problem?.value ?? '', nonBinding: !!ctx.nonBinding,
    possibleDuplicateOf: r.possible_duplicate_of,
  }, now);
  await db.query('UPDATE intake_cases SET qualification = $2, score = $3, next_step = $4, rank_key = $5 WHERE id = $1',
    [caseId, JSON.stringify({ ...qualification, version: SCORE_VERSION, at: now.toISOString() }), qualification.score, qualification.nextStep, rank]);
  return qualification;
}

// ------------------------------------------------------------------ Ergebnisse

/**
 * Ergebnis erfassen. Annehmen/Ablehnen entscheidet der Inhaber (bzw. Admin). „Angebot versendet“,
 * „gewonnen“, „verloren“ kommen in der Regel aus den Angebotsdaten (syncQuoteOutcomes), können
 * aber auch von Hand erfasst werden. Idempotent: Jedes Ergebnis zählt je Vorgang nur einmal.
 */
export async function recordOutcome(
  db: Db, tenantId: string, userId: string | null, caseId: string, outcome: Outcome,
  opts: { note?: string | null; source?: 'user' | 'quote_record' } = {}, now = new Date(),
): Promise<boolean> {
  const source = opts.source ?? 'user';
  if (source === 'user') {
    if (!userId) throw new Error('Ergebnis ohne Nutzer.');
    const user = await loadUserRole(db, userId);
    assertCan(user.role, outcome === 'accepted' || outcome === 'rejected' ? 'opportunity.decide' : 'intake.manage');
  }
  const { rows } = await db.query('SELECT id, reference, qualification, status, decision FROM intake_cases WHERE id = $1', [caseId]);
  const c = rows[0];
  if (!c) throw new Error('Vorgang nicht gefunden.');
  if ((outcome === 'accepted' && c.decision === 'rejected') || (outcome === 'rejected' && c.decision === 'accepted')) {
    // Umentscheidung: altes Ergebnis entfernen, damit die Auswertung nur die gültige Entscheidung zählt.
    await db.query('DELETE FROM opportunity_outcomes WHERE case_id = $1 AND outcome = $2', [caseId, c.decision]);
  }
  const q = c.qualification ?? {};
  const criteria = { area: q.criteria?.area ?? 'unknown', serviceFit: q.criteria?.serviceFit ?? 'unknown', score: q.score ?? null, scoreVersion: q.version ?? null };
  const ins = await db.query(
    `INSERT INTO opportunity_outcomes (tenant_id, case_id, outcome, source, recorded_by, criteria, note, at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (case_id, outcome) DO NOTHING RETURNING id`,
    [tenantId, caseId, outcome, source, userId, JSON.stringify(criteria), opts.note ?? null, now],
  );
  if (!ins.rows[0]) return false;
  if (outcome === 'accepted' || outcome === 'rejected') {
    await db.query(
      `UPDATE intake_cases SET decision = $2, last_activity_at = $3,
              status = CASE WHEN $2 = 'rejected' THEN 'closed' WHEN status IN ('new', 'ready', 'waiting_for_customer') THEN 'in_progress' ELSE status END,
              closed_at = CASE WHEN $2 = 'rejected' THEN $3 ELSE closed_at END
        WHERE id = $1`,
      [caseId, outcome, now],
    );
  }
  if (outcome === 'won') await db.query(`UPDATE intake_cases SET status = 'converted', closed_at = $2 WHERE id = $1`, [caseId, now]);
  if (outcome === 'lost') await db.query(`UPDATE intake_cases SET status = 'closed', closed_at = $2 WHERE id = $1`, [caseId, now]);
  await audit(db, tenantId, {
    actorType: source === 'user' ? 'user' : 'agent', actorId: source === 'user' ? userId : 'intelligence', action: `opportunity.outcome.${outcome}`,
    entityType: 'intake_case', entityId: caseId, reasonCodes: [`OUTCOME_${outcome.toUpperCase()}`],
    explanation: `${c.reference}: ${OUTCOME_LABELS[outcome]}${opts.note ? `. Notiz: ${opts.note}` : ''}`,
    details: { criteria },
  });
  return true;
}

/**
 * Angebote mit Vorgängen verknüpfen und „Angebot versendet / gewonnen / verloren“ aus den Angebotsdaten übernehmen.
 * Verknüpft wird nur eindeutig: genau ein offener bzw. angenommener Vorgang dieses Kunden, Angebot nach Eingang
 * der Anfrage. Sonst Hinweis an den Inhaber statt Raten.
 */
export async function syncQuoteOutcomes(db: Db, tenantId: string, now = new Date()): Promise<{ linked: number; outcomes: number; ambiguous: number }> {
  let linked = 0, outcomes = 0, ambiguous = 0;
  const unlinked = await db.query(
    `SELECT q.id, q.customer_id, q.sent_at, q.title FROM quotes q
      WHERE NOT EXISTS (SELECT 1 FROM intake_cases c WHERE c.quote_id = q.id)
        AND EXISTS (SELECT 1 FROM intake_cases c WHERE c.customer_id = q.customer_id AND c.quote_id IS NULL
                      AND c.status NOT IN ('spam') AND c.first_received_at <= q.sent_at AND coalesce(c.decision, '') <> 'rejected')`,
  );
  for (const q of unlinked.rows) {
    const cands = await db.query(
      `SELECT id, reference FROM intake_cases WHERE customer_id = $1 AND quote_id IS NULL AND status NOT IN ('spam')
          AND first_received_at <= $2 AND coalesce(decision, '') <> 'rejected' AND (closed_at IS NULL OR closed_at >= $2)`,
      [q.customer_id, q.sent_at],
    );
    if (cands.rows.length === 1) {
      await db.query('UPDATE intake_cases SET quote_id = $2 WHERE id = $1', [cands.rows[0].id, q.id]);
      linked++;
      await audit(db, tenantId, { actorType: 'agent', actorId: 'intelligence', action: 'opportunity.quote_linked', entityType: 'intake_case', entityId: cands.rows[0].id,
        explanation: `Angebot „${q.title}“ dem Vorgang ${cands.rows[0].reference} zugeordnet (einziger offener Vorgang dieses Kunden).` });
    } else if (cands.rows.length > 1) {
      ambiguous++;
      await db.query(
        `INSERT INTO attention_items (tenant_id, quote_id, customer_id, kind, priority, explanation, dedupe_key)
         VALUES ($1, $2, $3, 'QUOTE_CASE_AMBIGUOUS', 'normal', $4, $5) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [tenantId, q.id, q.customer_id, `Angebot „${q.title}“ passt zu mehreren Anfragen (${cands.rows.map((r) => r.reference).join(', ')}). Bitte zuordnen.`, `quote-case:${q.id}`],
      );
    }
  }
  const linkedCases = await db.query(`SELECT c.id, q.status, q.sent_at FROM intake_cases c JOIN quotes q ON q.id = c.quote_id`);
  for (const r of linkedCases.rows) {
    if (await recordOutcome(db, tenantId, null, r.id, 'quote_sent', { source: 'quote_record' }, new Date(r.sent_at))) outcomes++;
    if (r.status === 'accepted' && await recordOutcome(db, tenantId, null, r.id, 'won', { source: 'quote_record' }, now)) outcomes++;
    if (r.status === 'declined' && await recordOutcome(db, tenantId, null, r.id, 'lost', { source: 'quote_record' }, now)) outcomes++;
  }
  return { linked, outcomes, ambiguous };
}

/** Manuelle Zuordnung durch Mitarbeiter (wenn mehrdeutig). */
export async function linkQuoteToCase(db: Db, tenantId: string, userId: string, caseId: string, quoteId: string, now = new Date()) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'intake.manage');
  await db.query('UPDATE intake_cases SET quote_id = $2 WHERE id = $1', [caseId, quoteId]);
  await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE dedupe_key = $1 AND status = 'open'`, [`quote-case:${quoteId}`, now]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'opportunity.quote_linked', entityType: 'intake_case', entityId: caseId, details: { quoteId } });
  await syncQuoteOutcomes(db, tenantId, now);
}

// ------------------------------------------------------------------ Lernen

async function outcomeRows(db: Db): Promise<OutcomeRow[]> {
  const { rows } = await db.query(
    `SELECT o.case_id, c.category, o.outcome, o.criteria, c.fields->'postal_code'->>'value' AS postal_code
       FROM opportunity_outcomes o JOIN intake_cases c ON c.id = o.case_id`,
  );
  return rows.map((r) => ({
    caseId: r.case_id, category: r.category, outcome: r.outcome, postalCode: r.postal_code,
    area: r.criteria?.area ?? 'unknown', serviceFit: r.criteria?.serviceFit ?? 'unknown',
  }));
}

/**
 * Wertet tatsächliche Ergebnisse aus. Schreibt die Zahlen als Erkenntnis (Beobachtung) ins Gedächtnis und
 * legt Vorschläge an, die erst nach Bestätigung durch den Inhaber wirken (`confirmOpportunityProposal`).
 */
export async function learnFromOutcomes(db: Db, tenantId: string, now = new Date()): Promise<{ stats: string; proposals: Proposal[]; proposalIds: string[] }> {
  const rows = await outcomeRows(db);
  const stats = categoryStats(rows);
  const summary = summarizeStats(stats);
  if (rows.length) {
    await remember(db, tenantId, 'system', {
      layer: 'learning', subjectType: 'tenant', subjectId: tenantId, key: 'insight.opportunity_outcomes', value: stats, summary, epistemic: 'observation',
      source: { kind: 'system_record', ref: 'opportunity_outcomes', at: now.toISOString(), agent: 'system' },
    }, now);
  }
  const profile = await loadBusinessProfile(db);
  const proposals = deriveProposals(rows, profile);
  const proposalIds: string[] = [];
  for (const p of proposals) {
    const res = await remember(db, tenantId, 'system', {
      layer: 'learning', subjectType: 'tenant', subjectId: tenantId, key: 'insight.opportunity_rule', value: p, summary: p.summary, epistemic: 'hypothesis',
      source: { kind: 'observed', ref: 'opportunity_outcomes', at: now.toISOString(), agent: 'system' },
    }, now);
    if (res.recordId && res.outcome.kind === 'create') {
      proposalIds.push(res.recordId);
      await db.query(
        `INSERT INTO attention_items (tenant_id, kind, priority, explanation, dedupe_key)
         VALUES ($1, 'OPPORTUNITY_PROPOSAL', 'normal', $2, $3) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
        [tenantId, `Vorschlag aus Ihren Ergebnissen: ${p.summary} Bestätigen oder verwerfen.`, `opportunity-proposal:${res.recordId}`],
      );
    }
  }
  return { stats: summary, proposals, proposalIds };
}

/** Inhaber bestätigt einen Vorschlag: erst dann ändert sich das Profil (und damit die Bewertung). */
export async function confirmOpportunityProposal(db: Db, tenantId: string, userId: string, recordId: string, now = new Date()): Promise<BusinessProfile> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'settings.update');
  const { rows } = await db.query(`SELECT * FROM memory_records WHERE id = $1 AND key = 'insight.opportunity_rule' AND status = 'proposed'`, [recordId]);
  const r = rows[0];
  if (!r) throw new Error('Vorschlag nicht gefunden oder bereits entschieden.');
  const p = r.value as Proposal;
  const profile = await loadBusinessProfile(db);
  const offered = profile.offeredCategories ?? CATEGORIES.filter((c) => c !== 'other');
  let next: Parameters<typeof setBusinessProfile>[3];
  if (p.kind === 'remove_category') next = { offeredCategories: offered.filter((c) => c !== p.category) };
  else if (p.kind === 'add_category') next = { offeredCategories: [...new Set([...offered, p.category])] };
  else next = { servicePostalPrefixes: [...new Set([...(profile.servicePostalPrefixes ?? []), p.prefix])] };
  const result = await setBusinessProfile(db, tenantId, userId, next, now);
  await db.query(`UPDATE memory_records SET status = 'active', confirmed = true, updated_at = $2 WHERE id = $1`, [recordId, now]);
  await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE dedupe_key = $1 AND status = 'open'`, [`opportunity-proposal:${recordId}`, now]);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'opportunity.proposal_confirmed', entityType: 'memory_record', entityId: recordId, explanation: p.summary });
  return result;
}

// ------------------------------------------------------------------ Dashboard

export interface OpportunityCard {
  caseId: string;
  reference: string;
  title: string;
  customer: { id: string; name: string | null } | null;
  intakeType: string;
  priority: string;
  status: string;
  score: number | null;
  maxAssessable: number | null;
  nextStep: string | null;
  nextStepReason: string | null;
  flags: string[];
  why: string | null;
  missing: string[];
  assignedTo: string | null;
  receivedAt: Date;
  lastActivityAt: Date;
}

export interface OpportunityDashboard {
  /** Notfälle und dringende Anfragen: sofort. */
  urgent: OpportunityCard[];
  /** Entscheidungen des Inhabers: annehmen/ablehnen, mögliche Dubletten, außerhalb des Spektrums. */
  decisionsNeeded: OpportunityCard[];
  /** Aussichtsreichste offene Chancen (nach Score), mit Begründung. */
  topOpportunities: OpportunityCard[];
  /** Wartet auf Angaben des Kunden. */
  waitingForCustomer: OpportunityCard[];
  /** Entwürfe an Kunden, die eine Freigabe brauchen. */
  repliesAwaitingApproval: Array<{ replyId: string; caseId: string; reference: string; kind: string; subject: string; commitments: string[] }>;
  /** Vorschläge aus Ergebnissen (nur nach Bestätigung wirksam). */
  proposals: Array<{ id: string; summary: string }>;
  /** Fehlerhafte Eingänge: nichts geht still verloren. */
  failedIntake: Array<{ id: string; channel: string; error: string | null; receivedAt: Date; attempts: number }>;
  /** Was im Profil fehlt, damit die Bewertung vollständig wird. */
  profileGaps: string[];
  /** Zahlen aus den eigenen Ergebnissen (Beobachtung, keine Vorhersage). */
  outcomes: string;
  generatedAt: Date;
}

function toCard(r: Row): OpportunityCard {
  const q = r.qualification ?? null;
  return {
    caseId: r.id, reference: r.reference, title: r.title,
    customer: r.customer_id ? { id: r.customer_id, name: r.customer_name ?? null } : null,
    intakeType: INTAKE_TYPE_LABELS[r.intake_type as IntakeType], priority: PRIORITY_LABELS[r.priority as Priority], status: r.status,
    score: r.score, maxAssessable: q?.maxAssessable ?? null,
    nextStep: r.next_step ? NEXT_STEP_LABELS[r.next_step as keyof typeof NEXT_STEP_LABELS] : null, nextStepReason: q?.nextStepReason ?? null,
    flags: (q?.flags ?? []).map((f: keyof typeof FLAG_LABELS) => FLAG_LABELS[f]), why: q?.priorityExplanation ?? null,
    missing: r.missing ?? [], assignedTo: r.assignee_name ?? null,
    receivedAt: new Date(r.first_received_at), lastActivityAt: new Date(r.last_activity_at),
  };
}

export async function getOpportunityDashboard(db: Db, userId: string, now = new Date()): Promise<OpportunityDashboard> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const { rows } = await db.query(
    `SELECT c.*, cu.name AS customer_name, coalesce(u.display_name, u.email) AS assignee_name
       FROM intake_cases c LEFT JOIN customers cu ON cu.id = c.customer_id LEFT JOIN users u ON u.id = c.assigned_to
      WHERE c.status IN ('new', 'ready', 'waiting_for_customer', 'in_progress')
      ORDER BY c.rank_key DESC, c.first_received_at`,
  );
  const cards = rows.map((r) => ({ r, card: toCard(r) }));
  const urgent = cards.filter(({ r }) => r.priority === 'emergency' || r.priority === 'urgent').map((x) => x.card);
  const isDecision = (r: Row) => !r.decision && r.priority !== 'emergency' && r.priority !== 'urgent'
    && r.status !== 'waiting_for_customer'
    && ((r.qualification?.flags ?? []).some((f: string) => f === 'out_of_scope' || f === 'possible_duplicate') || r.next_step === 'review');
  const decisionsNeeded = cards.filter(({ r }) => isDecision(r)).map((x) => x.card);
  const topOpportunities = cards
      .filter(({ r }) => (r.qualification?.flags ?? []).includes('promising') && r.status !== 'waiting_for_customer' && r.priority !== 'emergency' && r.priority !== 'urgent' && !isDecision(r))
    .sort((a, b) => (b.r.score ?? 0) - (a.r.score ?? 0)).slice(0, 10).map((x) => x.card);
  const waitingForCustomer = cards.filter(({ r }) => r.status === 'waiting_for_customer').map((x) => x.card);

  const replies = await db.query(
    `SELECT r.id, r.case_id, r.kind, r.subject, r.body_text, c.reference FROM intake_replies r JOIN intake_cases c ON c.id = r.case_id
      WHERE r.status = 'draft' ORDER BY r.created_at`,
  );
  const proposals = await db.query(`SELECT id, summary FROM memory_records WHERE key = 'insight.opportunity_rule' AND status = 'proposed' ORDER BY created_at`);
  const failed = await db.query(`SELECT id, channel, error, received_at, attempts FROM intake_inbox WHERE status = 'failed' ORDER BY received_at`);
  const profile = await loadBusinessProfile(db);
  const profileGaps: string[] = [];
  if (!profile.offeredCategories) profileGaps.push('Leistungsspektrum nicht hinterlegt: „Leistung passt“ wird nicht bewertet.');
  if (!profile.servicePostalPrefixes?.length) profileGaps.push('Tätigkeitsgebiet (PLZ) nicht hinterlegt: „Einsatzort im Gebiet“ wird nicht bewertet.');
  const outcomes = summarizeStats(categoryStats(await outcomeRows(db)));

  return {
    urgent, decisionsNeeded, topOpportunities, waitingForCustomer,
    repliesAwaitingApproval: replies.rows.map((r) => ({ replyId: r.id, caseId: r.case_id, reference: r.reference, kind: r.kind, subject: r.subject, commitments: findCommitments(r.body_text) })),
    proposals: proposals.rows, failedIntake: failed.rows.map((r) => ({ id: r.id, channel: r.channel, error: r.error, receivedAt: new Date(r.received_at), attempts: r.attempts })),
    profileGaps, outcomes, generatedAt: now,
  };
}
