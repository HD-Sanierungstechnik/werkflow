/**
 * Opportunity Radar: Wo besteht heute tatsächlich Handlungsbedarf?
 *
 * Jede Fundstelle stammt aus vorhandenen Daten (Nachrichten, Angebote, Entwürfe,
 * Aufgaben, bestätigtes Gedächtnis) und nennt ihre Quelle. Es gibt keine erzeugten
 * Verkaufschancen und keine Umsatzprognosen. Ein Geldbetrag erscheint nur, wenn er
 * tatsächlich im Angebot steht, und heißt dann „Angebotssumme“, nicht „erwarteter Umsatz“.
 */
import type { Db } from '../db/pool.js';
import { DAY_MS } from '../domain/text.js';
const INTAKE_CHANNEL_LABELS = { email: 'E-Mail', web_form: 'Website-Formular', whatsapp: 'WhatsApp', phone_note: 'Telefonnotiz' } as const;

export type OpportunityKind =
  | 'CUSTOMER_AWAITING_REPLY'
  | 'CONFIRM_OUTCOME'
  | 'FOLLOW_UP_READY'
  | 'FOLLOW_UP_SUGGESTED'
  | 'QUOTE_DECISION_NEEDED'
  | 'QUOTE_EXPIRING'
  | 'AGREED_CALLBACK_DUE'
  | 'MAINTENANCE_DUE'
  | 'TASK_OVERDUE'
  | 'QUOTE_NEEDS_REVIEW'
  | 'NEW_INQUIRY'
  | 'INQUIRY_DECISION';

export interface Opportunity {
  key: string; // stabil, z. B. für "erledigt"-Markierung oder Aufgabe aus dem Radar
  kind: OpportunityKind;
  title: string;
  description: string;
  customer: { id: string; name: string | null; email: string | null } | null;
  entity: { type: 'quote' | 'follow_up' | 'message' | 'task' | 'memory_record' | 'intake_case'; id: string };
  source: string; // woher die Information stammt
  at: Date; // Zeitpunkt des zugrunde liegenden Ereignisses
  /** 3 = heute erledigen, 2 = diese Woche, 1 = im Blick behalten */
  relevance: 1 | 2 | 3;
  /** Wie sicher die Fundstelle ist (0–1) und warum. */
  confidence: number;
  confidenceBasis: string;
  recommendedAction: string;
  value: { amountNetCents: number; label: string } | null;
}

function valueOf(amount: unknown): Opportunity['value'] {
  if (amount === null || amount === undefined) return null;
  return { amountNetCents: Number(amount), label: 'Angebotssumme netto laut Angebot (kein erwarteter Umsatz)' };
}

function cust(r: Record<string, unknown>): Opportunity['customer'] {
  return r.customer_id ? { id: r.customer_id as string, name: (r.customer_name as string) ?? null, email: (r.customer_email as string) ?? null } : null;
}

