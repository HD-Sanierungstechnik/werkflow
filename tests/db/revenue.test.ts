import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withTenant } from '../../src/db/pool.js';
import { ingestMessage, type IncomingMessage } from '../../src/services/ingestion.js';
import { approveFollowUp, cancelFollowUp, runRevenueCycle, setQuoteStatus } from '../../src/services/revenueEngine.js';
import { dispatchDueFollowUps, recoverStuckSends } from '../../src/services/outbox.js';
import { FakeMailbox, freshDb, pdf, seedTenant } from './helpers.js';

const DAY = 86_400_000;
const SENT = new Date('2026-03-02T09:00:00Z'); // Montag
const MONDAY_AFTER = new Date('2026-03-09T09:00:00Z'); // Montag, 10:00 Berliner Zeit
const FROM = 'info@huber-sanitaer.de';

let pool: pg.Pool;
let A: Awaited<ReturnType<typeof seedTenant>>;
let B: Awaited<ReturnType<typeof seedTenant>>;

beforeEach(async () => {
  if (pool) await pool.end();
  pool = await freshDb();
  A = await seedTenant(pool, 'Huber Sanitär');
  B = await seedTenant(pool, 'Meier Dachbau');
});
afterAll(async () => { await pool?.end(); });

const quoteMail = (p: Partial<IncomingMessage> = {}): IncomingMessage => ({
  direction: 'outbound', externalId: '<angebot-14@huber-sanitaer.de>', fromAddress: FROM, toAddresses: ['maria.schulz@example.de'],
  counterpartName: 'Maria Schulz', subject: 'Angebot AN-2026-014 Badsanierung',
  bodyText: 'Guten Tag Frau Schulz,\nanbei erhalten Sie unser Angebot für die Badsanierung.', sentAt: SENT,
  attachments: [pdf('Angebot_AN-2026-014.pdf')], ...p,
});
const tx = <T>(tenantId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, tenantId, fn);

async function setupDraft() {
  const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
  await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, MONDAY_AFTER));
  const f = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM follow_ups')).rows);
  return { quoteId: quoteId as string, followUp: f[0] };
}

describe('Mandantentrennung (Row-Level-Security)', () => {
  it('ein Betrieb sieht niemals Daten eines anderen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const seenByB = await tx(B.tenantId, async (db) => ({
      quotes: (await db.query('SELECT * FROM quotes')).rowCount,
      customers: (await db.query('SELECT * FROM customers')).rowCount,
      messages: (await db.query('SELECT * FROM messages')).rowCount,
      tenants: (await db.query('SELECT id FROM tenants')).rows.map((r) => r.id),
    }));
    expect(seenByB).toEqual({ quotes: 0, customers: 0, messages: 0, tenants: [B.tenantId] });
  });

  it('auch ein Zugriff über die ID eines fremden Datensatzes liefert nichts', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const r = await tx(B.tenantId, (db) => db.query('SELECT * FROM quotes WHERE id = $1', [quoteId]));
    expect(r.rowCount).toBe(0);
    const upd = await tx(B.tenantId, (db) => db.query(`UPDATE quotes SET status = 'declined' WHERE id = $1`, [quoteId]));
    expect(upd.rowCount).toBe(0);
  });

  it('Schreiben in einen fremden Mandanten wird von der Datenbank abgelehnt', async () => {
    await expect(tx(B.tenantId, (db) => db.query(`INSERT INTO customers (tenant_id, email) VALUES ($1, 'x@y.de')`, [A.tenantId]))).rejects.toThrow(
      /row-level security/,
    );
  });

  it('ohne gesetzten Mandanten ist nichts sichtbar', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const client = await pool.connect();
    try {
      await client.query('BEGIN; SET LOCAL ROLE werkflow_app');
      expect((await client.query('SELECT * FROM quotes')).rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('das Aktivitätsprotokoll ist unveränderlich', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await expect(tx(A.tenantId, (db) => db.query('UPDATE audit_events SET action = $1', ['x']))).rejects.toThrow(/permission denied/);
    await expect(tx(A.tenantId, (db) => db.query('DELETE FROM audit_events'))).rejects.toThrow(/permission denied/);
  });

  it('der Revenue-Zyklus eines Betriebs berührt keinen anderen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const r = await tx(B.tenantId, (db) => runRevenueCycle(db, B.tenantId, MONDAY_AFTER));
    expect(r.evaluated).toBe(0);
  });
});

