/**
 * Abnahmetests WERKFLOW FRONT DESK + OPPORTUNITY INTELLIGENCE gegen echte PostgreSQL und echten HTTP-Server.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { withTenant } from '../../src/db/pool.js';
import { ingestMessage, type IncomingMessage } from '../../src/services/ingestion.js';
import {
  approveIntakeReply, correctField, dispatchIntakeReplies, getCase, recordPhoneNote, receiveInquiry, retryFailedIntake, setCaseStatus, setRouting,
  type Notifier,
} from '../../src/services/frontDesk.js';
import { setIntakeLevel, pauseAutomation } from '../../src/services/autonomy.js';
import {
  confirmOpportunityProposal, getOpportunityDashboard, learnFromOutcomes, recordOutcome, setBusinessProfile, syncQuoteOutcomes,
} from '../../src/services/opportunity.js';
import { setQuoteStatus } from '../../src/services/revenueEngine.js';
import { createWebForm, connectWhatsApp } from '../../src/services/channels.js';
import { createServer } from '../../src/http/server.js';
import { listExceptions } from '../../src/services/discovery.js';
import { scanOpportunities } from '../../src/services/radar.js';
import { keyRingFromEnv } from '../../src/security/secrets.js';
import type { WhatsAppSender } from '../../src/integrations/whatsapp.js';
import { FakeMailbox, freshDb, pdf, seedTenant } from './helpers.js';

const NOW = new Date('2026-12-16T09:00:00Z'); // Mittwoch, Heizperiode
const H = 3_600_000;
const DAY = 24 * H;
const FROM = 'info@huber-shk.de';

let pool: pg.Pool;
let A: Awaited<ReturnType<typeof seedTenant>>;
let B: Awaited<ReturnType<typeof seedTenant>>;
const tx = <T>(tenantId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, tenantId, fn);

beforeEach(async () => {
  if (pool) await pool.end();
  pool = await freshDb();
  A = await seedTenant(pool, 'Huber SHK');
  B = await seedTenant(pool, 'Meier Bad');
});
afterAll(async () => { await pool?.end(); });

const mail = (p: Partial<IncomingMessage> = {}): IncomingMessage => ({
  direction: 'inbound', externalId: '<anfrage-1@example.de>', fromAddress: 'maria.schulz@example.de', toAddresses: [FROM],
  counterpartName: 'Maria Schulz', subject: 'Heizung ausgefallen',
  bodyText: 'Guten Tag,\nunsere Heizung ist seit heute Morgen ausgefallen, die Vaillant Therme zeigt F28.\nLindenstraße 12, 80331 München\nTel. 0170 1234567\n\nViele Grüße\nMaria Schulz',
  sentAt: NOW, ...p,
});
const cases = (tenantId: string) => tx(tenantId, async (db) => (await db.query('SELECT * FROM intake_cases ORDER BY first_received_at')).rows);

describe('1. E-Mail-Anfrage wird zur Auftragskarte', () => {
  it('Kunde, Angaben mit Quellen, Priorität, Zuständigkeit, Protokoll; in „Nur beobachten“ keine Antwort an den Kunden', async () => {
    const res = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail(), { now: NOW }));
    expect(res.outcome).toBe('intake_new');
    const [c] = await cases(A.tenantId);
    expect(c).toMatchObject({ reference: 'FD-2026-0001', category: 'heating_failure', priority: 'urgent', intake_type: 'urgent', assigned_to: A.owner, channel: 'email' });
    expect(c.priority_reasons).toContain('Heizungsausfall in der Heizperiode');
    expect(c.fields.street).toMatchObject({ value: 'Lindenstraße 12', source: { kind: 'customer_stated' } });
    expect(c.fields.email).toMatchObject({ value: 'maria.schulz@example.de', source: { kind: 'sender_header' } });
    expect(c.fields.heating_system.value).toMatch(/vaillant/i);
    expect(c.missing).toEqual([]);
    const detail = await tx(A.tenantId, (db) => getCase(db, A.staff, c.id));
    expect(detail.messages).toHaveLength(1);
    expect(detail.history.map((h: { action: string }) => h.action)).toEqual(expect.arrayContaining(['intake.case_created', 'intake.assigned']));
    expect(detail.replies).toHaveLength(0); // Stufe „Nur beobachten“
    const notes = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM notifications')).rows);
    expect(notes).toHaveLength(1); // dringend → Inhaber benachrichtigt
    expect(notes[0].text).toMatch(/Dringend: Heizungsausfall – München \(FD-2026-0001\)/);
  });

  it('Rundmails, alte Mails (Erstimport) und Korrespondenz werden keine Vorgänge', async () => {
    await tx(A.tenantId, async (db) => {
      await ingestMessage(db, A.tenantId, mail({ externalId: '<nl@x.de>', headers: { 'list-unsubscribe': '<mailto:x>' } }), { now: NOW });
      await ingestMessage(db, A.tenantId, mail({ externalId: '<old@x.de>', sentAt: new Date(NOW.getTime() - 60 * DAY) }), { now: NOW });
      await ingestMessage(db, A.tenantId, { ...mail({ externalId: '<out-1@huber-shk.de>', direction: 'outbound', fromAddress: FROM, toAddresses: ['lieferant@grosshandel.de'], subject: 'Bestellung', bodyText: 'Bitte liefern.' }) }, { now: NOW });
      await ingestMessage(db, A.tenantId, mail({ externalId: '<re-1@grosshandel.de>', fromAddress: 'lieferant@grosshandel.de', inReplyTo: '<out-1@huber-shk.de>', subject: 'Re: Bestellung', bodyText: 'Die Heizung ist kaputt? Ware kommt morgen.' }), { now: NOW });
      await ingestMessage(db, A.tenantId, mail({ externalId: '<hi@x.de>', subject: 'Hallo', bodyText: 'Schöne Feiertage!' }), { now: NOW });
    });
    expect(await cases(A.tenantId)).toHaveLength(0);
  });
});

describe('2. Notfall: Sicherheitshinweis, Benachrichtigung, Versand genau einmal', () => {
  it('Gasgeruch per Formular in Stufe „Selbstständig“', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'autonomous', 'Test'));
    const notifier: Notifier & { sent: string[] } = { channel: 'sms-test', sent: [], async notify(_to, text) { this.sent.push(text); } };
    const r = await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, {
      channel: 'web_form', externalId: 'sub-gas-1', receivedAt: NOW, text: 'Im Keller riecht es stark nach Gas!',
      form: { name: 'Kim Meyer', email: 'kim@example.de', service: 'heating_maintenance' },
    }, { notifier }, NOW));
    expect(r.status).toBe('processed');
    const [c] = await cases(A.tenantId);
    expect(c).toMatchObject({ category: 'gas_smell', priority: 'emergency', intake_type: 'emergency' });
    expect(c.missing).toEqual(['phone', 'address']);
    expect(notifier.sent).toHaveLength(1);
    const replies = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM intake_replies')).rows);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ kind: 'safety', status: 'approved', auto_approved: true, channel: 'email' });
    expect(replies[0].body_text).toContain('112');

    const box = new FakeMailbox();
    const rep1 = await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, NOW);
    const rep2 = await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, NOW);
    expect(rep1.sent).toBe(1);
    expect(rep2.sent).toBe(0);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]!.messageId).toMatch(/^wf-intake-.*-safety-1@werkflow\.app$/);
    // Nach dem Sicherheitshinweis wird bei weiter fehlenden Angaben eine Rückfrage vorbereitet – erst bei der nächsten Nachricht.
  });

  it('Pause stoppt auch bereits freigegebene Antworten', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'autonomous', null));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'sub-leak', receivedAt: NOW, text: 'Rohrbruch im Bad, Wasser läuft!', form: { email: 'x@example.de' } }, {}, NOW));
    await tx(A.tenantId, (db) => pauseAutomation(db, A.tenantId, A.staff, 'Urlaub'));
    const box = new FakeMailbox();
    const rep = await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, NOW);
    expect(rep.blockedByAutonomy).toBe(true);
    expect(box.sent).toHaveLength(0);
  });
});

describe('3. Fehlende Angaben: gezielte Rückfrage, Antwort des Kunden ergänzt den Vorgang', () => {
  it('Rückfrage als Entwurf (Stufe „Entwürfe“), Kundenantwort füllt Lücken, Vorgang wird vollständig', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'execute_after_approval', null));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({
      externalId: '<bad-1@example.de>', fromAddress: 'paul@example.de', counterpartName: 'Paul Wagner', subject: 'Badsanierung',
      bodyText: 'Hallo, wir möchten unser Bad sanieren lassen. Ahornweg 3, 80995 München. Viele Grüße Paul Wagner',
    }), { now: NOW }));
    let [c] = await cases(A.tenantId);
    expect(c.missing).toEqual(['size', 'photos', 'timeframe']);
    expect(c.status).toBe('waiting_for_customer');
    const [draft] = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM intake_replies')).rows);
    expect(draft).toMatchObject({ kind: 'clarification', status: 'draft', channel: 'email' });
    expect(draft.questions).toHaveLength(3);
    expect(draft.body_text).toContain('Einsatzort: Ahornweg 3, 80995 München');
    expect(draft.body_text).not.toMatch(/Adresse des Einsatzorts/);

    await tx(A.tenantId, (db) => approveIntakeReply(db, A.tenantId, A.staff, draft.id));
    const box = new FakeMailbox();
    await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, new Date(NOW.getTime() + H));
    expect(box.sent[0]!.inReplyTo).toBe('bad-1@example.de');

    const res = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({
      externalId: '<bad-2@example.de>', fromAddress: 'paul@example.de', subject: 'Re: Ihre Anfrage', inReplyTo: `<${box.sent[0]!.messageId}>`,
      bodyText: 'Das Bad hat ca. 7 m², fertig sein sollte es bis Ende März. Fotos anbei.\n\n> Ursprüngliche Nachricht', sentAt: new Date(NOW.getTime() + DAY),
      attachments: [{ filename: 'bad.jpg', mimeType: 'image/jpeg', content: new Uint8Array([1, 2, 3]) }],
    }), { now: new Date(NOW.getTime() + DAY) }));
    expect(res.outcome).toBe('intake_append');
    [c] = await cases(A.tenantId);
    expect(await cases(A.tenantId)).toHaveLength(1);
    expect(c.missing).toEqual([]);
    expect(c.status).toBe('ready');
    expect(c.fields.size.value).toBe('7 m²');
    expect(c.fields.timeframe.value).toMatch(/ende märz/i);
    const files = await tx(A.tenantId, async (db) => (await db.query('SELECT filename, size_bytes, retention_until FROM intake_files')).rows);
    expect(files).toMatchObject([{ filename: 'bad.jpg', size_bytes: 3 }]);
  });

  it('nicht endlos nachfragen: nach zwei Rückfragen übernimmt ein Mensch', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'autonomous', null));
    const box = new FakeMailbox();
    let t = NOW.getTime();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: '<v-0@x.de>', fromAddress: 'v@example.de', subject: 'Verstopfung', bodyText: 'Abfluss verstopft, bitte Hilfe.' }), { now: NOW }));
    for (let i = 1; i <= 3; i++) {
      await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, new Date(t + H));
      t += DAY;
      await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: `<v-${i}@x.de>`, fromAddress: 'v@example.de', subject: 'Re', inReplyTo: `<${box.sent.at(-1)!.messageId}>`, bodyText: 'Ja, bitte kommen.', sentAt: new Date(t) }), { now: new Date(t) }));
    }
    expect(box.sent.filter((m) => /clarification/.test(m.messageId))).toHaveLength(2);
    const ex = await tx(A.tenantId, async (db) => (await db.query(`SELECT kind FROM attention_items WHERE kind = 'INTAKE_NEEDS_CALL'`)).rows);
    expect(ex).toHaveLength(1);
  });
});

describe('4. Keine doppelten Vorgänge', () => {
  it('Formular doppelt abgeschickt, Mail doppelt geliefert, Nachtrag des Kunden → ein Vorgang', async () => {
    const form = { channel: 'web_form' as const, receivedAt: NOW, text: 'Unsere Gastherme braucht eine Wartung, Buderus, Baujahr 2015.', form: { name: 'Eva Roth', email: 'eva@example.de', street: 'Eichenweg 4', postal_code: '81241', city: 'München' } };
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { ...form, externalId: 'sub-1' }, {}, NOW));
    const again = await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { ...form, externalId: 'sub-1' }, {}, NOW));
    expect(again.status).toBe('duplicate_delivery');
    const second = await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { ...form, externalId: 'sub-2', receivedAt: new Date(NOW.getTime() + 60_000) }, {}, NOW));
    expect(second.decision).toBe('duplicate');
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: '<e-1@x.de>', fromAddress: 'eva@example.de', subject: 'Nachtrag', bodyText: 'Noch eine Info: am liebsten vormittags.' }), { now: NOW }));
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: '<e-1@x.de>', fromAddress: 'eva@example.de', subject: 'Nachtrag', bodyText: 'Noch eine Info: am liebsten vormittags.' }), { now: NOW }));
    const all = await cases(A.tenantId);
    expect(all).toHaveLength(1);
    expect(all[0].fields.timeframe.value).toBe('vormittags');
    const inbox = await tx(A.tenantId, async (db) => (await db.query('SELECT count(*)::int AS n FROM intake_inbox')).rows[0].n);
    expect(inbox).toBe(3);
  });

  it('gleiche Adresse, anderer Absender: mögliche Doppelanfrage wird markiert, nicht zusammengeführt', async () => {
    const t = 'Heizung ausgefallen, Viessmann. Birkenweg 7, 80331 München.';
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'email', externalId: 'm1', receivedAt: NOW, text: t, sender: { email: 'mieter@example.de' } }, {}, NOW));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'email', externalId: 'm2', receivedAt: new Date(NOW.getTime() + H), text: 'Bei unserem Mieter im Birkenweg 7, 80331 München ist die Heizung ausgefallen. Kessel von Viessmann.', sender: { email: 'vermieter@example.de' } }, {}, NOW));
    const all = await cases(A.tenantId);
    expect(all).toHaveLength(2);
    expect(all[1].possible_duplicate_of).toBe(all[0].id);
    expect(all[1].qualification.flags).toContain('possible_duplicate');
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.map((e) => e.kind)).toContain('INTAKE_POSSIBLE_DUPLICATE');
  });
});

describe('5. Fehlerhafte Daten und Integrationen werden sichtbar', () => {
  it('Anfrage ohne Inhalt: gesichert, als Fehler sichtbar, nach Korrektur erneut verarbeitbar', async () => {
    const r = await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'whatsapp', externalId: 'wamid.leer', receivedAt: NOW, text: '   ', sender: { phone: '+4915112345678' } }, {}, NOW));
    expect(r.status).toBe('failed');
    expect(await cases(A.tenantId)).toHaveLength(0);
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.find((e) => e.kind === 'INTAKE_PROCESSING_FAILED')?.explanation).toMatch(/gesichert/);
    const dash = await tx(A.tenantId, (db) => getOpportunityDashboard(db, A.owner, NOW));
    expect(dash.failedIntake).toHaveLength(1);
    // Inhalt nachträglich verfügbar (z. B. Medien nachgeladen) → erneute Verarbeitung.
    await pool.query(`UPDATE intake_inbox SET payload = jsonb_set(payload, '{text}', '"Heizung kaputt, Wohnung kalt."')`);
    const retry = await tx(A.tenantId, (db) => retryFailedIntake(db, A.tenantId, A.staff, {}, NOW));
    expect(retry[0]!.status).toBe('processed');
    expect((await tx(A.tenantId, (db) => listExceptions(db, A.owner))).map((e) => e.kind)).not.toContain('INTAKE_PROCESSING_FAILED');
  });

  it('Benachrichtigung schlägt fehl: Meldung bleibt in WERKFLOW, Fehler im Exception Center', async () => {
    const broken: Notifier = { channel: 'sms', async notify() { throw new Error('SMS-Gateway 503'); } };
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'email', externalId: 'n1', receivedAt: NOW, text: 'Rohrbruch, Wasser läuft in den Keller!', sender: { email: 'n@example.de' } }, { notifier: broken }, NOW));
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.find((e) => e.kind === 'NOTIFICATION_FAILED')?.explanation).toMatch(/SMS-Gateway 503/);
    const notes = await tx(A.tenantId, async (db) => (await db.query('SELECT delivered_via FROM notifications')).rows);
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((n) => n.delivered_via.length === 0)).toBe(true);
  });

  it('Kein Versandweg verbunden: Antwort scheitert sichtbar statt still', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'autonomous', null));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 's', receivedAt: NOW, text: 'Abfluss in der Küche verstopft.', form: { email: 'k@example.de', street: 'Weg 1', postal_code: '80331' } }, {}, NOW));
    const rep = await dispatchIntakeReplies(pool, A.tenantId, {}, NOW);
    expect(rep.skippedNoProvider).toBe(1);
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.map((e) => e.kind)).toContain('INTAKE_REPLY_FAILED');
  });
});

describe('6. Keine verbindlichen Preis- oder Terminzusagen ohne Freigabe', () => {
  it('Bearbeiteter Entwurf mit Preis/Termin braucht ausdrückliche Bestätigung und wird protokolliert', async () => {
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'prepare', null));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'w', receivedAt: NOW, text: 'Bitte Wartung unserer Gastherme, Vaillant.', form: { email: 'w@example.de', street: 'Weg 2', postal_code: '80331', city: 'München' } }, {}, NOW));
    const [r] = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM intake_replies')).rows);
    expect(r.kind).toBe('acknowledgement');
    const edited = `${r.body_text}\nDie Wartung kostet pauschal 149 €, wir kommen am 18.12. um 9 Uhr.`;
    await expect(tx(A.tenantId, (db) => approveIntakeReply(db, A.tenantId, A.staff, r.id, { bodyText: edited }))).rejects.toThrow(/mögliche Zusage/);
    const ok = await tx(A.tenantId, (db) => approveIntakeReply(db, A.tenantId, A.staff, r.id, { bodyText: edited, confirmCommitments: true }));
    expect(ok.commitments).toEqual(expect.arrayContaining(['Geldbetrag', 'Datum', 'Uhrzeit']));
    const log = await tx(A.tenantId, async (db) => (await db.query(`SELECT reason_codes FROM audit_events WHERE action = 'intake.reply_approved'`)).rows);
    expect(log[0].reason_codes).toContain('COMMITMENT_CONFIRMED_BY_USER');
  });
});

describe('7. Telefonnotiz, bestehende Kunden, Mandantentrennung', () => {
  it('Telefonnotiz eines Mitarbeiters wird Vorgang mit Quelle „Mitarbeiter“; Betrachter dürfen das nicht', async () => {
    const r = await tx(A.tenantId, (db) => recordPhoneNote(db, A.tenantId, A.staff, {
      callerName: 'Jona Albers', callerPhone: '0171 2223334', text: 'Kein Warmwasser seit gestern, Durchlauferhitzer defekt. Ältere Dame allein im Haus.', street: 'Rosenweg 9', postalCode: '80331', city: 'München',
    }, {}, NOW));
    const [c] = await cases(A.tenantId);
    expect(r.reference).toBe('FD-2026-0001');
    expect(c).toMatchObject({ channel: 'phone_note', category: 'hot_water_failure', priority: 'urgent' });
    expect(c.fields.problem.source.kind).toBe('staff_note');
    expect(c.fields.phone).toMatchObject({ value: '+491712223334', source: { kind: 'form_field' } });
    await expect(tx(A.tenantId, (db) => recordPhoneNote(db, A.tenantId, A.viewer, { text: 'x' }, {}, NOW))).rejects.toThrow(/Berechtigung/);
  });

  it('Kunde mit offenem Angebot meldet neuen Notfall: Angebotsantwort UND Anfrage als bestehender Kunde', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, {
      direction: 'outbound', externalId: '<an-1@huber-shk.de>', fromAddress: FROM, toAddresses: ['maria.schulz@example.de'], subject: 'Angebot AN-2026-014 Badsanierung',
      bodyText: 'Anbei unser Angebot.', sentAt: new Date(NOW.getTime() - 10 * DAY), attachments: [pdf('Angebot_AN-2026-014.pdf')],
    }, { now: NOW }));
    const res = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: '<neu@example.de>' }), { now: NOW }));
    expect(res.replyMatchedQuoteId).toBeTruthy();
    const [c] = await cases(A.tenantId);
    expect(c).toMatchObject({ existing_customer: true, priority: 'urgent' });
    expect(c.context.quotes[0]).toMatchObject({ title: 'Badsanierung', source: 'Angebote' });
  });

  it('Ein Betrieb sieht keine Anfragen eines anderen', async () => {
    const r = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail(), { now: NOW }));
    expect(r.outcome).toBe('intake_new');
    const seen = await tx(B.tenantId, async (db) => ({
      cases: (await db.query('SELECT * FROM intake_cases')).rowCount, inbox: (await db.query('SELECT * FROM intake_inbox')).rowCount,
      notes: (await db.query('SELECT * FROM notifications')).rowCount,
    }));
    expect(seen).toEqual({ cases: 0, inbox: 0, notes: 0 });
  });
});

describe('8. Opportunity Intelligence', () => {
  async function profile() {
    await tx(A.tenantId, (db) => setBusinessProfile(db, A.tenantId, A.owner, { offeredCategories: ['bathroom_renovation', 'heating_failure', 'heating_maintenance', 'heat_pump'], servicePostalPrefixes: ['80', '81'], declineDraftsAllowed: true }));
  }

  it('Dashboard: Notfälle oben, Entscheidungen, aussichtsreiche Chancen mit Begründung, Profil-Lücken', async () => {
    let dash = await tx(A.tenantId, (db) => getOpportunityDashboard(db, A.owner, NOW));
    expect(dash.profileGaps).toHaveLength(2);
    await profile();
    const add = (id: string, text: string, form: Record<string, string> = {}, files = 0) => tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, {
      channel: 'web_form', externalId: id, receivedAt: NOW, text, form: { email: `${id}@example.de`, ...form },
      attachments: Array.from({ length: files }, (_, i) => ({ filename: `f${i}.jpg`, mimeType: 'image/jpeg', content: new Uint8Array([1]) })),
    }, {}, NOW));
    await add('gut', 'Wir möchten unser Bad komplett sanieren, ca. 9 m², bis Ende April. Dusche bodengleich.', { street: 'Ahornweg 3', postal_code: '80995', city: 'München' }, 2);
    await add('fern', 'Badsanierung gewünscht, 8 m², im Frühjahr.', { street: 'Seeweg 1', postal_code: '90402', city: 'Nürnberg' });
    await add('notfall', 'Es riecht nach Gas!', { street: 'Ulmenweg 2', postal_code: '80331', city: 'München', phone: '01701112223' });
    await add('vage', 'Können Sie mal vorbeikommen?');
    dash = await tx(A.tenantId, (db) => getOpportunityDashboard(db, A.owner, NOW));
    expect(dash.urgent.map((c) => c.title)).toEqual(['Gasgeruch – München']);
    expect(dash.decisionsNeeded.map((c) => c.title)).toEqual(['Badsanierung – Nürnberg']);
    expect(dash.decisionsNeeded[0]!.flags).toContain('Außerhalb des Leistungsspektrums');
    expect(dash.topOpportunities.map((c) => c.title)).toEqual(['Badsanierung – München']);
    expect(dash.topOpportunities[0]).toMatchObject({ score: 90, maxAssessable: 100, nextStep: 'Besichtigung vorbereiten' }); // 10 Punkte nur bei belegter Kundenbeziehung
    expect(dash.topOpportunities[0]!.why).toMatch(/^Weit vorne\. Stärken: Leistung passt zum Betrieb, Einsatzort im Tätigkeitsgebiet/);
    expect(dash.profileGaps).toHaveLength(0);
    const radar = await tx(A.tenantId, (db) => scanOpportunities(db, NOW));
    expect(radar.filter((o) => o.kind === 'NEW_INQUIRY' || o.kind === 'INQUIRY_DECISION')).toHaveLength(4);
    expect(radar.filter((o) => o.kind === 'CUSTOMER_AWAITING_REPLY')).toHaveLength(0); // kein doppelter Eintrag
  });

  it('Ergebnisse: annehmen/ablehnen nur Inhaber; Angebot → versendet/gewonnen aus den Angebotsdaten', async () => {
    await profile();
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, mail({ externalId: '<b1@x.de>', fromAddress: 'lea@example.de', counterpartName: 'Lea Kraus', subject: 'Bad', bodyText: 'Bad sanieren, 6 m², bis Mai. Ulmenweg 5, 80331 München.' }), { now: NOW }));
    const [c] = await cases(A.tenantId);
    await expect(tx(A.tenantId, (db) => recordOutcome(db, A.tenantId, A.staff, c.id, 'accepted'))).rejects.toThrow(/Berechtigung/);
    await tx(A.tenantId, (db) => recordOutcome(db, A.tenantId, A.owner, c.id, 'accepted', {}, NOW));
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, {
      direction: 'outbound', externalId: '<q-lea@huber-shk.de>', fromAddress: FROM, toAddresses: ['lea@example.de'], subject: 'Angebot AN-2026-201 Badsanierung',
      bodyText: 'Anbei unser Angebot.', sentAt: new Date(NOW.getTime() + 3 * DAY), attachments: [pdf('Angebot_AN-2026-201.pdf')],
    }, { now: NOW }));
    let sync = await tx(A.tenantId, (db) => syncQuoteOutcomes(db, A.tenantId, NOW));
    expect(sync).toMatchObject({ linked: 1, outcomes: 1, ambiguous: 0 });
    const LATER = new Date(NOW.getTime() + 10 * DAY);
    await tx(A.tenantId, (db) => setQuoteStatus(db, A.tenantId, A.owner, quoteId!, 'accepted', LATER));
    sync = await tx(A.tenantId, (db) => syncQuoteOutcomes(db, A.tenantId, LATER));
    expect(sync.outcomes).toBe(1);
    sync = await tx(A.tenantId, (db) => syncQuoteOutcomes(db, A.tenantId, LATER));
    expect(sync.outcomes).toBe(0); // idempotent
    const outcomes = await tx(A.tenantId, async (db) => (await db.query('SELECT outcome, source FROM opportunity_outcomes ORDER BY at')).rows);
    expect(outcomes.map((o) => o.outcome)).toEqual(['accepted', 'quote_sent', 'won']);
    const [after] = await cases(A.tenantId);
    expect(after.status).toBe('converted');
  });

  it('Lernen: Vorschlag erst nach 5 Ablehnungen, wirkt erst nach Bestätigung, Bewertung ändert sich nie still', async () => {
    await profile();
    for (let i = 0; i < 5; i++) {
      await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: `wp${i}`, receivedAt: new Date(NOW.getTime() + i * DAY), text: `Interesse an Wärmepumpe Nr ${i}, ${120 + i} m², Gasheizung.`, form: { email: `wp${i}@example.de`, street: `Weg ${i}`, postal_code: '80331' } }, {}, NOW));
    }
    const all = await cases(A.tenantId);
    for (const c of all.slice(0, 4)) await tx(A.tenantId, (db) => recordOutcome(db, A.tenantId, A.owner, c.id, 'rejected', { note: 'machen wir nicht mehr' }, NOW));
    expect((await tx(A.tenantId, (db) => learnFromOutcomes(db, A.tenantId, NOW))).proposals).toEqual([]);
    await tx(A.tenantId, (db) => recordOutcome(db, A.tenantId, A.owner, all[4].id, 'rejected', {}, NOW));
    const learned = await tx(A.tenantId, (db) => learnFromOutcomes(db, A.tenantId, NOW));
    expect(learned.proposals).toMatchObject([{ kind: 'remove_category', category: 'heat_pump', evidence: 5 }]);
    expect(learned.stats).toMatch(/keine Vorhersage/);
    // Vor der Bestätigung: neue Anfrage wird weiter als „passt“ bewertet.
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'wp-neu', receivedAt: NOW, text: 'Wärmepumpe für 150 m², Ölheizung vorhanden, im Sommer.', form: { email: 'neu@example.de', street: 'Weg 9', postal_code: '80331' } }, {}, NOW));
    let neu = (await cases(A.tenantId)).find((c) => c.fields.email.value === 'neu@example.de');
    expect(neu.qualification.criteria.serviceFit).toBe('fits');
    const dash = await tx(A.tenantId, (db) => getOpportunityDashboard(db, A.owner, NOW));
    expect(dash.proposals).toHaveLength(1);
    await expect(tx(A.tenantId, (db) => confirmOpportunityProposal(db, A.tenantId, A.staff, learned.proposalIds[0]!))).rejects.toThrow(/Berechtigung/);
    const p = await tx(A.tenantId, (db) => confirmOpportunityProposal(db, A.tenantId, A.owner, learned.proposalIds[0]!, NOW));
    expect(p.offeredCategories).not.toContain('heat_pump');
    await tx(A.tenantId, (db) => correctField(db, A.tenantId, A.staff, neu.id, 'city', 'München', NOW)); // löst Neubewertung aus
    neu = (await cases(A.tenantId)).find((c) => c.id === neu.id);
    expect(neu.qualification.criteria.serviceFit).toBe('not_offered');
  });

  it('Absage nur vorbereitet, wenn erlaubt, und nie ohne Freigabe gesendet', async () => {
    await profile();
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'autonomous', null));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'far', receivedAt: NOW, text: 'Badsanierung 8 m² im Frühjahr, Fotos folgen.', form: { email: 'far@example.de', street: 'Seeweg 1', postal_code: '90402', city: 'Nürnberg' } }, {}, NOW));
    const [c] = await cases(A.tenantId);
    await tx(A.tenantId, (db) => recordOutcome(db, A.tenantId, A.owner, c.id, 'rejected', {}, NOW));
    const { draftDecline } = await import('../../src/services/frontDesk.js');
    const id = await tx(A.tenantId, (db) => draftDecline(db, A.tenantId, A.owner, c.id, NOW));
    const r = await tx(A.tenantId, async (db) => (await db.query('SELECT * FROM intake_replies WHERE id = $1', [id])).rows[0]);
    expect(r).toMatchObject({ kind: 'decline', status: 'draft', auto_approved: false });
    expect(r.body_text).toMatch(/außerhalb unseres Einsatzgebiets/);
    const box = new FakeMailbox();
    await dispatchIntakeReplies(pool, A.tenantId, { mail: box, fromAddress: FROM }, NOW);
    expect(box.sent.filter((m) => /decline/.test(m.messageId))).toHaveLength(0);
  });
});

describe('9. Öffentliche Eingänge über HTTP (echter Server)', () => {
  async function withServer<T>(fn: (base: string) => Promise<T>, extra: Partial<Parameters<typeof createServer>[0]> = {}) {
    const server = createServer({ pool, now: () => NOW, log: () => undefined, whatsappAppSecret: 'app-geheim', whatsappVerifyToken: 'verify-123', ...extra });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { await new Promise((r) => server.close(r)); }
  }

  it('Website-Formular: Annahme mit Vorgangsnummer, Prüfung fehlerhafter Daten, Honeypot, fremde Website, falscher Schlüssel', async () => {
    const { publicKey } = await tx(A.tenantId, (db) => createWebForm(db, A.tenantId, A.owner, 'Website', { allowedOrigins: ['https://huber-shk.de'], requireConsent: true }));
    await withServer(async (base) => {
      const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/v1/intake/forms/${publicKey}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://huber-shk.de', ...headers }, body: JSON.stringify(body) });
      const good = { name: 'Nina Vogel', email: 'nina@example.de', street: 'Lärchenweg 2', postal_code: '80331', city: 'München', message: 'Heizung macht laute Geräusche, Buderus, bitte Wartung.', consent: true, submission_id: 'abc12345-1',
        files: [{ filename: 'typenschild.jpg', mimeType: 'image/jpeg', dataBase64: Buffer.from('bild').toString('base64') }] };
      const ok = await post(good);
      expect(ok.status).toBe(202);
      expect(ok.headers.get('access-control-allow-origin')).toBe('https://huber-shk.de');
      expect(await ok.json()).toMatchObject({ status: 'received', reference: 'FD-2026-0001' });
      expect((await (await post(good)).json()).reference).toBe('FD-2026-0001'); // doppelt abgeschickt

      const bad = await post({ message: '', email: 'kein-mail', postal_code: '123', consent: false, files: [{ filename: 'x.exe', mimeType: 'application/x-msdownload', dataBase64: 'AAAA' }] });
      expect(bad.status).toBe(400);
      const err = await bad.json();
      expect(err.details).toEqual(expect.arrayContaining([expect.stringMatching(/Anliegen/), expect.stringMatching(/E-Mail-Adresse ist ungültig/), expect.stringMatching(/fünfstellig/), expect.stringMatching(/Zustimm|stimmen Sie/), expect.stringMatching(/Dateityp/)]));
      expect((await post({ ...good, submission_id: 'bot-1234567', website: 'http://spam' })).status).toBe(202);
      expect((await post(good, { Origin: 'https://fremd.de' })).status).toBe(403);
      expect((await fetch(`${base}/v1/intake/forms/wf_form_falscherschluessel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404);
      expect((await fetch(`${base}/v1/intake/forms/${publicKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://huber-shk.de' }, body: '{kaputt' })).status).toBe(400);
    });
    const all = await cases(A.tenantId);
    expect(all).toHaveLength(1);
    expect(all[0].fields.name).toMatchObject({ value: 'Nina Vogel', source: { kind: 'form_field' } });
    const files = await tx(A.tenantId, async (db) => (await db.query('SELECT filename FROM intake_files')).rows);
    expect(files).toEqual([{ filename: 'typenschild.jpg' }]);
    expect(await cases(B.tenantId)).toHaveLength(0);
  });

  it('Formular-Begrenzung je IP', async () => {
    const { publicKey } = await tx(A.tenantId, (db) => createWebForm(db, A.tenantId, A.owner, 'Website', { allowedOrigins: [], requireConsent: false }));
    await withServer(async (base) => {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await fetch(`${base}/v1/intake/forms/${publicKey}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ message: `Wasserhahn tropft ${i}`, phone: '0170 5556667', submission_id: `ratelimit-${i}` }).toString() });
        codes.push(r.status);
      }
      expect(codes).toEqual([202, 202, 202, 429]);
    }, { rateLimit: 3 });
  });

  it('WhatsApp: Signatur geprüft, Nachricht wird Vorgang, erneute Zustellung ohne Dublette, Antwort im 24-h-Fenster', async () => {
    await tx(A.tenantId, (db) => connectWhatsApp(db, A.tenantId, A.owner, { phoneNumberId: '1098765', accessToken: 'token-geheim' }, {
      keyRing: keyRingFromEnv(`1:${Buffer.alloc(32, 7).toString('base64')}`), verify: async () => ({ ok: true, displayPhone: '+49 89 123' }) }));
    const stored = await pool.query(`SELECT ciphertext FROM integration_credentials WHERE provider = 'whatsapp'`);
    expect(stored.rows[0].ciphertext).not.toContain('token-geheim');
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '1098765' }, contacts: [{ wa_id: '4917012345678', profile: { name: 'Tom' } }],
      messages: [{ id: 'wamid.ABC', from: '4917012345678', timestamp: String(NOW.getTime() / 1000), type: 'text', text: { body: 'Hallo, unser WC ist verstopft. Gartenstraße 4, 80331 München.' } }] } }] }] });
    const sig = 'sha256=' + createHmac('sha256', 'app-geheim').update(payload).digest('hex');
    await withServer(async (base) => {
      const verify = await fetch(`${base}/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-123&hub.challenge=42`);
      expect(await verify.text()).toBe('42');
      expect((await fetch(`${base}/v1/webhooks/whatsapp`, { method: 'POST', headers: { 'X-Hub-Signature-256': 'sha256=00' }, body: payload })).status).toBe(401);
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${base}/v1/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: payload });
        expect(r.status).toBe(200);
      }
    });
    const all = await cases(A.tenantId);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ channel: 'whatsapp', category: 'blockage' });
    expect(all[0].fields.phone.value).toBe('+4917012345678');
    expect(all[0].missing).toEqual([]); // WC = Ort im Gebäude, Adresse genannt

    // Antwort per WhatsApp (Test-Attrappe der Graph-API), nur innerhalb von 24 h nach der Kundennachricht.
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'execute_after_approval', null));
    await tx(A.tenantId, (db) => setCaseStatus(db, A.tenantId, A.staff, all[0].id, 'in_progress', null));
    const sent: string[] = [];
    const fakeWa: WhatsAppSender = { async sendText(_c, to, body) { sent.push(`${to}:${body.slice(0, 20)}`); return { externalId: 'wamid.out' }; } };
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'whatsapp', externalId: 'wamid.DEF', receivedAt: new Date(NOW.getTime() + H), text: 'Noch was: es ist das Gäste-WC.', sender: { phone: '+4917012345678' } }, {}, new Date(NOW.getTime() + H)));
    const drafts = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM intake_replies`)).rows);
    expect(drafts[0]).toMatchObject({ channel: 'whatsapp', kind: 'acknowledgement' });
    await tx(A.tenantId, (db) => approveIntakeReply(db, A.tenantId, A.staff, drafts[0].id));
    await dispatchIntakeReplies(pool, A.tenantId, { whatsapp: { sender: fakeWa, credentials: { phoneNumberId: '1098765', accessToken: 't' } } }, new Date(NOW.getTime() + 2 * H));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^4917012345678:Guten Tag,/); // „Tom“ ohne Nachnamen: kein Name in der Anrede
  });
});
