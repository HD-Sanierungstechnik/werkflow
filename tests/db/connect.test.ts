/**
 * Connect & Discover: die 8 Abnahmetests gegen ECHTE PostgreSQL und einen ECHTEN IMAP-Server (Dovecot).
 * Voraussetzung: scripts/test-imap-server.sh läuft (CI startet ihn automatisch).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { withTenant } from '../../src/db/pool.js';
import { keyRingFromEnv } from '../../src/security/secrets.js';
import { ConnectionFailed, connectImap, getSyncLog, listConnections, revokeConnection, syncConnection, updateImapPassword } from '../../src/services/connections.js';
import { createFileSource, importCustomers, importQuotes } from '../../src/services/fileImport.js';
import { listMatchCandidates, mergeCustomers } from '../../src/services/customerMatching.js';
import { discover, listExceptions } from '../../src/services/discovery.js';
import { scanOpportunities } from '../../src/services/radar.js';
import { getCustomerContext } from '../../src/services/timeline.js';
import { listMemory, remember } from '../../src/services/memory.js';
import { freshDb, seedTenant } from './helpers.js';
import { ACCOUNTS, deliver, imapInput, makePdf, rawMail, resetMailbox, setServerPassword } from '../imap/mailserver.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const deps = { keyRing: keyRingFromEnv(`1:${randomBytes(32).toString('base64')}`) };
const HUBER = 'huber@test.local';
const DAY = 86_400_000;
let pool: pg.Pool;
let A: Awaited<ReturnType<typeof seedTenant>>;
let B: Awaited<ReturnType<typeof seedTenant>>;
let seq = 0;
const tx = <T>(t: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, t, fn);
const now = () => new Date();
const ago = (days: number) => new Date(Date.now() - days * DAY);
const mid = (p: string) => `${p}-${Date.now()}-${++seq}@test.local`;

async function sentQuote(acc: { user: string; password: string }, to: string, toName: string, number: string, pdfLines: string[] | null, days = 10) {
  const id = mid('angebot');
  await deliver(acc, 'Sent', rawMail({
    from: acc.user, to, toName, subject: `Angebot ${number} Badsanierung`, body: 'Guten Tag,\nanbei erhalten Sie unser Angebot.\nViele Grüße',
    messageId: id, date: ago(days), pdf: pdfLines ? { filename: `Angebot_${number}.pdf`, bytes: await makePdf(pdfLines) } : undefined,
  }), ago(days));
  return id;
}
async function inboundMail(acc: { user: string; password: string }, from: string, fromName: string, subject: string, body: string, days = 5, inReplyTo?: string) {
  const id = mid('kunde');
  await deliver(acc, 'INBOX', rawMail({ from, fromName, to: acc.user, subject, body, messageId: id, date: ago(days), inReplyTo }), ago(days));
  return id;
}

beforeAll(async () => {
  await setServerPassword(ACCOUNTS.huber.user, ACCOUNTS.huber.password);
});
beforeEach(async () => {
  if (pool) await pool.end();
  pool = await freshDb();
  A = await seedTenant(pool, 'Huber Sanitär');
  B = await seedTenant(pool, 'Meier Haustechnik');
  await resetMailbox(ACCOUNTS.huber);
  await resetMailbox(ACCOUNTS.meier);
});
afterEach(async () => {
  // Testserver immer in den Ausgangszustand, auch wenn ein Test mittendrin scheitert.
  await setServerPassword(ACCOUNTS.huber.user, ACCOUNTS.huber.password);
});
afterAll(async () => {
  await setServerPassword(ACCOUNTS.huber.user, ACCOUNTS.huber.password);
  await pool?.end();
});

const connectA = () => tx(A.tenantId, (db) => connectImap(db, A.tenantId, A.owner, imapInput(ACCOUNTS.huber), deps));
const syncA = (connectionId: string, opts = {}) => tx(A.tenantId, (db) => syncConnection(db, A.tenantId, connectionId, deps, { now: now(), ...opts }));

describe('TEST 1: Postfach verbinden findet Kunden und Gespräche', () => {
  it('liest Gesendet und Posteingang, erkennt Angebot samt Betrag aus dem PDF, speichert kein Klartext-Passwort', async () => {
    const q = await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120',
      ['Angebot Nr. AN-2026-120', 'Badsanierung', 'Summe netto: 9.800,00 EUR', 'Gültig bis: 31.12.2027']);
    await inboundMail(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'Re: Angebot AN-2026-120', 'Ist die Dusche bodengleich geplant?', 3, q);
    await inboundMail(ACCOUNTS.huber, 'kai.berg@example.de', 'Kai Berg', 'Anfrage Heizung', 'Unsere Heizung ist 25 Jahre alt. Können Sie vorbeikommen?', 2);

    const { connectionId, test } = await connectA();
    expect(test.ok).toBe(true);
    expect(test.notes.join(' ')).toContain('nur lesend');
    const r = await syncA(connectionId);
    expect(r).toMatchObject({ status: 'ok', stats: { fetched: 3, newMessages: 3, quotesDetected: 1, repliesProcessed: 1 } });

    const quote = (await tx(A.tenantId, (db) => db.query(`SELECT * FROM quotes`))).rows[0];
    expect(quote).toMatchObject({ quote_number: 'AN-2026-120', amount_net_cents: '980000', data_gaps: [] });
    expect(quote.field_sources.amount_net.document).toBe('Angebot_AN-2026-120.pdf');

    const d = await tx(A.tenantId, (db) => discover(db, A.tenantId, A.owner));
    expect(d.customers).toMatchObject({ value: 2, kind: 'imported' });
    expect(d.conversations.value).toBe(2);
    expect(d.openQuotes.value).toBe(1);
    const radar = await tx(A.tenantId, (db) => scanOpportunities(db, now()));
    expect(radar.map((o) => o.kind)).toContain('CUSTOMER_AWAITING_REPLY');

    const stored = (await pool.query(`SELECT ciphertext FROM integration_credentials`)).rows[0].ciphertext as string;
    expect(stored).not.toContain(ACCOUNTS.huber.password);
    const conn = (await pool.query(`SELECT config::text FROM connections`)).rows[0].config as string;
    expect(conn).not.toContain(ACCOUNTS.huber.password);
    const log = await tx(A.tenantId, (db) => getSyncLog(db, A.owner, connectionId));
    expect(log[0]).toMatchObject({ trigger: 'initial', status: 'ok' });
  });

  it('falsches Passwort: nichts wird gespeichert, verständliche Meldung', async () => {
    const err = await tx(A.tenantId, (db) => connectImap(db, A.tenantId, A.owner, { ...imapInput(ACCOUNTS.huber), password: 'falsch' }, deps)).catch((e) => e);
    expect(err).toBeInstanceOf(ConnectionFailed);
    expect(err.message).toContain('Anmeldung am Postfach fehlgeschlagen');
    expect((await pool.query(`SELECT count(*) n FROM integration_credentials`)).rows[0].n).toBe('0');
    expect((await pool.query(`SELECT count(*) n FROM connections`)).rows[0].n).toBe('0');
  });

  it('Mitarbeiter dürfen keine Postfächer verbinden', async () => {
    await expect(tx(A.tenantId, (db) => connectImap(db, A.tenantId, A.staff, imapInput(ACCOUNTS.huber), deps))).rejects.toThrow();
  });
});

const CUSTOMERS_CSV = [
  'Kundennummer;Name;E-Mail;Telefon;PLZ;Straße',
  'K-100;Maria Schulz;maria.schulz@example.de;0171 1234567;80331;Hauptstr. 5',
  'K-101;Kai Berg;;089 555 01;80333;Ringweg 2',
  'K-102;Thomas Müller;t.mueller@example.de;;81541;Sonnenstr. 1',
  'K-103;Thomas Müller;;;90402;Burgstr. 9',
].join('\n');
const QUOTES_CSV = [
  'Angebotsnummer;Kundennummer;Datum;Betrag netto;Gültig bis;Titel;Status',
  'AN-2026-120;K-100;02.03.2026;9.800,00;31.12.2027;Badsanierung;offen',
  'AN-2026-130;K-102;05.03.2026;14.500,00;31.12.2027;Heizungstausch Wärmepumpe;offen',
  'AN-2026-131;K-103;06.03.2026;;;Wartung Gastherme;offen',
].join('\n');

describe('TEST 2: Fachsoftware-Export importiert Kunden und Angebote', () => {
  it('übernimmt Kunden und Angebote mit Herkunft; unvollständige Angaben bleiben leer', async () => {
    const src = await tx(A.tenantId, (db) => createFileSource(db, A.tenantId, A.owner, 'Export Fachsoftware'));
    const c = await tx(A.tenantId, (db) => importCustomers(db, A.tenantId, A.owner, src, CUSTOMERS_CSV));
    expect(c).toMatchObject({ created: 4, rejected: 0 });
    const q = await tx(A.tenantId, (db) => importQuotes(db, A.tenantId, A.owner, src, QUOTES_CSV));
    expect(q).toMatchObject({ created: 3, incomplete: 1, rejected: 0 });
    const rows = (await tx(A.tenantId, (db) => db.query(`SELECT quote_number, amount_net_cents, data_gaps, detection_verdict, source_connection_id FROM quotes ORDER BY quote_number`))).rows;
    expect(rows[0]).toMatchObject({ quote_number: 'AN-2026-120', amount_net_cents: '980000', detection_verdict: 'imported', source_connection_id: src });
    expect(rows[2]).toMatchObject({ quote_number: 'AN-2026-131', amount_net_cents: null, data_gaps: ['amount_net', 'valid_until'] });
    // Gleicher Name (Thomas Müller) mit anderer PLZ: kein Dublettenvorschlag.
    expect(await tx(A.tenantId, (db) => listMatchCandidates(db, A.owner))).toHaveLength(0);
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.map((e) => e.kind)).toContain('IMPORT_INCOMPLETE');
  });
});

describe('TEST 3: Derselbe Kunde aus mehreren Quellen ohne Dubletten', () => {
  it('verknüpft über E-Mail und Angebotsnummer, schlägt Unsicheres nur vor und führt erst nach Bestätigung zusammen', async () => {
    const q = await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    await inboundMail(ACCOUNTS.huber, 'kai.berg@example.de', 'Kai Berg', 'Anfrage Heizung', 'Bitte um Rückruf, Tel. 089 555 01', 2);
    const { connectionId } = await connectA();
    await syncA(connectionId);
    expect((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM customers`))).rows[0].n).toBe('2');

    const src = await tx(A.tenantId, (db) => createFileSource(db, A.tenantId, A.owner, 'Export Fachsoftware'));
    const c = await tx(A.tenantId, (db) => importCustomers(db, A.tenantId, A.owner, src, CUSTOMERS_CSV));
    // Maria über E-Mail erkannt; Kai (ohne E-Mail im Export) wird NICHT automatisch zusammengeführt.
    expect(c).toMatchObject({ matchedByEmail: 1, created: 3 });
    const qi = await tx(A.tenantId, (db) => importQuotes(db, A.tenantId, A.owner, src, QUOTES_CSV));
    expect(qi.linkedToMailQuote).toBe(1);
    const quotes = (await tx(A.tenantId, (db) => db.query(`SELECT quote_number, amount_net_cents, source_message_id FROM quotes WHERE quote_number = 'AN-2026-120'`))).rows;
    expect(quotes).toHaveLength(1);
    expect(quotes[0].amount_net_cents).toBe('980000'); // Betrag aus der Fachsoftware ergänzt, Mail-Herkunft bleibt
    expect(quotes[0].source_message_id).not.toBeNull();

    // Kai Berg aus dem Postfach hat keine Telefonnummer gespeichert → nur Name gleich → kein Vorschlag.
    // Mit Telefonnummer am Postfach-Kunden entsteht ein Vorschlag, aber keine Zusammenführung.
    await tx(A.tenantId, (db) => db.query(`UPDATE customers SET phone = '089/55501' WHERE email = 'kai.berg@example.de'`));
    await tx(A.tenantId, (db) => importCustomers(db, A.tenantId, A.owner, src, 'Kundennummer;Name;Telefon\nK-200;Berg Kai;+49 89 55501\n'));
    const cands = await tx(A.tenantId, (db) => listMatchCandidates(db, A.owner));
    expect(cands).toHaveLength(1);
    expect(cands[0].reasons.join(' ')).toContain('Telefon');
    const before = Number((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM customers`))).rows[0].n);

    await expect(tx(A.tenantId, (db) => mergeCustomers(db, A.tenantId, A.staff, cands[0].id))).rejects.toThrow();
    const keep = await tx(A.tenantId, (db) => mergeCustomers(db, A.tenantId, A.owner, cands[0].id));
    expect(Number((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM customers`))).rows[0].n)).toBe(before - 1);
    const ctx = await tx(A.tenantId, (db) => getCustomerContext(db, A.owner, keep, now()));
    expect(ctx.timeline.some((e) => e.kind === 'customer_message')).toBe(true);

    // Eine erneute Synchronisation erzeugt keine neuen Kunden.
    await inboundMail(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'Re: Angebot', 'Danke, wir melden uns.', 1, q);
    await syncA(connectionId);
    expect(Number((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM customers`))).rows[0].n)).toBe(before - 1);
  });
});

describe('TEST 4: Neues Angebot wird bei der nächsten Synchronisation erkannt', () => {
  it('liest inkrementell nur Neues; Datei-Reimport erkennt neu, geändert, Konflikt', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    const { connectionId } = await connectA();
    expect((await syncA(connectionId)).stats.quotesDetected).toBe(1);
    await sentQuote(ACCOUNTS.huber, 'jonas.weber@example.de', 'Jonas Weber', 'AN-2026-140', null, 1);
    const second = await syncA(connectionId);
    expect(second.stats).toMatchObject({ fetched: 1, newMessages: 1, quotesDetected: 1, duplicates: 0 });
    expect((await syncA(connectionId)).stats.fetched).toBe(0);
    const log = await tx(A.tenantId, (db) => getSyncLog(db, A.owner, connectionId));
    expect(log.map((l) => l.trigger)).toEqual(['incremental', 'incremental', 'initial']);

    const src = await tx(A.tenantId, (db) => createFileSource(db, A.tenantId, A.owner, 'Export'));
    await tx(A.tenantId, (db) => importQuotes(db, A.tenantId, A.owner, src, QUOTES_CSV));
    // Inhaber korrigiert in WERKFLOW den Betrag von AN-2026-130; die Fachsoftware ändert ihn ebenfalls, anders.
    await tx(A.tenantId, (db) => db.query(`UPDATE quotes SET amount_net_cents = 1500000 WHERE quote_number = 'AN-2026-130'`));
    const next = QUOTES_CSV.replace('14.500,00', '13.900,00').replace('2026-131;K-103;06.03.2026;;', '2026-131;K-103;06.03.2026;450,00;')
      + '\nAN-2026-150;K-100;01.04.2026;2.300,00;31.12.2027;Heizungswartung;offen';
    const r = await tx(A.tenantId, (db) => importQuotes(db, A.tenantId, A.owner, src, next));
    expect(r).toMatchObject({ created: 1, updated: 1, conflicts: 1, unchanged: 1 });
    const amounts = Object.fromEntries((await tx(A.tenantId, (db) => db.query(`SELECT quote_number, amount_net_cents FROM quotes`))).rows.map((x) => [x.quote_number, x.amount_net_cents]));
    expect(amounts['AN-2026-130']).toBe('1500000'); // lokale Änderung NICHT überschrieben
    expect(amounts['AN-2026-131']).toBe('45000');   // lokal unverändert → aus der Quelle übernommen
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.find((e) => e.kind === 'SYNC_CONFLICT')!.explanation).toContain('nichts überschrieben');
  });
});

describe('TEST 5: Unvollständiges Dokument wird markiert, nichts wird erfunden', () => {
  it('nur Bruttobetrag → Netto bleibt leer, Exception mit Begründung; Scan ohne Text → keine Werte', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-160',
      ['Angebot Nr. AN-2026-160', 'Badsanierung', 'Gesamtbetrag inkl. MwSt: 11.662,00 EUR']);
    await sentQuote(ACCOUNTS.huber, 'kai.berg@example.de', 'Kai Berg', 'AN-2026-161', []);
    const { connectionId } = await connectA();
    await syncA(connectionId);
    const q = Object.fromEntries((await tx(A.tenantId, (db) => db.query(`SELECT quote_number, amount_net_cents, valid_until, data_gaps FROM quotes`))).rows.map((r) => [r.quote_number, r]));
    expect(q['AN-2026-160']).toMatchObject({ amount_net_cents: null, valid_until: null, data_gaps: ['amount_net', 'valid_until'] });
    expect(q['AN-2026-161']).toMatchObject({ amount_net_cents: null, data_gaps: ['amount_net', 'valid_until', 'document_without_text'] });
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    const incomplete = ex.filter((e) => e.kind === 'DOCUMENT_INCOMPLETE');
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]!.explanation).toContain('Nettobetrag');
    expect(incomplete[0]!.explanation).toContain('rechnet nicht selbst');
    const radar = await tx(A.tenantId, (db) => scanOpportunities(db, now()));
    expect(radar.every((o) => o.value === null)).toBe(true);
  });
});

describe('TEST 6: Gestörte Verbindung informiert und lässt sich reparieren', () => {
  it('Passwort geändert → Hinweis, kein Abruf, Daten bleiben; neues Passwort → weiter ab letztem Stand', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    const { connectionId } = await connectA();
    await syncA(connectionId);

    await setServerPassword(ACCOUNTS.huber.user, 'neues-passwort-2026');
    await sentQuote({ user: ACCOUNTS.huber.user, password: 'neues-passwort-2026' }, 'jonas.weber@example.de', 'Jonas Weber', 'AN-2026-140', null, 1);
    const failed = await syncA(connectionId);
    expect(failed).toMatchObject({ status: 'failed', error: { kind: 'auth' } });
    const conns = await tx(A.tenantId, (db) => listConnections(db, A.owner));
    expect(conns[0]).toMatchObject({ status: 'needs_reauth', statusText: 'Anmeldung erneuern' });
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex[0]).toMatchObject({ kind: 'CONNECTION_AUTH_FAILED', priority: 'urgent', action: 'Passwort neu eingeben' });
    expect((await syncA(connectionId)).status).toBe('skipped');
    expect((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM quotes`))).rows[0].n).toBe('1');

    await expect(tx(A.tenantId, (db) => updateImapPassword(db, A.tenantId, A.owner, connectionId, 'immer-noch-falsch', deps))).rejects.toBeInstanceOf(ConnectionFailed);
    await tx(A.tenantId, (db) => updateImapPassword(db, A.tenantId, A.owner, connectionId, 'neues-passwort-2026', deps));
    expect(await tx(A.tenantId, (db) => listExceptions(db, A.owner))).toHaveLength(0);
    const resumed = await syncA(connectionId);
    expect(resumed.stats).toMatchObject({ fetched: 1, quotesDetected: 1 });
    await setServerPassword(ACCOUNTS.huber.user, ACCOUNTS.huber.password);
  });

  it('Server nicht erreichbar: erst nach drei Fehlschlägen ein Hinweis, dazwischen wachsende Wartezeit', async () => {
    const { connectionId } = await connectA();
    await tx(A.tenantId, (db) => db.query(`UPDATE connections SET config = jsonb_set(config, '{port}', '1') WHERE id = $1`, [connectionId]));
    expect((await syncA(connectionId)).error?.kind).toBe('unreachable');
    expect(await tx(A.tenantId, (db) => listExceptions(db, A.owner))).toHaveLength(0);
    expect((await syncA(connectionId)).status).toBe('skipped'); // Wartezeit läuft
    await syncA(connectionId, { force: true });
    await syncA(connectionId, { force: true });
    const ex = await tx(A.tenantId, (db) => listExceptions(db, A.owner));
    expect(ex.map((e) => e.kind)).toEqual(['CONNECTION_UNREACHABLE']);
    expect((await tx(A.tenantId, (db) => listConnections(db, A.owner)))[0].status).toBe('error');
  });
});

describe('TEST 7: Widerruf stoppt die Synchronisation und regelt gespeicherte Daten', () => {
  it('Daten behalten: Zugangsdaten gelöscht, kein Abruf mehr, Importiertes bleibt', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    const { connectionId } = await connectA();
    await syncA(connectionId);
    await expect(tx(A.tenantId, (db) => revokeConnection(db, A.tenantId, A.staff, connectionId, 'keep'))).rejects.toThrow();
    const r = await tx(A.tenantId, (db) => revokeConnection(db, A.tenantId, A.owner, connectionId, 'keep'));
    expect(r.keptData).toBe(true);
    expect((await pool.query(`SELECT count(*) n FROM integration_credentials`)).rows[0].n).toBe('0');
    await sentQuote(ACCOUNTS.huber, 'jonas.weber@example.de', 'Jonas Weber', 'AN-2026-140', null, 1);
    expect((await syncA(connectionId, { force: true })).status).toBe('skipped');
    expect((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM quotes`))).rows[0].n).toBe('1');
  });

  it('Daten löschen: Mails, Angebote, nur hier bekannte Kunden samt Gedächtnis weg; Kunden aus anderer Quelle bleiben', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    await inboundMail(ACCOUNTS.huber, 'kai.berg@example.de', 'Kai Berg', 'Anfrage', 'Bitte um Angebot für eine Wärmepumpe.', 2);
    const { connectionId } = await connectA();
    await syncA(connectionId);
    const src = await tx(A.tenantId, (db) => createFileSource(db, A.tenantId, A.owner, 'Export'));
    await tx(A.tenantId, (db) => importCustomers(db, A.tenantId, A.owner, src, 'Kundennummer;Name;E-Mail\nK-100;Maria Schulz;maria.schulz@example.de\n'));
    const kai = (await tx(A.tenantId, (db) => db.query(`SELECT id FROM customers WHERE email = 'kai.berg@example.de'`))).rows[0].id;
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'owner', {
      layer: 'customer', subjectType: 'customer', subjectId: kai, key: 'contact.preferred_channel', value: 'telefon', summary: 'Kai Berg lieber telefonisch',
      source: { kind: 'owner_explicit', ref: null, at: now().toISOString(), agent: 'owner' },
    }));

    const r = await tx(A.tenantId, (db) => revokeConnection(db, A.tenantId, A.owner, connectionId, 'delete'));
    expect(r).toMatchObject({ deletedMessages: 2, deletedQuotes: 1, deletedCustomers: 1, keptData: false });
    const left = (await tx(A.tenantId, (db) => db.query(`SELECT email FROM customers`))).rows.map((x) => x.email);
    expect(left).toEqual(['maria.schulz@example.de']);
    expect((await tx(A.tenantId, (db) => listMemory(db, A.owner))).filter((m) => m.subjectId === kai)).toHaveLength(0);
    expect((await pool.query(`SELECT count(*) n FROM messages`)).rows[0].n).toBe('0');
    const audit = (await tx(A.tenantId, (db) => db.query(`SELECT explanation FROM audit_events WHERE action = 'connection.revoked'`))).rows[0];
    expect(audit.explanation).toContain('gelöscht');
  });
});

describe('TEST 8: Zwei Betriebe mit derselben Integration vermischen sich nie', () => {
  it('getrennte Daten, Verbindungen, Zugangsdaten und Sync-Protokolle', async () => {
    await sentQuote(ACCOUNTS.huber, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-120', null);
    await sentQuote(ACCOUNTS.meier, 'maria.schulz@example.de', 'Maria Schulz', 'AN-2026-077', null);
    await inboundMail(ACCOUNTS.meier, 'maria.schulz@example.de', 'Maria Schulz', 'Frage', 'Wann können Sie anfangen?', 1);
    const a = await connectA();
    const b = await tx(B.tenantId, (db) => connectImap(db, B.tenantId, B.owner, imapInput(ACCOUNTS.meier), deps));
    await syncA(a.connectionId);
    await tx(B.tenantId, (db) => syncConnection(db, B.tenantId, b.connectionId, deps, { now: now() }));

    const qa = (await tx(A.tenantId, (db) => db.query(`SELECT quote_number FROM quotes`))).rows.map((r) => r.quote_number);
    const qb = (await tx(B.tenantId, (db) => db.query(`SELECT quote_number FROM quotes`))).rows.map((r) => r.quote_number);
    expect(qa).toEqual(['AN-2026-120']);
    expect(qb).toEqual(['AN-2026-077']);
    expect((await tx(A.tenantId, (db) => db.query(`SELECT count(*) n FROM messages`))).rows[0].n).toBe('1');
    for (const t of ['connections', 'integration_credentials', 'sync_runs', 'sync_cursors', 'customer_identities', 'match_candidates', 'external_records']) {
      const seen = (await tx(B.tenantId, (db) => db.query(`SELECT count(*) n FROM ${t} WHERE tenant_id = $1`, [A.tenantId]))).rows[0].n;
      expect(seen, t).toBe('0');
    }
    // Fremde Verbindung lässt sich weder synchronisieren noch widerrufen.
    await expect(tx(B.tenantId, (db) => syncConnection(db, B.tenantId, a.connectionId, deps))).rejects.toThrow('nicht gefunden');
    await expect(tx(B.tenantId, (db) => revokeConnection(db, B.tenantId, B.owner, a.connectionId, 'delete'))).rejects.toThrow('nicht gefunden');
    // Verschlüsselte Zugangsdaten sind an den Betrieb gebunden: Umhängen auf einen anderen Betrieb macht sie unbrauchbar.
    await pool.query(`UPDATE integration_credentials SET tenant_id = $1 WHERE tenant_id = $2`, [B.tenantId, A.tenantId]);
    await pool.query(`UPDATE connections SET tenant_id = $1 WHERE id = $2`, [B.tenantId, a.connectionId]);
    const stolen = await tx(B.tenantId, (db) => syncConnection(db, B.tenantId, a.connectionId, deps, { now: now() }));
    expect(stolen.status).toBe('failed');
  });
});