describe('Erkennung offener Angebote im Postfach', () => {
  it('erkennt das Angebot, legt den Kunden an und protokolliert die Gründe', async () => {
    const r = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    expect(r.outcome).toBe('quote');
    const q = await tx(A.tenantId, async (db) => (await db.query('SELECT q.*, c.email, c.name FROM quotes q JOIN customers c ON c.id = q.customer_id')).rows[0]);
    expect(q).toMatchObject({ quote_number: 'AN-2026-014', status: 'open', email: 'maria.schulz@example.de', name: 'Maria Schulz', title: 'Badsanierung' });
    const audit = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM audit_events WHERE action = 'quote.detected'`)).rows[0]);
    expect(audit.explanation).toContain('PDF-Anhang');
  });

  it('verarbeitet dieselbe Mail bei erneuter Synchronisation nicht doppelt', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const again = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail({ externalId: 'ANGEBOT-14@huber-sanitaer.de' })));
    expect(again.duplicate).toBe(true);
    expect((await tx(A.tenantId, (db) => db.query('SELECT * FROM quotes'))).rowCount).toBe(1);
  });

  it('legt unsichere Fälle dem Inhaber vor und fasst bis zur Bestätigung nicht nach', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail({ subject: 'Unterlagen', attachments: [pdf('scan.pdf')], bodyText: 'anbei wie besprochen unser Angebot.' })));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, MONDAY_AFTER));
    const state = await tx(A.tenantId, async (db) => ({
      followUps: (await db.query('SELECT * FROM follow_ups')).rowCount,
      review: (await db.query(`SELECT * FROM attention_items WHERE kind = 'QUOTE_NEEDS_REVIEW'`)).rowCount,
    }));
    expect(state).toEqual({ followUps: 0, review: 1 });
  });

  it('eine verschickte Auftragsbestätigung stoppt das Nachfassen', async () => {
    await setupDraft();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail({
      externalId: 'ab-1@huber', subject: 'Auftragsbestätigung zu Angebot AN-2026-014', attachments: [pdf('AB.pdf')], sentAt: new Date(SENT.getTime() + 8 * DAY),
    })));
    const s = await tx(A.tenantId, async (db) => ({
      f: (await db.query('SELECT status, cancel_reason FROM follow_ups')).rows[0],
      q: (await db.query('SELECT suggested_status FROM quotes')).rows[0],
    }));
    expect(s.f).toEqual({ status: 'cancelled', cancel_reason: 'order_confirmation_sent' });
    expect(s.q.suggested_status).toBe('accepted');
  });
});

describe('Nachfassen ohne Doppelungen', () => {
  it('legt zur richtigen Zeit genau einen Entwurf an – auch bei wiederholten Läufen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const early = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, new Date(SENT.getTime() + 2 * DAY)));
    expect(early.draftsCreated).toBe(0);
    const first = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, MONDAY_AFTER));
    const second = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, MONDAY_AFTER));
    expect(first.draftsCreated).toBe(1);
    expect(second.draftsCreated).toBe(0);
    const f = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM follow_ups')).rows);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ status: 'draft', step: 1, auto_approved: false });
    expect(f[0].body_text).toContain('AN-2026-014');
  });

  it('die Datenbank selbst verhindert einen zweiten Follow-up für denselben Schritt', async () => {
    const { followUp } = await setupDraft();
    await expect(tx(A.tenantId, (db) => db.query(
      `INSERT INTO follow_ups (tenant_id, quote_id, step, status, subject, body_text, original_body_text, scheduled_for, outbound_message_id, decision)
       VALUES ($1, $2, 1, 'draft', 's', 'b', 'b', now(), 'other-id', '{}')`, [A.tenantId, followUp.quote_id]),
    )).rejects.toThrow(/duplicate key/);
  });

  it('nur berechtigte Rollen dürfen freigeben', async () => {
    const { followUp } = await setupDraft();
    await expect(tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.viewer, followUp.id))).rejects.toThrow(/keine Berechtigung/);
    await expect(tx(B.tenantId, (db) => approveFollowUp(db, B.tenantId, B.owner, followUp.id))).rejects.toThrow(/nicht gefunden/);
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.staff, followUp.id, undefined, MONDAY_AFTER));
  });

  it('versendet eine freigegebene Mail genau einmal – im bestehenden Mail-Verlauf', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    const box = new FakeMailbox();
    const r1 = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, MONDAY_AFTER);
    const r2 = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, MONDAY_AFTER);
    expect(r1.sent).toBe(1);
    expect(r2.sent).toBe(0);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toMatchObject({ to: ['maria.schulz@example.de'], inReplyTo: 'angebot-14@huber-sanitaer.de' });

    // Synchronisation des Gesendet-Ordners erzeugt kein "neues Angebot".
    const sync = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, {
      ...quoteMail(), externalId: box.sent[0]!.messageId, subject: box.sent[0]!.subject, bodyText: box.sent[0]!.bodyText, attachments: [],
    }));
    expect(sync.duplicate).toBe(true);
    expect((await tx(A.tenantId, (db) => db.query('SELECT * FROM quotes'))).rowCount).toBe(1);
  });

  it('parallele Versandprozesse senden trotzdem nur einmal', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    const box = new FakeMailbox();
    await Promise.all([1, 2, 3, 4].map(() => dispatchDueFollowUps(pool, A.tenantId, box, FROM, MONDAY_AFTER)));
    expect(box.sent).toHaveLength(1);
  });

  it('stoppt den Versand, wenn der Kunde nach der Freigabe geantwortet hat', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    // Antwort ohne Header-Bezug, die die Zuordnung nicht trifft, landet trotzdem im Verlauf des Kunden.
    await tx(A.tenantId, (db) => db.query(
      `INSERT INTO messages (tenant_id, customer_id, direction, external_id, from_address, subject, body_text, sent_at)
       SELECT $1, customer_id, 'inbound', 'r1@kunde', 'maria.schulz@example.de', 'Frage', 'Kann man auch später anfangen?', $2 FROM quotes`,
      [A.tenantId, new Date(MONDAY_AFTER.getTime() - 60_000)]));
    const box = new FakeMailbox();
    const r = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, MONDAY_AFTER);
    expect(r.cancelled).toBe(1);
    expect(box.sent).toHaveLength(0);
    const audit = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM audit_events WHERE action = 'followup.cancelled_before_send'`)).rows[0]);
    expect(audit.reason_codes).toEqual(['CUSTOMER_AWAITING_REPLY']);
  });

  it('sendet nicht außerhalb des Versandfensters, sondern verschiebt', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    const sundayNight = new Date('2026-03-15T21:00:00Z');
    const box = new FakeMailbox();
    const r = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, sundayNight);
    expect(r.rescheduled).toBe(1);
    expect(box.sent).toHaveLength(0);
  });

  it('wiederholt bei temporären Fehlern und übergibt nach 3 Versuchen an den Inhaber', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    const box = new FakeMailbox();
    box.failNext = 5;
    let t = MONDAY_AFTER.getTime();
    for (let i = 0; i < 3; i++) {
      await dispatchDueFollowUps(pool, A.tenantId, box, FROM, new Date(t));
      t += 3 * 60 * 60 * 1000;
    }
    const s = await tx(A.tenantId, async (db) => ({
      f: (await db.query('SELECT status, attempts FROM follow_ups')).rows[0],
      a: (await db.query(`SELECT * FROM attention_items WHERE kind = 'SEND_FAILED'`)).rowCount,
    }));
    expect(s).toEqual({ f: { status: 'failed', attempts: 3 }, a: 1 });
    expect(box.sent).toHaveLength(0);
  });

  it('sendet nach einem Verbindungsabbruch NACH dem Versand nicht erneut', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, followUp.id, undefined, MONDAY_AFTER));
    const box = new FakeMailbox();
    box.crashAfterSend = true;
    const r = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, MONDAY_AFTER);
    expect(r.sent).toBe(1);
    expect(box.sent).toHaveLength(1);
  });

  it('räumt nach einem Absturz im Versand auf, ohne doppelt zu senden', async () => {
    const { followUp } = await setupDraft();
    const box = new FakeMailbox();
    // Simulierter Absturz: Mail ist im Gesendet-Ordner, Status hängt auf "sending".
    await tx(A.tenantId, (db) => db.query(`UPDATE follow_ups SET status = 'sending', claimed_at = $2 WHERE id = $1`, [followUp.id, MONDAY_AFTER]));
    box.sent.push({ messageId: followUp.outbound_message_id, inReplyTo: null, references: [], from: FROM, to: [], subject: '', bodyText: '' });
    const later = new Date(MONDAY_AFTER.getTime() + 20 * 60 * 1000);
    expect(await recoverStuckSends(pool, A.tenantId, box, later)).toEqual({ recoveredSent: 1, requeued: 0 });
    const status = await tx(A.tenantId, async (db) => (await db.query('SELECT status FROM follow_ups')).rows[0].status);
    expect(status).toBe('sent');
    expect(box.sent).toHaveLength(1);
  });

  it('Tarif "Professional" mit aktivierter Automatik gibt Schritt 1 selbst frei – und dokumentiert es', async () => {
    const P = await seedTenant(pool, 'Profi GmbH', 'professional', { autoSendEnabled: true, autoSendSteps: [1] });
    await tx(P.tenantId, (db) => ingestMessage(db, P.tenantId, quoteMail()));
    await tx(P.tenantId, (db) => runRevenueCycle(db, P.tenantId, MONDAY_AFTER));
    const s = await tx(P.tenantId, async (db) => ({
      f: (await db.query('SELECT status, auto_approved FROM follow_ups')).rows[0],
      a: (await db.query(`SELECT reason_codes, explanation FROM audit_events WHERE action = 'followup.auto_approved'`)).rows[0],
    }));
    expect(s.f).toEqual({ status: 'approved', auto_approved: true });
    expect(s.a.reason_codes).toEqual(['DUE']);
    expect(s.a.explanation).toContain('Nachfass-Schritt 1 wird vorbereitet');
  });

  it('Inhaber verwirft einen Entwurf: kein erneuter Vorschlag', async () => {
    const { followUp } = await setupDraft();
    await tx(A.tenantId, (db) => cancelFollowUp(db, A.tenantId, A.owner, followUp.id, ['too_pushy']));
    const r = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, new Date(MONDAY_AFTER.getTime() + 14 * DAY)));
    expect(r.draftsCreated).toBe(0);
  });

  it('geschlossene Angebote werden nicht mehr angefasst', async () => {
    const { quoteId } = await setupDraft();
    await tx(A.tenantId, (db) => setQuoteStatus(db, A.tenantId, A.owner, quoteId, 'accepted'));
    const s = await tx(A.tenantId, async (db) => (await db.query('SELECT status FROM follow_ups')).rows[0].status);
    expect(s).toBe('cancelled');
  });
});

