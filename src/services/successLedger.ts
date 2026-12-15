/**
 * Erfolgskonto: Was hat WERKFLOW in einem Zeitraum nachweislich getan, und was ist daraus geworden?
 *
 * Drei strikt getrennte Kategorien:
 *  - gezählt:  Tatsachen aus dem Protokoll (z. B. 12 Nachfass-Mails versendet).
 *  - zugeordnet: Ergebnisse mit nachweisbarem zeitlichem Bezug zu einer WERKFLOW-Aktion
 *    (Antwort nach Nachfassung, Auftrag nach Nachfassung). Das ist ein Zusammenhang, kein Beweis,
 *    dass der Auftrag ohne WERKFLOW verloren gewesen wäre. So wird es auch angezeigt.
 *  - geschätzt: Zeitersparnis aus offen gelegten Annahmen, die der Betrieb anpassen kann.
 */
import type { Db } from '../db/pool.js';

export interface TimeAssumptions {
  /** Minuten, die das Schreiben einer Nachfass-Mail von Hand kostet (Angebot suchen, Text schreiben). */
  minutesPerFollowUpWritten: number;
  /** Minuten pro Woche und offenem Angebot, um im Postfach nachzusehen, ob sich etwas getan hat. */
  minutesPerOpenQuoteCheckPerWeek: number;
}

export const DEFAULT_TIME_ASSUMPTIONS: TimeAssumptions = { minutesPerFollowUpWritten: 6, minutesPerOpenQuoteCheckPerWeek: 1 };

export interface SuccessLedger {
  period: { from: Date; to: Date };
  counted: {
    quotesDetected: number;
    quotesMonitored: number;
    followUpsDrafted: number;
    followUpsSent: number;
    followUpsSentAutomatically: number;
    followUpsEditedByOwner: number;
    mailsStoppedBySafetyChecks: number;
    customerRepliesProcessed: number;
    customersWaitingDetected: number;
  };
  attributed: {
    repliesAfterFollowUp: number;
    quotesWonAfterFollowUp: number;
    /** Nur Summe der Angebote mit bekanntem Betrag. Umsatz, nicht Gewinn. */
    wonQuoteValueNetCents: number | null;
    wonQuotesWithUnknownValue: number;
    note: string;
  };
  estimated: {
    minutesSaved: number;
    assumptions: TimeAssumptions;
    note: string;
  };
}

