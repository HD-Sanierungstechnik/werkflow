/**
 * Versand freigegebener Nachfass-Mails – genau einmal.
 *
 * Schutzmechanismen gegen Doppelversand und Fehlversand:
 *  1. Beanspruchen per bedingtem UPDATE (approved → sending): Nur ein Worker gewinnt.
 *  2. Kontextprüfung UNMITTELBAR vor dem Versand: Hat der Kunde inzwischen geantwortet,
 *     wird storniert statt gesendet.
 *  3. Deterministische Message-ID: Nach einem Absturz wird im Gesendet-Ordner geprüft,
 *     ob die Mail schon raus ist, bevor erneut gesendet wird.
 *  4. Begrenzte Wiederholungen mit wachsendem Abstand, danach Übergabe an den Inhaber.
 */
import type pg from 'pg';
import { withTenant } from '../db/pool.js';
import { isInSendWindow, nextSendTime } from '../domain/calendar.js';
import type { MailProvider } from '../integrations/mail.js';
import { audit, loadPlan, loadSettings, upsertAttention } from './records.js';
import { decideForQuote } from './revenueEngine.js';
import { maySendNow } from '../domain/autonomy.js';
import { getAutonomy } from './autonomy.js';

export const MAX_ATTEMPTS = 3;
export const STUCK_AFTER_MS = 10 * 60 * 1000;

export interface DispatchReport {
  sent: number;
  cancelled: number;
  rescheduled: number;
  failed: number;
  blockedByAutonomy: boolean;
}

export async function dispatchDueFollowUps(
  pool: pg.Pool,
  tenantId: string,
  provider: MailProvider,
  fromAddress: string,
  now = new Date(),
): Promise<DispatchReport> {
  const report: DispatchReport = { sent: 0, cancelled: 0, rescheduled: 0, failed: 0, blockedByAutonomy: false };
  // Pause-Schalter und Autonomiestufe gelten auch für bereits freigegebene Mails.
  const allowed = await withTenant(pool, tenantId, async (db) => maySendNow(await getAutonomy(db)));
  if (!allowed) return { ...report, blockedByAutonomy: true };
  const due = await withTenant(pool, tenantId, async (db) =>
    (await db.query(`SELECT id FROM follow_ups WHERE status = 'approved' AND scheduled_for <= $1 ORDER BY scheduled_for`, [now])).rows.map(
      (r) => r.id as string,
    ),
  );

  for (const id of due) {
    // Phase 1: beanspruchen und Kontext erneut prüfen (eine Transaktion).
    const claim = await withTenant(pool, tenantId, async (db) => {
      const { rows } = await db.query(
        `UPDATE follow_ups SET status = 'sending', claimed_at = $2, attempts = attempts + 1
          WHERE id = $1 AND status = 'approved' RETURNING *`,
        [id, now],
      );
      const f = rows[0];
      if (!f) return null; // anderer Worker war schneller oder Status hat sich geändert
      const settings = await loadSettings(db, tenantId);

      if (!isInSendWindow(now, settings.sendWindow)) {
        await db.query(`UPDATE follow_ups SET status = 'approved', attempts = attempts - 1, scheduled_for = $2 WHERE id = $1`, [
          id, nextSendTime(now, settings.sendWindow),
        ]);
        return { kind: 'rescheduled' as const };
      }

      const quoteRow = (await db.query('SELECT * FROM quotes WHERE id = $1', [f.quote_id])).rows[0];
      const plan = await loadPlan(db);
      const evaluation = await decideForQuote(db, tenantId, quoteRow, settings, plan, now, { excludeFollowUpId: id });
      const d = evaluation.decision;
      const stillValid = d.action === 'create_follow_up' || (d.action === 'wait' && d.reasons.includes('NOT_DUE_YET'));
      if (!stillValid) {
        await db.query(`UPDATE follow_ups SET status = 'cancelled', cancel_reason = $2, cancelled_at = $3 WHERE id = $1`, [id, `context_changed:${d.reasons.join(',')}`, now]);
        await audit(db, tenantId, {
          actorType: 'agent', actorId: 'revenue', action: 'followup.cancelled_before_send', entityType: 'follow_up', entityId: id,
          reasonCodes: d.reasons, explanation: `Versand gestoppt: ${d.explanation}`,
        });
        return { kind: 'cancelled' as const };
      }
      const source = (await db.query('SELECT external_id FROM messages WHERE id = $1', [quoteRow.source_message_id])).rows[0];
      return {
        kind: 'claimed' as const,
        mail: {
          messageId: f.outbound_message_id as string,
          inReplyTo: source?.external_id ?? null,
          references: source?.external_id ? [source.external_id as string] : [],
          from: fromAddress,
          to: [evaluation.customer.email as string],
          subject: f.subject as string,
          bodyText: f.body_text as string,
        },
        attempts: f.attempts as number,
        customerId: evaluation.customer.id,
        quoteId: f.quote_id as string,
      };
    });

    if (!claim) continue;
    if (claim.kind === 'rescheduled') { report.rescheduled++; continue; }
    if (claim.kind === 'cancelled') { report.cancelled++; continue; }

    // Phase 2: externer Versand außerhalb jeder Transaktion.
    // Bei Wiederholungen zuerst im Gesendet-Ordner nachsehen: Ein früherer Versuch kann
    // erfolgreich gewesen sein, obwohl die Bestätigung verloren ging.
    let error: string | null = null;
    const alreadySent = claim.attempts > 1 && (await provider.wasSent(claim.mail.messageId).catch(() => false));
    if (!alreadySent) {
      try {
        await provider.send(claim.mail);
      } catch (err) {
        error = (err as Error).message;
        // Fehlermeldung nach erfolgreichem Versand (z. B. Verbindungsabbruch): nicht erneut senden.
        if (await provider.wasSent(claim.mail.messageId).catch(() => false)) error = null;
      }
    }

    // Phase 3: Ergebnis festhalten.
    await withTenant(pool, tenantId, async (db) => {
      if (!error) {
        await markSent(db, tenantId, id, claim.mail, claim.customerId, now);
        report.sent++;
        return;
      }
      if (claim.attempts >= MAX_ATTEMPTS) {
        await db.query(`UPDATE follow_ups SET status = 'failed', last_error = $2 WHERE id = $1`, [id, error]);
        await upsertAttention(db, tenantId, {
          quoteId: claim.quoteId, customerId: claim.customerId, kind: 'SEND_FAILED', priority: 'normal',
          explanation: `Nachfass-Mail konnte nach ${MAX_ATTEMPTS} Versuchen nicht gesendet werden: ${error}`, dedupeKey: `send-failed:${id}`,
        });
        report.failed++;
      } else {
        const backoff = 15 * 60 * 1000 * 2 ** (claim.attempts - 1);
        await db.query(`UPDATE follow_ups SET status = 'approved', last_error = $2, scheduled_for = $3 WHERE id = $1`, [
          id, error, new Date(now.getTime() + backoff),
        ]);
        report.rescheduled++;
      }
      await audit(db, tenantId, {
        actorType: 'system', action: 'followup.send_error', entityType: 'follow_up', entityId: id, explanation: error,
        details: { attempt: claim.attempts },
      });
    });
  }
  return report;
}