describe('Verarbeitung eingehender Antworten', () => {
  const answer = (bodyText: string, p: Partial<IncomingMessage> = {}): IncomingMessage => ({
    direction: 'inbound', externalId: `<antwort-${Math.random()}@example.de>`, inReplyTo: '<angebot-14@huber-sanitaer.de>',
    fromAddress: 'Maria Schulz <maria.schulz@example.de>', toAddresses: [FROM], subject: 'Re: Angebot AN-2026-014 Badsanierung',
    bodyText, sentAt: new Date(SENT.getTime() + 8 * DAY), ...p,
  });

  it('Zusage: Entwurf storniert, Status vorgeschlagen, Inhaber dringend informiert', async () => {
    await setupDraft();
    const r = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, answer('Wir nehmen Ihr Angebot an. Wann können Sie anfangen?')));
    expect(r.outcome).toBe('accepted');
    const s = await tx(A.tenantId, async (db) => ({
      f: (await db.query('SELECT status FROM follow_ups')).rows[0].status,
      q: (await db.query('SELECT status, suggested_status FROM quotes')).rows[0],
      a: (await db.query(`SELECT priority FROM attention_items WHERE kind = 'REPLY_ACCEPTED'`)).rows[0],
    }));
    expect(s).toEqual({ f: 'cancelled', q: { status: 'open', suggested_status: 'accepted' }, a: { priority: 'urgent' } });
  });

  it('Abwesenheitsnotiz ändert nichts', async () => {
    await setupDraft();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, answer('Ich bin im Urlaub.', { headers: { 'auto-submitted': 'auto-replied' } })));
    expect(await tx(A.tenantId, async (db) => (await db.query('SELECT status FROM follow_ups')).rows[0].status)).toBe('draft');
  });

  it('Widerspruch sperrt den Kunden für alle Angebote', async () => {
    await setupDraft();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, answer('Bitte schreiben Sie mir keine weiteren E-Mails.')));
    const c = await tx(A.tenantId, async (db) => (await db.query('SELECT do_not_contact FROM customers')).rows[0]);
    expect(c.do_not_contact).toBe(true);
    const r = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, new Date(SENT.getTime() + 40 * DAY)));
    expect(r.draftsCreated).toBe(0);
  });

  it('mehrdeutige Antworten werden nicht geraten, betroffene Angebote pausieren', async () => {
    await setupDraft();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail({
      externalId: 'angebot-15@huber', subject: 'Angebot AN-2026-015 Gäste-WC', attachments: [pdf('Angebot_AN-2026-015.pdf')],
    })));
    const r = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, answer('Kurze Frage dazu', { inReplyTo: null, subject: 'Frage' })));
    expect(r.outcome).toBe('unmatched_ambiguous');
    const s = await tx(A.tenantId, async (db) => ({
      f: (await db.query('SELECT status FROM follow_ups')).rows[0].status,
      a: (await db.query(`SELECT * FROM attention_items WHERE kind = 'AMBIGUOUS_REPLY'`)).rowCount,
    }));
    expect(s).toEqual({ f: 'cancelled', a: 1 });
  });

  it('Unzustellbarkeit wird dem richtigen Kunden zugeordnet', async () => {
    await setupDraft();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, {
      direction: 'inbound', externalId: 'bounce-1@mx', fromAddress: 'MAILER-DAEMON@mx.example.de', toAddresses: [FROM],
      subject: 'Undeliverable: Angebot', bodyText: 'Original-Message-ID: <angebot-14@huber-sanitaer.de>', references: ['<angebot-14@huber-sanitaer.de>'],
      sentAt: new Date(SENT.getTime() + 60_000),
    }));
    const r = await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, new Date(SENT.getTime() + 20 * DAY)));
    expect(r.draftsCreated).toBe(0);
    const kinds = await tx(A.tenantId, async (db) => (await db.query('SELECT kind FROM attention_items')).rows.map((x) => x.kind));
    expect(kinds).toContain('REPLY_BOUNCE');
  });
});