export async function getSuccessLedger(db: Db, from: Date, to: Date, assumptions: TimeAssumptions = DEFAULT_TIME_ASSUMPTIONS): Promise<SuccessLedger> {
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, [from, to, ...params])).rows[0].n);

  // Alle Zählungen beruhen auf fachlichen Zeitpunkten (Versand des Angebots, Entwurf, Storno, Eingang
  // der Antwort), nicht auf dem Zeitpunkt, zu dem WERKFLOW die Daten importiert hat.
  const quotesDetected = await count(`SELECT count(*) n FROM quotes WHERE sent_at >= $1 AND sent_at < $2`);
  const quotesMonitored = await count(
    `SELECT count(*) n FROM quotes WHERE sent_at < $2 AND (status = 'open' OR status_changed_at >= $1)`,
  );
  const followUpsDrafted = await count(`SELECT count(*) n FROM follow_ups WHERE created_at >= $1 AND created_at < $2`);
  const followUpsSent = await count(`SELECT count(*) n FROM follow_ups WHERE status = 'sent' AND sent_at >= $1 AND sent_at < $2`);
  const followUpsSentAutomatically = await count(
    `SELECT count(*) n FROM follow_ups WHERE status = 'sent' AND auto_approved AND sent_at >= $1 AND sent_at < $2`,
  );
  const followUpsEditedByOwner = await count(
    `SELECT count(*) n FROM follow_ups WHERE approved_at >= $1 AND approved_at < $2 AND btrim(body_text) <> btrim(original_body_text)`,
  );
  // Vom Sicherheitscheck gestoppt: Die Lage hatte sich geändert (Kunde antwortete, widersprach, Adresse ungültig,
  // Auftrag bestätigt oder Kontextprüfung kurz vor dem Versand negativ). Vom Inhaber verworfene oder wegen
  // Abschluss erledigte Entwürfe zählen hier nicht.
  const mailsStoppedBySafetyChecks = await count(
    `SELECT count(*) n FROM follow_ups WHERE status = 'cancelled' AND cancelled_at >= $1 AND cancelled_at < $2
        AND (cancel_reason IN ('customer_replied', 'customer_opted_out', 'bounce', 'order_confirmation_sent')
             OR cancel_reason LIKE 'context_changed:%')`,
  );
  const customerRepliesProcessed = await count(
    `SELECT count(*) n FROM messages WHERE direction = 'inbound' AND analysis IS NOT NULL
        AND coalesce(analysis->>'nature', 'human') = 'human' AND sent_at >= $1 AND sent_at < $2`,
  );
  const customersWaitingDetected = await count(
    `SELECT count(*) n FROM attention_items WHERE created_at >= $1 AND created_at < $2 AND kind = 'CUSTOMER_AWAITING_REPLY'`,
  );

  // Antwort nach Nachfassung: echte Kundenantwort innerhalb von 14 Tagen nach einer gesendeten Nachfass-Mail.
  const repliesAfterFollowUp = await count(
    `SELECT count(DISTINCT f.id) n FROM follow_ups f JOIN quotes q ON q.id = f.quote_id
      WHERE f.status = 'sent' AND f.sent_at >= $1 AND f.sent_at < $2
        AND EXISTS (SELECT 1 FROM messages m WHERE m.customer_id = q.customer_id AND m.direction = 'inbound'
                     AND coalesce(m.analysis->>'nature', 'human') = 'human'
                     AND m.sent_at > f.sent_at AND m.sent_at <= f.sent_at + interval '14 days')`,
  );
  // Gewonnen nach Nachfassung: Angebot als gewonnen markiert, nachdem mindestens eine Nachfass-Mail gesendet wurde.
  const won = await db.query(
    `SELECT q.id, q.amount_net_cents FROM quotes q
      WHERE q.status = 'accepted' AND q.status_changed_at >= $1 AND q.status_changed_at < $2
        AND EXISTS (SELECT 1 FROM follow_ups f WHERE f.quote_id = q.id AND f.status = 'sent' AND f.sent_at < q.status_changed_at)`,
    [from, to],
  );
  const known = won.rows.filter((r) => r.amount_net_cents !== null);
  const wonValue = known.length ? known.reduce((s, r) => s + Number(r.amount_net_cents), 0) : null;

  const weeks = Math.max(0, (to.getTime() - from.getTime()) / (7 * 24 * 60 * 60 * 1000));
  const minutesSaved = Math.round(
    (followUpsSent - followUpsEditedByOwner * 0.5) * assumptions.minutesPerFollowUpWritten +
      quotesMonitored * weeks * assumptions.minutesPerOpenQuoteCheckPerWeek,
  );

  return {
    period: { from, to },
    counted: {
      quotesDetected, quotesMonitored, followUpsDrafted, followUpsSent, followUpsSentAutomatically, followUpsEditedByOwner,
      mailsStoppedBySafetyChecks, customerRepliesProcessed, customersWaitingDetected,
    },
    attributed: {
      repliesAfterFollowUp,
      quotesWonAfterFollowUp: won.rowCount ?? 0,
      wonQuoteValueNetCents: wonValue,
      wonQuotesWithUnknownValue: won.rows.length - known.length,
      note: 'Zeitlicher Zusammenhang mit einer WERKFLOW-Nachfassung. Ob der Auftrag ohne Nachfassen verloren gewesen wäre, lässt sich nicht beweisen. Beträge sind Angebotssummen (Umsatz netto), kein Gewinn.',
    },
    estimated: {
      minutesSaved: Math.max(0, minutesSaved),
      assumptions,
      note: 'Schätzung aus den genannten Annahmen, keine Messung. Bearbeitete Entwürfe zählen nur zur Hälfte.',
    },
  };
}
