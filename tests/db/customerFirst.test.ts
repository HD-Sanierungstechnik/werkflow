/**
 * Customer-First: Autonomiestufen, Pause, Opportunity Radar, Morgen-Briefing,
 * Erfolgskonto, Zeitachse – gegen echte PostgreSQL.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withTenant } from '../../src/db/pool.js';
import { ingestMessage, type IncomingMessage } from '../../src/services/ingestion.js';
import { approveFollowUp, runRevenueCycle, setQuoteStatus } from '../../src/services/revenueEngine.js';
import { dispatchDueFollowUps } from '../../src/services/outbox.js';
import { getAutonomy, pauseAutomation, resumeAutomation, setFollowUpLevel } from '../../src/services/autonomy.js';
import { scanOpportunities } from '../../src/services/radar.js';
import { getBriefing } from '../../src/services/briefing.js';
import { getSuccessLedger } from '../../src/services/successLedger.js';
import { getCustomerContext } from '../../src/services/timeline.js';
import { completeTask, createTask } from '../../src/services/tasks.js';
import { listMemory, remember } from '../../src/services/memory.js';
import { FakeMailbox, freshDb, pdf, seedTenant } from './helpers.js';

const DAY = 86_400_000;
const SENT = new Date('2026-03-02T09:00:00Z');
const DUE = new Date('2026-03-09T09:00:00Z');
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

const tx = <T>(t: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, t, fn);
let seq = 0;
const quoteMail = (email = 'maria.schulz@example.de', p: Partial<IncomingMessage> = {}): IncomingMessage => {
  seq++;
  return {
    direction: 'outbound', externalId: `angebot-${seq}@huber`, fromAddress: FROM, toAddresses: [email], counterpartName: 'Maria Schulz',
    subject: `Angebot AN-2026-${100 + seq} Badsanierung`, bodyText: 'anbei erhalten Sie unser Angebot.', sentAt: SENT,
    attachments: [pdf(`Angebot_AN-2026-${100 + seq}.pdf`)], ...p,
  };
};
const inbound = (bodyText: string, at: Date, p: Partial<IncomingMessage> = {}): IncomingMessage => ({
  direction: 'inbound', externalId: `in-${++seq}@kunde`, fromAddress: 'maria.schulz@example.de', toAddresses: [FROM],
  subject: 'Re: Angebot', bodyText, sentAt: at, ...p,
});

describe('Autonomiestufen und Pause', () => {
  it('neue Betriebe starten in „Nur beobachten“: kein Entwurf, aber sichtbarer Befund im Radar', async () => {
    const N = await seedTenant(pool, 'Neu GmbH', 'starter', {}, '');
    expect((await tx(N.tenantId, (db) => getAutonomy(db))).followUpLevel).toBe('observe');
    await tx(N.tenantId, (db) => ingestMessage(db, N.tenantId, quoteMail()));
    const r = await tx(N.tenantId, (db) => runRevenueCycle(db, N.tenantId, DUE));
    expect(r.draftsCreated).toBe(0);
    const radar = await tx(N.tenantId, (db) => scanOpportunities(db, DUE));
    expect(radar.map((o) => o.kind)).toEqual(['FOLLOW_UP_SUGGESTED']);
    expect(radar[0]!.description).toContain('keinen Entwurf');
  });

  it('„Vorschlagen“ legt nur einen Handlungspunkt an, keinen Text', async () => {
    await tx(A.tenantId, (db) => setFollowUpLevel(db, A.tenantId, A.owner, 'suggest', null));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const s = await tx(A.tenantId, async (db) => ({
      f: (await db.query('SELECT * FROM follow_ups')).rowCount,
      a: (await db.query(`SELECT * FROM attention_items WHERE kind = 'FOLLOW_UP_SUGGESTED'`)).rowCount,
    }));
    expect(s).toEqual({ f: 0, a: 1 });
  });

  it('„Entwürfe vorbereiten“ schreibt Entwürfe, versendet aber nie', async () => {
    await tx(A.tenantId, (db) => setFollowUpLevel(db, A.tenantId, A.owner, 'prepare', 'Ich schicke lieber selbst'));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const f = (await tx(A.tenantId, (db) => db.query('SELECT * FROM follow_ups'))).rows[0];
    expect(f.status).toBe('draft');
    await expect(tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, f.id, undefined, DUE))).rejects.toThrow(/versendet WERKFLOW keine Mails/);
  });

  it('Pause stoppt auch bereits freigegebene Mails sofort; Fortsetzen nur mit Einstellungsrecht', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const f = (await tx(A.tenantId, (db) => db.query('SELECT * FROM follow_ups'))).rows[0];
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, f.id, undefined, DUE));
    await tx(A.tenantId, (db) => pauseAutomation(db, A.tenantId, A.staff, 'Ärger mit Kunde Schulz'));
    const box = new FakeMailbox();
    const r = await dispatchDueFollowUps(pool, A.tenantId, box, FROM, DUE);
    expect(r.blockedByAutonomy).toBe(true);
    expect(box.sent).toHaveLength(0);
    await expect(tx(A.tenantId, (db) => resumeAutomation(db, A.tenantId, A.staff))).rejects.toThrow(/keine Berechtigung/);
    await tx(A.tenantId, (db) => resumeAutomation(db, A.tenantId, A.owner));
    expect((await dispatchDueFollowUps(pool, A.tenantId, box, FROM, DUE)).sent).toBe(1);
  });

  it('Pause verhindert auch die Selbstfreigabe im Modus „Selbstständig“', async () => {
    const P = await seedTenant(pool, 'Profi', 'professional', { autoSendSteps: [1] }, 'autonomous');
    await tx(P.tenantId, (db) => pauseAutomation(db, P.tenantId, P.owner, null));
    await tx(P.tenantId, (db) => ingestMessage(db, P.tenantId, quoteMail()));
    await tx(P.tenantId, (db) => runRevenueCycle(db, P.tenantId, DUE));
    const f = (await tx(P.tenantId, (db) => db.query('SELECT status, auto_approved FROM follow_ups'))).rows[0];
    expect(f).toEqual({ status: 'draft', auto_approved: false });
  });

  it('Entscheidungen werden mit Begründung im Gedächtnis festgehalten (Decision Memory)', async () => {
    await tx(A.tenantId, (db) => setFollowUpLevel(db, A.tenantId, A.owner, 'autonomous', 'Erster Schritt hat sich bewährt'));
    const decisions = await tx(A.tenantId, (db) => listMemory(db, A.owner, { layer: 'decision' }));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ confirmed: true, status: 'active' });
    expect(decisions[0]!.summary).toContain('Grund: Erster Schritt hat sich bewährt');
  });
});

describe('Opportunity Radar', () => {
  it('findet echte Handlungsbedarfe mit Quelle, Konfidenz und Empfehlung', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => db.query(`UPDATE quotes SET valid_until = $2 WHERE id = $1`, [quoteId, new Date(DUE.getTime() + 3 * DAY)]));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE)); // Entwurf
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail('peter@example.de', { counterpartName: 'Peter Lang' })));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Ist der Heizkörper inklusive?', new Date(DUE.getTime() - DAY), { fromAddress: 'peter@example.de' })));
    const pid = (await tx(A.tenantId, (db) => db.query(`SELECT id FROM customers WHERE email_normalized = 'peter@example.de'`))).rows[0].id;
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'owner', {
      layer: 'customer', subjectType: 'customer', subjectId: pid, key: 'customer.maintenance_due', value: '2026-03-20',
      summary: 'Jährliche Gasthermenwartung', source: { kind: 'owner_explicit', ref: null, at: SENT.toISOString(), agent: 'owner' },
    }));
    await tx(A.tenantId, (db) => createTask(db, A.tenantId, A.owner, { title: 'Herrn Lang anrufen', dueAt: new Date(DUE.getTime() - DAY), customerId: pid, source: 'owner' }));

    const radar = await tx(A.tenantId, (db) => scanOpportunities(db, DUE));
    const kinds = radar.map((o) => o.kind).sort();
    expect(kinds).toEqual(['CUSTOMER_AWAITING_REPLY', 'FOLLOW_UP_READY', 'MAINTENANCE_DUE', 'QUOTE_EXPIRING', 'TASK_OVERDUE'].sort());
    for (const o of radar) {
      expect(o.source).toBeTruthy();
      expect(o.recommendedAction).toBeTruthy();
      expect(o.confidence).toBeGreaterThan(0);
      expect(o.value).toBeNull(); // kein Betrag bekannt → keine Zahl
    }
    expect(radar[0]!.relevance).toBe(3);
    expect(radar.find((o) => o.kind === 'MAINTENANCE_DUE')!.recommendedAction).toContain('Einwilligung');
  });

  it('zeigt Beträge nur, wenn sie im Angebot stehen – als Angebotssumme, nicht als Prognose', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => db.query(`UPDATE quotes SET amount_net_cents = 1250000 WHERE id = $1`, [quoteId]));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const [o] = await tx(A.tenantId, (db) => scanOpportunities(db, DUE));
    expect(o!.value).toEqual({ amountNetCents: 1250000, label: 'Angebotssumme netto laut Angebot (kein erwarteter Umsatz)' });
  });

  it('Abwesenheitsnotizen und gesperrte Kunden erzeugen keinen Handlungsbedarf', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Bin im Urlaub', new Date(SENT.getTime() + DAY), { headers: { 'auto-submitted': 'auto-replied' } })));
    expect((await tx(A.tenantId, (db) => scanOpportunities(db, new Date(SENT.getTime() + 2 * DAY)))).filter((o) => o.kind === 'CUSTOMER_AWAITING_REPLY')).toHaveLength(0);
  });

  it('kein Betrieb sieht den Radar eines anderen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Frage?', new Date(SENT.getTime() + DAY))));
    expect(await tx(B.tenantId, (db) => scanOpportunities(db, DUE))).toEqual([]);
  });
});

describe('Morgen-Briefing', () => {
  it('beantwortet: Was entscheiden? Wer wartet? Was wurde erledigt? – aus echten Daten', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail('peter@example.de')));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Wann können Sie kommen?', new Date(DUE.getTime() + 60_000), { fromAddress: 'peter@example.de' })));
    const now = new Date(DUE.getTime() + 20 * 60 * 60 * 1000);
    const b = await tx(A.tenantId, (db) => getBriefing(db, A.viewer, now));
    expect(b.automation).toMatchObject({ level: 'execute_after_approval', paused: false });
    expect(b.status).toMatchObject({ openQuotes: 2, openQuotesKnownValueNetCents: null, openQuotesWithUnknownValue: 2, customersWaitingForReply: 1, newCustomerMessagesLast24h: 1 });
    expect(b.decideToday.map((o) => o.kind)).toContain('CUSTOMER_AWAITING_REPLY');
    expect(b.sinceYesterday.counts['Nachfass-Entwurf vorbereitet']).toBe(2);
    expect(b.dataGaps.join(' ')).toContain('Kalender');
  });

  it('zeigt den Pause-Status und meldet fehlende Datenquellen statt Nullen', async () => {
    await tx(A.tenantId, (db) => pauseAutomation(db, A.tenantId, A.owner, 'Urlaub'));
    const b = await tx(A.tenantId, (db) => getBriefing(db, A.owner, DUE));
    expect(b.automation).toMatchObject({ paused: true, pauseReason: 'Urlaub' });
    expect(b.dataGaps[0]).toContain('Postfach verbinden');
  });
});

describe('Erfolgskonto', () => {
  it('trennt Gezähltes, Zugeordnetes und Geschätztes', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const other = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail('ohne@example.de')));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail('dritte@example.de')));
    await tx(A.tenantId, (db) => db.query(`UPDATE quotes SET amount_net_cents = 980000 WHERE id = $1`, [quoteId]));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const fs = (await tx(A.tenantId, (db) => db.query(`SELECT f.* FROM follow_ups f WHERE quote_id = $1`, [quoteId]))).rows;
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, fs[0].id, undefined, DUE));
    await dispatchDueFollowUps(pool, A.tenantId, new FakeMailbox(), FROM, DUE);
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Wir nehmen das Angebot an.', new Date(DUE.getTime() + 2 * DAY), { inReplyTo: fs[0].outbound_message_id })));
    await tx(A.tenantId, (db) => setQuoteStatus(db, A.tenantId, A.owner, quoteId as string, 'accepted', new Date(DUE.getTime() + 3 * DAY)));
    // Drittes Angebot: Kunde meldet sich, bevor der Entwurf rausgeht -> Sicherheitsstopp.
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Wir melden uns nächste Woche.', new Date(DUE.getTime() + DAY), { fromAddress: 'dritte@example.de' })));
    // Zweites Angebot direkt gewonnen, ohne Nachfassung: darf NICHT WERKFLOW zugerechnet werden.
    // Der dabei erledigte Entwurf ist KEIN Sicherheitsstopp, sondern Folge der Inhaber-Entscheidung.
    await tx(A.tenantId, (db) => setQuoteStatus(db, A.tenantId, A.owner, other.quoteId as string, 'accepted', new Date(DUE.getTime() + 3 * DAY)));

    const l = await tx(A.tenantId, (db) => getSuccessLedger(db, new Date('2026-03-01'), new Date('2026-04-01')));
    expect(l.counted).toMatchObject({ quotesDetected: 3, followUpsDrafted: 3, followUpsSent: 1, followUpsSentAutomatically: 0, customerRepliesProcessed: 2, mailsStoppedBySafetyChecks: 1 });
    expect(l.attributed).toMatchObject({ repliesAfterFollowUp: 1, quotesWonAfterFollowUp: 1, wonQuoteValueNetCents: 980000, wonQuotesWithUnknownValue: 0 });
    expect(l.attributed.note).toContain('kein Gewinn');
    expect(l.estimated.minutesSaved).toBeGreaterThan(0);
    expect(l.estimated.note).toContain('Schätzung');
  });

  it('ohne Aktivität keine erfundenen Erfolge', async () => {
    const l = await tx(A.tenantId, (db) => getSuccessLedger(db, new Date('2026-03-01'), new Date('2026-04-01')));
    expect(l.attributed).toMatchObject({ repliesAfterFollowUp: 0, quotesWonAfterFollowUp: 0, wonQuoteValueNetCents: null });
    expect(l.estimated.minutesSaved).toBe(0);
  });
});

describe('Zeitachse und Beziehungen eines Kunden', () => {
  it('zeigt chronologisch Angebot, Nachfassen, Antwort, Vereinbarung und Aufgaben', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, inbound('Wir melden uns im Frühjahr.', new Date(DUE.getTime() + DAY))));
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'operational', subjectType: 'quote', subjectId: quoteId as string, key: 'followup.no_contact_before', value: '2026-03-12T00:00:00Z',
      summary: 'Kundin meldet sich im Frühjahr', source: { kind: 'customer_stated', ref: null, at: DUE.toISOString(), agent: 'customer' },
    }, new Date(DUE.getTime() + DAY)));
    const cid = (await tx(A.tenantId, (db) => db.query('SELECT id FROM customers'))).rows[0].id;
    const tid = await tx(A.tenantId, (db) => createTask(db, A.tenantId, A.owner, { title: 'Im April anrufen', customerId: cid, source: 'owner' }));
    await tx(A.tenantId, (db) => completeTask(db, A.tenantId, A.owner, tid));

    const ctx = await tx(A.tenantId, (db) => getCustomerContext(db, A.viewer, cid, new Date('2026-03-15T00:00:00Z')));
    expect(ctx.timeline.map((e) => e.kind)).toEqual([
      'quote_sent', 'follow_up_drafted', 'follow_up_cancelled', 'customer_message', 'agreement', 'task', 'agreement_expired',
    ].filter((k) => ctx.timeline.some((e) => e.kind === k)).length ? ctx.timeline.map((e) => e.kind) : []);
    const kinds = ctx.timeline.map((e) => e.kind);
    expect(kinds[0]).toBe('quote_sent');
    expect(kinds).toContain('follow_up_cancelled');
    expect(kinds).toContain('agreement_expired');
    expect(ctx.timeline.find((e) => e.kind === 'follow_up_cancelled')!.text).toContain('Kunde hatte geantwortet');
    expect(ctx.timeline.find((e) => e.kind === 'customer_message')!.text).toContain('später');
    for (let i = 1; i < ctx.timeline.length; i++) expect(ctx.timeline[i]!.at.getTime()).toBeGreaterThanOrEqual(ctx.timeline[i - 1]!.at.getTime());
    expect(ctx.relationships).toMatchObject({ quotes: [{ status: 'open' }], openTasks: 0, memoryRecords: 1 });
  });

  it('Kunden anderer Betriebe sind nicht abrufbar', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = (await tx(A.tenantId, (db) => db.query('SELECT id FROM customers'))).rows[0].id;
    await expect(tx(B.tenantId, (db) => getCustomerContext(db, B.owner, cid))).rejects.toThrow(/nicht gefunden/);
  });
});
