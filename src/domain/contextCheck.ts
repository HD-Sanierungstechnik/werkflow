/**
 * Kontextprüfung: Darf und soll WERKFLOW bei diesem Angebot jetzt nachfassen?
 *
 * Das ist die wichtigste Sicherheitsfunktion des Revenue Agents. Sie ist bewusst
 * konservativ: Im Zweifel wird gewartet oder der Inhaber gefragt, nie einfach gesendet.
 * Jede Entscheidung trägt maschinenlesbare Gründe und eine deutsche Erklärung,
 * die so im Dashboard und im Aktivitätsprotokoll erscheint.
 */
import type { Customer, FollowUp, Message, Quote, RevenueSettings } from './types.js';
import { analyzeReply } from './replyAnalysis.js';
import { nextSendTime } from './calendar.js';
import { DAY_MS, normalizeEmail } from './text.js';

export type DecisionAction = 'create_follow_up' | 'wait' | 'escalate' | 'stop';

export type ReasonCode =
  | 'QUOTE_CLOSED'
  | 'CUSTOMER_OPTED_OUT'
  | 'MISSING_EMAIL'
  | 'COMPLAINT_IN_THREAD'
  | 'DELIVERY_FAILED'
  | 'CUSTOMER_AWAITING_REPLY'
  | 'CUSTOMER_HAS_RESPONDED'
  | 'FOLLOW_UP_PENDING'
  | 'LAST_FOLLOW_UP_FAILED'
  | 'OWNER_DECLINED_FOLLOW_UP'
  | 'MAX_FOLLOW_UPS_REACHED'
  | 'QUOTE_EXPIRED'
  | 'STALE_QUOTE'
  | 'NOT_DUE_YET'
  | 'DUE'
  // vom Revenue-Service ergänzt (Gedächtnis / Tarif):
  | 'NO_CONTACT_AGREED'
  | 'PREFERS_OTHER_CHANNEL'
  | 'PLAN_LIMIT_REACHED';

export interface Decision {
  action: DecisionAction;
  reasons: ReasonCode[];
  explanation: string;
  step: number | null;
  scheduledFor: Date | null;
  nextCheckAt: Date | null;
}

export interface FollowUpContext {
  quote: Quote;
  customer: Customer;
  /** Alle Nachrichten mit der Kundenadresse ab Versand des Angebots (inkl. Angebotsmail). */
  thread: Message[];
  followUps: FollowUp[];
  settings: RevenueSettings;
  now: Date;
}

/** Angebote, die beim ersten Kontakt schon älter sind, werden nie automatisch angeschrieben. */
export const STALE_QUOTE_DAYS = 90;