export async function scanOpportunities(db: Db, now = new Date()): Promise<Opportunity[]> {
  const out: Opportunity[] = [];

  // 1. Kunde hat zuletzt geschrieben und wartet auf Antwort des Betriebs.
  const waiting = await db.query(
    `WITH last_msg AS (
       SELECT DISTINCT ON (m.customer_id) m.*
         FROM messages m
        WHERE m.customer_id IS NOT NULL
          AND NOT (m.direction = 'inbound' AND coalesce(m.analysis->>'nature', 'human') <> 'human')
          AND NOT EXISTS (SELECT 1 FROM intake_case_messages cm WHERE cm.message_id = m.id)
        ORDER BY m.customer_id, m.sent_at DESC
     )
     SELECT l.id, l.subject, l.sent_at, l.analysis, l.customer_id, c.name AS customer_name, c.email AS customer_email,
            (SELECT q.id FROM quotes q WHERE q.customer_id = l.customer_id AND q.status = 'open' ORDER BY q.sent_at DESC LIMIT 1) AS quote_id
       FROM last_msg l JOIN customers c ON c.id = l.customer_id
      WHERE l.direction = 'inbound' AND c.do_not_contact = false AND l.sent_at < $1`,
    [new Date(now.getTime() - 2 * 60 * 60 * 1000)],
  );
  for (const r of waiting.rows) {
    const days = (now.getTime() - new Date(r.sent_at).getTime()) / DAY_MS;
    const intent = r.analysis?.intent as string | undefined;
    out.push({
      key: `awaiting:${r.id}`,
      kind: 'CUSTOMER_AWAITING_REPLY',
      title: `${r.customer_name ?? r.customer_email} wartet auf Antwort`,
      description: `Letzte Nachricht kam vom Kunden („${r.subject}“) und ist seit ${days < 1 ? 'heute' : `${Math.floor(days)} Tag(en)`} unbeantwortet.${intent ? ` Erkannt: ${INTENT_LABEL[intent] ?? intent}.` : ''}`,
      customer: cust(r),
      entity: { type: 'message', id: r.id },
      source: 'E-Mail-Verlauf',
      at: new Date(r.sent_at),
      relevance: days >= 1 || intent === 'accepted' || intent === 'question' ? 3 : 2,
      confidence: 0.9,
      confidenceBasis: 'Letzte Nachricht im Verlauf stammt nachweislich vom Kunden; Abwesenheitsnotizen sind ausgeschlossen.',
      recommendedAction: 'Persönlich antworten oder anrufen.',
      value: null,
    });
  }

  // 2. Kunde hat voraussichtlich zu- oder abgesagt: Status bestätigen.
  const outcome = await db.query(
    `SELECT q.*, c.name AS customer_name, c.email AS customer_email FROM quotes q JOIN customers c ON c.id = q.customer_id
      WHERE q.status = 'open' AND q.suggested_status IS NOT NULL`,
  );
  for (const r of outcome.rows) {
    const accepted = r.suggested_status === 'accepted';
    out.push({
      key: `outcome:${r.id}`, kind: 'CONFIRM_OUTCOME',
      title: accepted ? `Auftrag von ${r.customer_name ?? r.customer_email}?` : `Absage von ${r.customer_name ?? r.customer_email}?`,
      description: `Angebot ${r.quote_number ?? ''} „${r.title}“: Antwort oder Auftragsbestätigung deutet auf ${accepted ? 'Zusage' : 'Absage'} hin.`,
      customer: cust(r), entity: { type: 'quote', id: r.id }, source: 'Antwortanalyse', at: new Date(r.status_changed_at ?? r.created_at),
      relevance: accepted ? 3 : 2, confidence: 0.75,
      confidenceBasis: 'Regelbasierte Erkennung typischer Formulierungen; der Status wird erst durch Sie gesetzt.',
      recommendedAction: accepted ? 'Als gewonnen markieren und Termin vereinbaren.' : 'Als verloren markieren oder nachfragen.',
      value: valueOf(r.amount_net_cents),
    });
  }

  // 3. Fertige Entwürfe und Vorschläge zum Nachfassen.
  const drafts = await db.query(
    `SELECT f.id, f.step, f.created_at, q.id AS quote_id, q.title, q.quote_number, q.amount_net_cents, q.sent_at AS quote_sent_at,
            c.id AS customer_id, c.name AS customer_name, c.email AS customer_email
       FROM follow_ups f JOIN quotes q ON q.id = f.quote_id JOIN customers c ON c.id = q.customer_id
      WHERE f.status = 'draft'`,
  );
  for (const r of drafts.rows) {
    const days = Math.floor((now.getTime() - new Date(r.quote_sent_at).getTime()) / DAY_MS);
    out.push({
      key: `draft:${r.id}`, kind: 'FOLLOW_UP_READY',
      title: `Nachfassen bei ${r.customer_name ?? r.customer_email} bereit`,
      description: `Angebot ${r.quote_number ?? ''} „${r.title}“ seit ${days} Tagen ohne Rückmeldung. Entwurf für Schritt ${r.step} liegt bereit.`,
      customer: cust(r), entity: { type: 'follow_up', id: r.id }, source: 'Kontextprüfung Nachfassen', at: new Date(r.created_at),
      relevance: 2, confidence: 0.85, confidenceBasis: 'Kein Antwort im Verlauf, Wartezeit erreicht, keine Ausschlussgründe gefunden.',
      recommendedAction: 'Entwurf prüfen und freigeben.', value: valueOf(r.amount_net_cents),
    });
  }

  // 3b. Fällige Nachfassungen ohne Entwurf (z. B. in der Testphase „Nur beobachten“):
  //     zeigt, was WERKFLOW tun würde – erster sichtbarer Nutzen, ohne dass etwas passiert.
  const due = await db.query(
    `SELECT q.*, c.name AS customer_name, c.email AS customer_email FROM quotes q JOIN customers c ON c.id = q.customer_id
      WHERE q.status = 'open' AND q.last_decision->>'action' = 'create_follow_up'
        AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.quote_id = q.id AND f.status IN ('draft', 'approved', 'sending'))
        AND NOT EXISTS (SELECT 1 FROM attention_items a WHERE a.quote_id = q.id AND a.kind = 'FOLLOW_UP_SUGGESTED' AND a.status = 'open')`,
  );
  for (const r of due.rows) {
    out.push({
      key: `due:${r.id}`, kind: 'FOLLOW_UP_SUGGESTED',
      title: `Angebot an ${r.customer_name ?? r.customer_email} ohne Rückmeldung`,
      description: `${r.last_decision.explanation} In der aktuellen Automatik-Stufe bereitet WERKFLOW keinen Entwurf vor.`,
      customer: cust(r), entity: { type: 'quote', id: r.id }, source: 'Kontextprüfung Nachfassen', at: new Date(r.last_evaluated_at ?? r.sent_at),
      relevance: 2, confidence: 0.85, confidenceBasis: 'Keine Antwort im Verlauf, Wartezeit erreicht, keine Ausschlussgründe gefunden.',
      recommendedAction: 'Selbst nachfragen oder Automatik-Stufe „Entwürfe vorbereiten“ wählen.', value: valueOf(r.amount_net_cents),
    });
  }

  // 4. Offene Punkte aus der Handlungsbedarf-Liste, die eine Entscheidung brauchen.
  const items = await db.query(
    `SELECT a.*, q.title, q.quote_number, q.amount_net_cents, q.valid_until, c.name AS customer_name, c.email AS customer_email
       FROM attention_items a LEFT JOIN quotes q ON q.id = a.quote_id LEFT JOIN customers c ON c.id = a.customer_id
      WHERE a.status = 'open' AND a.kind IN ('STALE_QUOTE', 'QUOTE_EXPIRED', 'FOLLOW_UP_SUGGESTED', 'QUOTE_NEEDS_REVIEW', 'PREFERS_OTHER_CHANNEL', 'SUGGEST_CLOSE')`,
  );
  for (const r of items.rows) {
    const kind: OpportunityKind =
      r.kind === 'FOLLOW_UP_SUGGESTED' ? 'FOLLOW_UP_SUGGESTED' : r.kind === 'QUOTE_NEEDS_REVIEW' ? 'QUOTE_NEEDS_REVIEW' : 'QUOTE_DECISION_NEEDED';
    out.push({
      key: `attention:${r.id}`, kind,
      title: r.title ? `Angebot „${r.title}“` : 'Entscheidung nötig',
      description: r.explanation,
      customer: cust(r), entity: { type: 'quote', id: r.quote_id }, source: 'Kontextprüfung Nachfassen', at: new Date(r.created_at),
      relevance: kind === 'QUOTE_NEEDS_REVIEW' ? 1 : 2, confidence: kind === 'QUOTE_NEEDS_REVIEW' ? 0.5 : 0.8,
      confidenceBasis: kind === 'QUOTE_NEEDS_REVIEW' ? 'Angebotserkennung war nicht eindeutig.' : 'Regel der Kontextprüfung.',
      recommendedAction: RECOMMEND[r.kind] ?? 'Prüfen und entscheiden.', value: valueOf(r.amount_net_cents),
    });
  }

  // 5. Angebote, deren Gültigkeit in den nächsten 7 Tagen endet.
  const expiring = await db.query(
    `SELECT q.*, c.name AS customer_name, c.email AS customer_email FROM quotes q JOIN customers c ON c.id = q.customer_id
      WHERE q.status = 'open' AND q.valid_until BETWEEN $1 AND $2`,
    [now, new Date(now.getTime() + 7 * DAY_MS)],
  );
  for (const r of expiring.rows) {
    out.push({
      key: `expiring:${r.id}`, kind: 'QUOTE_EXPIRING', title: `Angebot „${r.title}“ läuft ab`,
      description: `Gültig bis ${new Date(r.valid_until).toLocaleDateString('de-DE')}.`, customer: cust(r), entity: { type: 'quote', id: r.id },
      source: 'Angebotsdaten', at: new Date(r.valid_until), relevance: 2, confidence: 1, confidenceBasis: 'Datum steht im Angebot.',
      recommendedAction: 'Kunden vor Ablauf kontaktieren oder Verlängerung anbieten.', value: valueOf(r.amount_net_cents),
    });
  }

  // 6. Vereinbarte Rückmeldungen und Wartungstermine aus dem (aktiven) Gedächtnis.
  const memory = await db.query(
    `SELECT m.*, coalesce(c.id, qc.id) AS customer_id, coalesce(c.name, qc.name) AS customer_name, coalesce(c.email, qc.email) AS customer_email
       FROM memory_records m
       LEFT JOIN customers c ON m.subject_type = 'customer' AND c.id = m.subject_id
       LEFT JOIN quotes q ON m.subject_type = 'quote' AND q.id = m.subject_id
       LEFT JOIN customers qc ON qc.id = q.customer_id
      WHERE m.status = 'active' AND m.key IN ('followup.no_contact_before', 'customer.maintenance_due')`,
  );
  for (const r of memory.rows) {
    const due = new Date(r.value as string);
    if (Number.isNaN(due.getTime())) continue;
    const isMaintenance = r.key === 'customer.maintenance_due';
    const windowStart = isMaintenance ? now.getTime() + 30 * DAY_MS : now.getTime();
    if (due.getTime() > windowStart || due.getTime() < now.getTime() - 60 * DAY_MS) continue;
    const src = (r.sources as Array<{ kind: string }>)[0]?.kind;
    out.push({
      key: `memory:${r.id}`, kind: isMaintenance ? 'MAINTENANCE_DUE' : 'AGREED_CALLBACK_DUE',
      title: isMaintenance ? `Wartung bei ${r.customer_name ?? r.customer_email} fällig` : `Vereinbarte Rückmeldung: ${r.customer_name ?? r.customer_email}`,
      description: `${r.summary} (fällig ${due.toLocaleDateString('de-DE')}).`,
      customer: r.customer_id ? { id: r.customer_id, name: r.customer_name, email: r.customer_email } : null,
      entity: { type: 'memory_record', id: r.id }, source: `Gedächtnis (${r.confirmed ? 'bestätigt' : SOURCE_LABEL[src ?? ''] ?? 'erfasst'})`,
      at: due, relevance: due.getTime() <= now.getTime() ? 3 : 2, confidence: Number(r.confidence),
      confidenceBasis: r.confirmed ? 'Vom Inhaber bestätigt.' : `Quelle: ${SOURCE_LABEL[src ?? ''] ?? 'unbekannt'}.`,
      recommendedAction: isMaintenance
        ? 'Kunden wegen Wartungstermin kontaktieren. Für Werbe-Mails Einwilligung prüfen; ein Anruf bei Bestandskunden ist meist der sichere Weg.'
        : 'Wie vereinbart beim Kunden melden.',
      value: null,
    });
  }

  // 7. Überfällige Aufgaben.
  const tasks = await db.query(
    `SELECT t.*, c.name AS customer_name, c.email AS customer_email FROM tasks t LEFT JOIN customers c ON c.id = t.customer_id
      WHERE t.status = 'open' AND t.due_at < $1`,
    [now],
  );
  for (const r of tasks.rows) {
    out.push({
      key: `task:${r.id}`, kind: 'TASK_OVERDUE', title: r.title, description: `Fällig seit ${new Date(r.due_at).toLocaleDateString('de-DE')}.`,
      customer: cust(r), entity: { type: 'task', id: r.id }, source: TASK_SOURCE[r.source] ?? r.source, at: new Date(r.due_at),
      relevance: 3, confidence: 1, confidenceBasis: 'Von Ihnen angelegte Aufgabe.', recommendedAction: 'Erledigen oder neu terminieren.', value: null,
    });
  }

  // 8. Anfragen aus dem Front Desk (Auftragskarten). Notfall/dringend = heute; Entscheidung nötig = heute.
  const inquiries = await db.query(
    `SELECT c.*, cu.name AS customer_name, cu.email AS customer_email FROM intake_cases c LEFT JOIN customers cu ON cu.id = c.customer_id
      WHERE c.status IN ('new', 'ready', 'in_progress') AND c.decision IS NULL`,
  );
  for (const r of inquiries.rows) {
    const q = r.qualification ?? {};
    const decision = (q.flags ?? []).some((f: string) => f === 'out_of_scope' || f === 'possible_duplicate');
    const hot = r.priority === 'emergency' || r.priority === 'urgent';
    out.push({
      key: `inquiry:${r.id}`, kind: decision ? 'INQUIRY_DECISION' : 'NEW_INQUIRY',
      title: `${r.priority === 'emergency' ? 'NOTFALL: ' : r.priority === 'urgent' ? 'Dringend: ' : ''}${r.title} (${r.reference})`,
      description: [q.priorityExplanation, q.nextStepReason].filter(Boolean).join(' '),
      customer: cust(r), entity: { type: 'intake_case', id: r.id }, source: `Anfrage über ${INTAKE_CHANNEL_LABELS[r.channel as keyof typeof INTAKE_CHANNEL_LABELS] ?? r.channel}`, at: new Date(r.first_received_at),
      relevance: hot || decision ? 3 : 2, confidence: 1, confidenceBasis: 'Eingegangene Anfrage; Bewertung nach festen, einsehbaren Kriterien.',
      recommendedAction: q.nextStep ? `Nächster Schritt: ${({ ask_clarification: 'Rückfrage stellen', prepare_site_visit: 'Besichtigung vorbereiten', review: 'Prüfen', prepare_quote: 'Angebot vorbereiten', decline_politely: 'Freundlich absagen' } as Record<string, string>)[q.nextStep] ?? q.nextStep}.` : 'Anfrage prüfen.',
      value: null,
    });
  }

  // Sortierung: Relevanz, dann älteste zuerst (am längsten liegengeblieben).
  return out.sort((a, b) => b.relevance - a.relevance || a.at.getTime() - b.at.getTime());
}