async function markSent(
  db: import('../db/pool.js').Db,
  tenantId: string,
  followUpId: string,
  mail: { messageId: string; inReplyTo: string | null; references: string[]; from: string; to: string[]; subject: string; bodyText: string },
  customerId: string,
  now: Date,
) {
  await db.query(`UPDATE follow_ups SET status = 'sent', sent_at = $2, last_error = NULL WHERE id = $1`, [followUpId, now]);
  await db.query(
    `INSERT INTO messages (tenant_id, customer_id, direction, external_id, in_reply_to, "references", from_address, to_addresses, subject, body_text, sent_at)
     VALUES ($1,$2,'outbound',$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tenant_id, external_id) DO NOTHING`,
    [tenantId, customerId, mail.messageId, mail.inReplyTo, mail.references, mail.from, mail.to, mail.subject, mail.bodyText, now],
  );
  await audit(db, tenantId, {
    actorType: 'agent', actorId: 'revenue', action: 'followup.sent', entityType: 'follow_up', entityId: followUpId,
    details: { messageId: mail.messageId },
  });
}

/**
 * Aufräumen nach Absturz: Mails, die seit über 10 Minuten im Zustand "sending" hängen,
 * werden im Gesendet-Ordner gesucht. Gefunden → als gesendet markieren. Nicht gefunden →
 * zurück in die Warteschlange. So entsteht weder Verlust noch Doppelversand.
 */
export async function recoverStuckSends(pool: pg.Pool, tenantId: string, provider: MailProvider, now = new Date()): Promise<{ recoveredSent: number; requeued: number }> {
  const stuck = await withTenant(pool, tenantId, async (db) =>
    (await db.query(
      `SELECT f.*, q.customer_id, c.email FROM follow_ups f JOIN quotes q ON q.id = f.quote_id JOIN customers c ON c.id = q.customer_id
        WHERE f.status = 'sending' AND f.claimed_at < $1`,
      [new Date(now.getTime() - STUCK_AFTER_MS)],
    )).rows,
  );
  let recoveredSent = 0;
  let requeued = 0;
  for (const f of stuck) {
    const sent = await provider.wasSent(f.outbound_message_id);
    await withTenant(pool, tenantId, async (db) => {
      if (sent) {
        await markSent(db, tenantId, f.id, {
          messageId: f.outbound_message_id, inReplyTo: null, references: [], from: '', to: [f.email], subject: f.subject, bodyText: f.body_text,
        }, f.customer_id, now);
        recoveredSent++;
      } else {
        await db.query(`UPDATE follow_ups SET status = 'approved' WHERE id = $1 AND status = 'sending'`, [f.id]);
        requeued++;
      }
      await audit(db, tenantId, {
        actorType: 'system', action: sent ? 'followup.recovered_as_sent' : 'followup.requeued_after_crash', entityType: 'follow_up', entityId: f.id,
      });
    });
  }
  return { recoveredSent, requeued };
}