export function evaluateFollowUp(ctx: FollowUpContext): Decision {
  const { quote, customer, settings, now } = ctx;

  if (quote.status !== 'open') {
    return stop(['QUOTE_CLOSED'], `Angebot ist nicht mehr offen (Status: ${quote.status}).`);
  }
  if (customer.doNotContact) {
    return stop(['CUSTOMER_OPTED_OUT'], 'Der Kunde hat weiterer Kontaktaufnahme widersprochen.');
  }
  if (!customer.email) {
    return escalate(['MISSING_EMAIL'], 'Für diesen Kunden ist keine E-Mail-Adresse hinterlegt.');
  }

  const customerAddress = normalizeEmail(customer.email);
  const thread = [...ctx.thread]
    .filter((m) => m.sentAt.getTime() >= quote.sentAt.getTime() - 60_000)
    .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());

  // Kommunikation des Kunden bewerten (nur Nachrichten von seiner Adresse oder Bounces).
  let lastHumanInbound: Message | null = null;
  let lastOutbound: Message | null = null;
  let complaint = false;
  let bounceAfterLastOutbound = false;
  for (const m of thread) {
    if (m.direction === 'outbound') {
      lastOutbound = m;
      bounceAfterLastOutbound = false;
      continue;
    }
    const analysis = analyzeReply(m);
    if (analysis.nature === 'bounce') {
      bounceAfterLastOutbound = true;
      continue;
    }
    if (analysis.nature === 'auto_reply') continue;
    if (normalizeEmail(m.fromAddress) !== customerAddress) continue;
    lastHumanInbound = m;
    if (analysis.intent === 'complaint' || analysis.intent === 'opt_out') complaint = true;
  }

  if (complaint) {
    return escalate(
      ['COMPLAINT_IN_THREAD'],
      'Im Verlauf gibt es eine Beschwerde oder einen Widerspruch. Kein automatisches Nachfassen.',
    );
  }
  if (bounceAfterLastOutbound) {
    return escalate(['DELIVERY_FAILED'], 'Die letzte E-Mail an den Kunden war unzustellbar. Bitte Adresse prüfen.');
  }
  if (lastHumanInbound) {
    const customerSpokeLast = !lastOutbound || lastHumanInbound.sentAt.getTime() > lastOutbound.sentAt.getTime();
    if (customerSpokeLast) {
      return escalate(
        ['CUSTOMER_AWAITING_REPLY'],
        'Der Kunde hat geschrieben und noch keine Antwort erhalten. Hier ist der Betrieb am Zug.',
      );
    }
    return stop(
      ['CUSTOMER_HAS_RESPONDED'],
      'Der Kunde hat bereits reagiert und das Gespräch läuft persönlich weiter. Kein automatisches Nachfassen.',
    );
  }

  const active = ctx.followUps.filter((f) => ['draft', 'approved', 'sending'].includes(f.status));
  if (active.length > 0) {
    return wait(['FOLLOW_UP_PENDING'], 'Es gibt bereits eine vorbereitete Nachfass-Mail für dieses Angebot.', null);
  }

  const sorted = [...ctx.followUps].sort((a, b) => b.step - a.step);
  const latest = sorted[0];
  if (latest?.status === 'failed') {
    return escalate(['LAST_FOLLOW_UP_FAILED'], 'Der letzte Versand ist fehlgeschlagen. Bitte prüfen, bevor erneut gesendet wird.');
  }
  if (latest?.status === 'cancelled') {
    return stop(['OWNER_DECLINED_FOLLOW_UP'], 'Die letzte vorgeschlagene Nachfass-Mail wurde verworfen. Keine weiteren Vorschläge.');
  }

  const sentFollowUps = ctx.followUps.filter((f) => f.status === 'sent');
  const step = sentFollowUps.length + 1;
  const delayDays = settings.followUpDelaysDays[step - 1];
  if (delayDays === undefined) {
    return stop(
      ['MAX_FOLLOW_UPS_REACHED'],
      `Alle ${settings.followUpDelaysDays.length} Nachfass-Schritte sind erfolgt, ohne Rückmeldung. Vorschlag: Vorgang schließen.`,
    );
  }

  if (quote.validUntil && quote.validUntil.getTime() < now.getTime()) {
    return escalate(
      ['QUOTE_EXPIRED'],
      'Das Angebot ist abgelaufen. Bitte entscheiden, ob es verlängert oder neu kalkuliert werden soll.',
    );
  }

  if (sentFollowUps.length === 0 && now.getTime() - quote.sentAt.getTime() > STALE_QUOTE_DAYS * DAY_MS) {
    return escalate(
      ['STALE_QUOTE'],
      `Das Angebot ist älter als ${STALE_QUOTE_DAYS} Tage und wurde nie nachgefasst. Bitte entscheiden, ob es reaktiviert werden soll.`,
    );
  }

  const lastOutboundAt = Math.max(
    quote.sentAt.getTime(),
    lastOutbound?.sentAt.getTime() ?? 0,
    ...sentFollowUps.map((f) => f.sentAt?.getTime() ?? 0),
  );
  const lastAnyContactAt = Math.max(lastOutboundAt, ...thread.map((m) => m.sentAt.getTime()));
  const dueAt = new Date(
    Math.max(lastOutboundAt + delayDays * DAY_MS, lastAnyContactAt + settings.minDaysSinceAnyContact * DAY_MS),
  );

  if (now.getTime() < dueAt.getTime()) {
    return wait(
      ['NOT_DUE_YET'],
      `Nachfass-Schritt ${step} ist ab ${formatDate(dueAt, settings.sendWindow.timeZone)} fällig.`,
      dueAt,
    );
  }

  const scheduledFor = nextSendTime(now, settings.sendWindow);
  return {
    action: 'create_follow_up',
    reasons: ['DUE'],
    explanation: `Seit ${Math.floor((now.getTime() - lastOutboundAt) / DAY_MS)} Tagen keine Rückmeldung. Nachfass-Schritt ${step} wird vorbereitet.`,
    step,
    scheduledFor,
    nextCheckAt: null,
  };
}

function stop(reasons: ReasonCode[], explanation: string): Decision {
  return { action: 'stop', reasons, explanation, step: null, scheduledFor: null, nextCheckAt: null };
}
function escalate(reasons: ReasonCode[], explanation: string): Decision {
  return { action: 'escalate', reasons, explanation, step: null, scheduledFor: null, nextCheckAt: null };
}
function wait(reasons: ReasonCode[], explanation: string, nextCheckAt: Date | null): Decision {
  return { action: 'wait', reasons, explanation, step: null, scheduledFor: null, nextCheckAt };
}

function formatDate(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('de-DE', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
}
