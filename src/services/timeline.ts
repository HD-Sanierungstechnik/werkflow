/**
 * Zeitachse und Beziehungen eines Kunden (Temporal + Relationship Memory).
 *
 * Wird aus den Vorgangsdaten abgeleitet statt doppelt gespeichert: Wann ging das Angebot
 * raus, wann wurde nachgefasst, wann hat der Kunde geantwortet, welche Vereinbarungen
 * gelten oder sind abgelaufen, welche Aufgaben hängen daran.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { loadUserRole } from './records.js';

export type TimelineKind =
  | 'quote_sent' | 'quote_status' | 'follow_up_drafted' | 'follow_up_sent' | 'follow_up_cancelled'
  | 'customer_message' | 'business_message' | 'agreement' | 'agreement_expired' | 'task' | 'memory';

export interface TimelineEvent {
  at: Date;
  kind: TimelineKind;
  text: string;
  quoteId: string | null;
  ref: { type: string; id: string };
}

export interface CustomerContext {
  customer: { id: string; name: string | null; email: string | null; doNotContact: boolean };
  relationships: {
    quotes: Array<{ id: string; title: string; quoteNumber: string | null; status: string }>;
    openTasks: number;
    memoryRecords: number;
  };
  timeline: TimelineEvent[];
}

export async function getCustomerContext(db: Db, userId: string, customerId: string, now = new Date()): Promise<CustomerContext> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const c = (await db.query('SELECT * FROM customers WHERE id = $1', [customerId])).rows[0];
  if (!c) throw new Error('Kunde nicht gefunden.');

  const events: TimelineEvent[] = [];
  const quotes = (await db.query('SELECT * FROM quotes WHERE customer_id = $1 ORDER BY sent_at', [customerId])).rows;
  for (const q of quotes) {
    events.push({ at: new Date(q.sent_at), kind: 'quote_sent', text: `Angebot ${q.quote_number ?? ''} „${q.title}“ verschickt`, quoteId: q.id, ref: { type: 'quote', id: q.id } });
    if (q.status !== 'open' && q.status_changed_at) {
      events.push({ at: new Date(q.status_changed_at), kind: 'quote_status', text: `Angebot „${q.title}“: ${STATUS[q.status] ?? q.status}`, quoteId: q.id, ref: { type: 'quote', id: q.id } });
    }
  }
  const fus = (await db.query(
    `SELECT f.* FROM follow_ups f JOIN quotes q ON q.id = f.quote_id WHERE q.customer_id = $1`, [customerId],
  )).rows;
  for (const f of fus) {
    events.push({ at: new Date(f.created_at), kind: 'follow_up_drafted', text: `Nachfass-Entwurf Schritt ${f.step}${f.auto_approved ? ' (automatisch freigegeben)' : ''}`, quoteId: f.quote_id, ref: { type: 'follow_up', id: f.id } });
    if (f.sent_at) events.push({ at: new Date(f.sent_at), kind: 'follow_up_sent', text: `Nachfass-Mail Schritt ${f.step} versendet`, quoteId: f.quote_id, ref: { type: 'follow_up', id: f.id } });
    if (f.status === 'cancelled') events.push({ at: new Date(f.approved_at ?? f.created_at), kind: 'follow_up_cancelled', text: `Nachfass-Mail Schritt ${f.step} nicht versendet (${CANCEL[f.cancel_reason] ?? f.cancel_reason})`, quoteId: f.quote_id, ref: { type: 'follow_up', id: f.id } });
  }
  const msgs = (await db.query(
    `SELECT id, direction, subject, sent_at, analysis FROM messages WHERE customer_id = $1 AND external_id NOT IN (SELECT outbound_message_id FROM follow_ups)`,
    [customerId],
  )).rows;
  for (const m of msgs) {
    if (m.direction === 'inbound' && m.analysis?.nature && m.analysis.nature !== 'human') continue;
    const intent = m.analysis?.intent ? ` – ${INTENT[m.analysis.intent] ?? m.analysis.intent}` : '';
    events.push({
      at: new Date(m.sent_at), kind: m.direction === 'inbound' ? 'customer_message' : 'business_message',
      text: `${m.direction === 'inbound' ? 'Kunde schrieb' : 'Betrieb schrieb'}: „${m.subject}“${intent}`, quoteId: null, ref: { type: 'message', id: m.id },
    });
  }
  const quoteIds = quotes.map((q) => q.id);
  const mem = (await db.query(
    `SELECT * FROM memory_records WHERE status IN ('active', 'expired')
        AND ((subject_type = 'customer' AND subject_id = $1) OR (subject_type = 'quote' AND subject_id = ANY($2::uuid[])))`,
    [customerId, quoteIds],
  )).rows;
  for (const r of mem) {
    const agreement = r.key === 'followup.no_contact_before' || r.key === 'customer.agreement';
    events.push({ at: new Date(r.created_at), kind: agreement ? 'agreement' : 'memory', text: r.summary, quoteId: r.subject_type === 'quote' ? r.subject_id : null, ref: { type: 'memory_record', id: r.id } });
    const end = r.valid_until ? new Date(r.valid_until) : r.key === 'followup.no_contact_before' ? new Date(r.value) : null;
    if (agreement && end && end <= now) {
      events.push({ at: end, kind: 'agreement_expired', text: `Vereinbarung abgelaufen: ${r.summary}`, quoteId: r.subject_type === 'quote' ? r.subject_id : null, ref: { type: 'memory_record', id: r.id } });
    }
  }
  const tasks = (await db.query('SELECT * FROM tasks WHERE customer_id = $1', [customerId])).rows;
  for (const t of tasks) {
    events.push({ at: new Date(t.created_at), kind: 'task', text: `Aufgabe: ${t.title}${t.status === 'done' ? ' (erledigt)' : ''}`, quoteId: t.quote_id, ref: { type: 'task', id: t.id } });
  }

  events.sort((a, b) => a.at.getTime() - b.at.getTime());
  return {
    customer: { id: c.id, name: c.name, email: c.email, doNotContact: c.do_not_contact },
    relationships: {
      quotes: quotes.map((q) => ({ id: q.id, title: q.title, quoteNumber: q.quote_number, status: q.status })),
      openTasks: tasks.filter((t) => t.status === 'open').length,
      memoryRecords: mem.filter((r) => r.status === 'active').length,
    },
    timeline: events,
  };
}

const STATUS: Record<string, string> = { accepted: 'gewonnen', declined: 'verloren', withdrawn: 'zurückgezogen', expired: 'abgelaufen' };
const CANCEL: Record<string, string> = {
  customer_replied: 'Kunde hatte geantwortet', customer_opted_out: 'Kunde widersprach', owner_rejected: 'von Ihnen verworfen',
  quote_closed: 'Angebot abgeschlossen', bounce: 'Adresse unzustellbar', order_confirmation_sent: 'Auftragsbestätigung verschickt',
};
const INTENT: Record<string, string> = {
  accepted: 'Zusage', declined: 'Absage', question: 'Rückfrage', price_objection: 'Preiseinwand', postponed: 'später',
  complaint: 'Beschwerde', opt_out: 'Widerspruch', unknown: 'Antwort',
};
