/**
 * Morgen-Briefing („Heute“): die erste Ansicht beim Öffnen.
 *
 * Beantwortet in dieser Reihenfolge: Was muss ich heute entscheiden? Wer wartet auf mich?
 * Was hat WERKFLOW seit gestern getan? Wie steht der Betrieb? Alle Zahlen kommen aus
 * vorhandenen Daten; fehlt eine Datenquelle, wird das gesagt statt eine 0 zu zeigen.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { AUTONOMY_LABELS } from '../domain/autonomy.js';
import { DAY_MS } from '../domain/text.js';
import { getAutonomy } from './autonomy.js';
import { loadUserRole } from './records.js';
import { scanOpportunities, type Opportunity } from './radar.js';

export interface ActivityLine {
  at: Date;
  action: string;
  text: string;
  entity: { type: string; id: string | null };
  automatic: boolean;
}

export interface Briefing {
  generatedAt: Date;
  automation: { level: string; levelLabel: string; paused: boolean; pauseReason: string | null };
  /** Was heute eine Entscheidung braucht (Relevanz 3 zuerst). */
  decideToday: Opportunity[];
  thisWeek: Opportunity[];
  status: {
    openQuotes: number;
    openQuotesKnownValueNetCents: number | null;
    openQuotesWithUnknownValue: number;
    draftsAwaitingApproval: number;
    customersWaitingForReply: number;
    tasksOverdue: number;
    tasksDueToday: number;
    newCustomerMessagesLast24h: number;
  };
  sinceYesterday: {
    automatic: ActivityLine[];
    counts: Record<string, number>;
  };
  insights: Array<{ summary: string; epistemic: string; confirmed: boolean }>;
  /** Hinweise, was fehlt, damit das Briefing vollständig ist (z. B. kein Kalender verbunden). */
  dataGaps: string[];
}

const ACTION_TEXT: Record<string, string> = {
  'quote.detected': 'Angebot erkannt',
  'quote.needs_review': 'Mögliches Angebot zur Prüfung vorgelegt',
  'quote.order_confirmation_detected': 'Auftragsbestätigung erkannt',
  'followup.drafted': 'Nachfass-Entwurf vorbereitet',
  'followup.auto_approved': 'Nachfass-Mail automatisch freigegeben',
  'followup.sent': 'Nachfass-Mail versendet',
  'followup.cancelled_before_send': 'Versand gestoppt (Lage hatte sich geändert)',
  'reply.processed': 'Kundenantwort zugeordnet und ausgewertet',
  'reply.unmatched': 'Kundenantwort ohne eindeutige Zuordnung',
  'decision.escalate': 'Fall zur Entscheidung vorgelegt',
  'memory.create': 'Neues Wissen gespeichert',
  'memory.conflict': 'Widerspruch im Wissen erkannt',
  'memory.consolidate': 'Gedächtnis aufgeräumt',
};

export async function getBriefing(db: Db, userId: string, now = new Date()): Promise<Briefing> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');

  const autonomy = await getAutonomy(db);
  const radar = await scanOpportunities(db, now);
  const dayStart = new Date(now.getTime() - DAY_MS);

  const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
  const quotes = await one(
    `SELECT count(*)::int AS n, sum(amount_net_cents) AS known, count(*) FILTER (WHERE amount_net_cents IS NULL)::int AS unknown
       FROM quotes WHERE status = 'open' AND detection_verdict = 'quote'`,
  );
  const drafts = await one(`SELECT count(*)::int AS n FROM follow_ups WHERE status = 'draft'`);
  const overdue = await one(`SELECT count(*)::int AS n FROM tasks WHERE status = 'open' AND due_at < $1`, [now]);
  const today = await one(
    `SELECT count(*)::int AS n FROM tasks WHERE status = 'open' AND due_at >= $1 AND due_at < $2`,
    [now, new Date(now.getTime() + DAY_MS)],
  );
  const newMsgs = await one(
    `SELECT count(*)::int AS n FROM messages WHERE direction = 'inbound' AND sent_at >= $1
        AND coalesce(analysis->>'nature', 'human') = 'human'`,
    [dayStart],
  );

  const activity = await db.query(
    `SELECT at, action, entity_type, entity_id, actor_type, explanation FROM audit_events
      WHERE at >= $1 AND actor_type IN ('agent', 'system') ORDER BY at DESC LIMIT 200`,
    [dayStart],
  );
  const counts: Record<string, number> = {};
  const automatic: ActivityLine[] = [];
  for (const r of activity.rows) {
    const text = ACTION_TEXT[r.action];
    if (!text) continue;
    counts[text] = (counts[text] ?? 0) + 1;
    if (automatic.length < 20) {
      automatic.push({ at: new Date(r.at), action: r.action, text: r.explanation ? `${text}: ${r.explanation}` : text, entity: { type: r.entity_type, id: r.entity_id }, automatic: true });
    }
  }

  const insights = (
    await db.query(
      `SELECT summary, epistemic, confirmed FROM memory_records
        WHERE status IN ('active', 'proposed') AND layer = 'learning' ORDER BY updated_at DESC LIMIT 5`,
    )
  ).rows.map((r) => ({ summary: r.summary, epistemic: r.epistemic, confirmed: r.confirmed }));

  const dataGaps: string[] = [];
  const hasMail = await one(`SELECT count(*)::int AS n FROM messages`);
  if (hasMail.n === 0) dataGaps.push('Noch keine E-Mails synchronisiert: Postfach verbinden, damit Angebote und Anfragen erkannt werden.');
  dataGaps.push('Termine: kein Kalender verbunden (geplant).');

  return {
    generatedAt: now,
    automation: {
      level: autonomy.followUpLevel,
      levelLabel: AUTONOMY_LABELS[autonomy.followUpLevel],
      paused: autonomy.paused,
      pauseReason: autonomy.pauseReason,
    },
    decideToday: radar.filter((o) => o.relevance === 3),
    thisWeek: radar.filter((o) => o.relevance < 3),
    status: {
      openQuotes: quotes.n,
      openQuotesKnownValueNetCents: quotes.known === null ? null : Number(quotes.known),
      openQuotesWithUnknownValue: quotes.unknown,
      draftsAwaitingApproval: drafts.n,
      customersWaitingForReply: radar.filter((o) => o.kind === 'CUSTOMER_AWAITING_REPLY').length,
      tasksOverdue: overdue.n,
      tasksDueToday: today.n,
      newCustomerMessagesLast24h: newMsgs.n,
    },
    sinceYesterday: { automatic, counts },
    insights,
    dataGaps,
  };
}