const INTENT_LABEL: Record<string, string> = {
  accepted: 'mögliche Zusage', declined: 'mögliche Absage', question: 'Rückfrage', price_objection: 'Einwand zum Preis',
  postponed: 'meldet sich später', complaint: 'Beschwerde', opt_out: 'Widerspruch', unknown: 'unklarer Inhalt',
};
const RECOMMEND: Record<string, string> = {
  STALE_QUOTE: 'Entscheiden, ob das alte Angebot reaktiviert oder geschlossen wird.',
  QUOTE_EXPIRED: 'Verlängern, neu kalkulieren oder schließen.',
  FOLLOW_UP_SUGGESTED: 'Beim Kunden nachfragen (Anruf oder Mail).',
  QUOTE_NEEDS_REVIEW: 'Bestätigen, ob es sich um ein Angebot handelt.',
  PREFERS_OTHER_CHANNEL: 'Kunden auf dem gewünschten Weg kontaktieren.',
  SUGGEST_CLOSE: 'Vorgang als verloren schließen oder ein letztes Mal anrufen.',
};
const SOURCE_LABEL: Record<string, string> = {
  owner_explicit: 'Ihre Angabe', customer_stated: 'Aussage des Kunden', system_record: 'Geschäftsdaten', observed: 'Beobachtung', inferred: 'Ableitung',
};
const TASK_SOURCE: Record<string, string> = { owner: 'Ihre Aufgabe', radar: 'Aus dem Radar', voice: 'Sprachbefehl', system: 'WERKFLOW' };
