/**
 * Persistent Business Memory gegen echte PostgreSQL.
 * Enthält die acht Abnahmeszenarien aus dem Briefing (TEST 1–8) sowie die
 * geforderten Einzeltests (Speicherung, Abruf, Aktualisierung, Widerspruch, Duplikat,
 * Mandantentrennung, Berechtigungen, Löschung, Veralterung, agentenübergreifende Nutzung).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant } from '../../src/db/pool.js';
import { ingestMessage, type IncomingMessage } from '../../src/services/ingestion.js';
import { approveFollowUp, runRevenueCycle, setQuoteStatus } from '../../src/services/revenueEngine.js';
import {
  confirmMemory, consolidate, correctMemory, deleteMemory, eraseCustomerMemory, exportMemory, listMemory,
  recallCustomerByEmail, remember, retrieve, retrieveForFollowUp, updateFollowUpInsights,
} from '../../src/services/memory.js';
import type { MemoryCandidate, SourceKind } from '../../src/domain/memory/model.js';
import { MemoryAccessDenied } from '../../src/domain/memory/agentAccess.js';
import { FakeMailbox, TEST_DB, freshDb, pdf, seedTenant } from './helpers.js';
import { dispatchDueFollowUps } from '../../src/services/outbox.js';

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

const tx = <T>(tenantId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, tenantId, fn);

let seq = 0;
const quoteMail = (email = 'maria.schulz@example.de', p: Partial<IncomingMessage> = {}): IncomingMessage => {
  seq++;
  return {
    direction: 'outbound', externalId: `angebot-${seq}@huber`, fromAddress: FROM, toAddresses: [email], counterpartName: 'Maria Schulz',
    subject: `Angebot AN-2026-${100 + seq} Badsanierung`, bodyText: 'anbei erhalten Sie unser Angebot.', sentAt: SENT,
    attachments: [pdf(`Angebot_AN-2026-${100 + seq}.pdf`)], ...p,
  };
};
const src = (kind: SourceKind, agent: MemoryCandidate['source']['agent'] = 'customer') => ({ kind, ref: null, at: new Date().toISOString(), agent });
async function customerId(tenantId: string, email = 'maria.schulz@example.de') {
  return tx(tenantId, async (db) => (await db.query('SELECT id FROM customers WHERE email_normalized = $1', [email])).rows[0].id as string);
}
async function drafts(tenantId: string) {
  return tx(tenantId, async (db) => (await db.query('SELECT * FROM follow_ups ORDER BY created_at')).rows);
}

describe('Abnahmeszenarien', () => {
  it('TEST 1: dauerhafte Kommunikationspräferenz des Inhabers wirkt in späteren Vorgängen', async () => {
    // Inhaber sagt dem Customer Agent: "Wir duzen unsere Kunden grundsätzlich."
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'preference', subjectType: 'tenant', subjectId: A.tenantId, key: 'communication.address_form', value: 'du',
      summary: 'Kunden werden grundsätzlich geduzt', source: src('owner_explicit'),
    }));
    // Später, neuer Vorgang:
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const [f] = await drafts(A.tenantId);
    expect(f.body_text).toMatch(/^Hallo Maria Schulz,/);
    expect(f.decision.appliedPreferences).toContain('Anrede: du');
  });

  it('TEST 2: wiederkehrender Kunde wird erkannt, frühere Vorgänge sind präsent', async () => {
    const { quoteId } = await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => setQuoteStatus(db, A.tenantId, A.owner, quoteId as string, 'accepted'));
    const cid = await customerId(A.tenantId);
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'contact.preferred_channel', value: 'email',
      summary: 'Bevorzugt Kontakt per E-Mail', source: src('customer_stated'),
    }));
    // Monate später schreibt die Kundin erneut – mit anderer Schreibweise der Adresse.
    const recall = await tx(A.tenantId, (db) => recallCustomerByEmail(db, A.tenantId, 'customer', ' Maria.Schulz@Example.de '));
    expect(recall?.customer.id).toBe(cid);
    expect(recall?.history).toMatchObject([{ status: 'accepted', title: 'Badsanierung' }]);
    expect(recall?.memories.map((m) => m.summary)).toContain('Bevorzugt Kontakt per E-Mail');
    expect(recall?.lastContactAt).not.toBeNull();
  });

  it('TEST 3: Follow-up berücksichtigt Verlauf, erfolgte Kontakte und bekannte Präferenzen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    const q = await tx(A.tenantId, async (db) => (await db.query('SELECT id FROM quotes')).rows[0].id as string);
    // Vereinbarung: nicht vor dem 20.03. melden (z. B. Kunde im Urlaub).
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'operational', subjectType: 'quote', subjectId: q, key: 'followup.no_contact_before', value: '2026-03-20T00:00:00Z',
      summary: 'Kundin ist bis 20.03. im Urlaub', source: src('customer_stated'),
    }));
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'contact.address_form', value: 'du',
      summary: 'Kundin möchte geduzt werden', source: src('customer_stated'),
    }));
    // Vorher: wartet wegen Vereinbarung.
    expect((await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE))).draftsCreated).toBe(0);
    const reason = await tx(A.tenantId, async (db) => (await db.query('SELECT last_decision FROM quotes')).rows[0].last_decision);
    expect(reason.reasons).toEqual(['NO_CONTACT_AGREED']);
    // Danach: Entwurf mit Du-Anrede, Gedächtnisnutzung ist protokolliert.
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, new Date('2026-03-23T09:00:00Z')));
    const [f] = await drafts(A.tenantId);
    expect(f.body_text).toMatch(/^Hallo/);
    const audit = await tx(A.tenantId, async (db) => (await db.query(`SELECT details FROM audit_events WHERE action = 'followup.drafted'`)).rows[0]);
    expect(audit.details.memoryIds.length).toBeGreaterThanOrEqual(2);
  });

  it('TEST 4: wiederholte Korrekturen → Vorschlag → erst nach Bestätigung wirksam', async () => {
    const editTo = 'Guten Tag,\n\nfalls Sie Fragen zu unserem Angebot haben, melden Sie sich gern.\n\nViele Grüße';
    for (let i = 0; i < 3; i++) {
      await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail(`kunde${i}@example.de`)));
    }
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const ds = await drafts(A.tenantId);
    expect(ds).toHaveLength(3);

    // Eine einzelne Korrektur: noch keine Regel.
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, ds[0].id, { bodyText: editTo, reasons: ['too_pushy'] }, DUE));
    await tx(A.tenantId, (db) => consolidate(db, A.tenantId, DUE));
    expect(await tx(A.tenantId, (db) => listMemory(db, A.owner, { layer: 'preference' }))).toHaveLength(0);

    // Zwei weitere Korrekturen an anderen Vorgängen: Muster erkannt → Vorschlag.
    for (const d of ds.slice(1)) {
      await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, d.id, { bodyText: editTo, reasons: ['too_pushy'] }, DUE));
    }
    const report = await tx(A.tenantId, (db) => consolidate(db, A.tenantId, DUE));
    expect(report.preferenceProposals).toBeGreaterThanOrEqual(1);
    const proposal = (await tx(A.tenantId, (db) => listMemory(db, A.owner, { layer: 'preference' }))).find((m) => m.key === 'followup.tone');
    expect(proposal).toMatchObject({ key: 'followup.tone', value: 'zurueckhaltend', status: 'proposed', confirmed: false, epistemic: 'hypothesis' });
    const attention = await tx(A.tenantId, async (db) => (await db.query(`SELECT explanation FROM attention_items WHERE kind = 'MEMORY_PROPOSAL'`)).rows);
    expect(attention.map((a) => a.explanation).join(' ')).toContain('zurückhaltender');

    // Unbestätigt wirkt der Vorschlag NICHT.
    const before = await tx(A.tenantId, (db) => retrieveForFollowUp(db, A.tenantId, ds[0].quote_id, ds[0].quote_id));
    expect(before.tone).toBeNull();
    // Nach Bestätigung wirkt er.
    await tx(A.tenantId, (db) => confirmMemory(db, A.tenantId, A.owner, proposal!.id));
    const after = await tx(A.tenantId, (db) => retrieveForFollowUp(db, A.tenantId, ds[0].quote_id, ds[0].quote_id));
    expect(after.tone).toBe('zurueckhaltend');
    // Weitere Konsolidierung schlägt dieselbe Regel nicht erneut vor.
    expect((await tx(A.tenantId, (db) => consolidate(db, A.tenantId, DUE))).preferenceProposals).toBe(0);
  });

  it('TEST 5: Gedächtnis übersteht einen Neustart', async () => {
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'owner', {
      layer: 'business', subjectType: 'tenant', subjectId: A.tenantId, key: 'company.service_area', value: 'Landkreis Rosenheim',
      summary: 'Einzugsgebiet: Landkreis Rosenheim', source: src('owner_explicit', 'owner'),
    }));
    await pool.end();
    pool = new pg.Pool({ connectionString: TEST_DB }); // "Neustart": neue Verbindungen, kein Zustand im Prozess
    const r = await tx(A.tenantId, (db) => retrieve(db, 'content', { subjects: [{ type: 'tenant', id: A.tenantId }] }));
    expect(r.records.map((x) => x.value)).toEqual(['Landkreis Rosenheim']);
  });

  it('TEST 6: ein anderer Agent übernimmt und nutzt das Wissen des ersten', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    // Customer Agent erfährt im Gespräch: Kundin will angerufen werden, liest keine Mails.
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'contact.preferred_channel', value: 'telefon',
      summary: 'Möchte telefonisch kontaktiert werden', source: src('customer_stated'),
    }));
    // Revenue Agent übernimmt: schreibt keine Mail, sondern übergibt an den Inhaber.
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    expect(await drafts(A.tenantId)).toHaveLength(0);
    const item = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM attention_items WHERE kind = 'PREFERS_OTHER_CHANNEL'`)).rows[0]);
    expect(item.explanation).toContain('telefon');
  });

  it('TEST 7: Korrektur und Löschung wirken überall', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    const q = await tx(A.tenantId, async (db) => (await db.query('SELECT id FROM quotes')).rows[0].id as string);
    const { recordId } = await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'contact.preferred_channel', value: 'telefon',
      summary: 'Telefon bevorzugt', source: src('customer_stated'),
    }));
    // Inhaber korrigiert: E-Mail ist richtig.
    const corrected = await tx(A.tenantId, (db) => correctMemory(db, A.tenantId, A.owner, recordId!, 'email', 'Bevorzugt E-Mail'));
    expect((await tx(A.tenantId, (db) => retrieveForFollowUp(db, A.tenantId, cid, q))).preferredChannel).toBe('email');
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    expect(await drafts(A.tenantId)).toHaveLength(1); // Mail-Follow-up wieder möglich

    // Inhaber löscht: Information ist überall weg, auch der Inhalt in der Datenbank.
    await tx(A.tenantId, (db) => deleteMemory(db, A.tenantId, A.owner, corrected));
    expect((await tx(A.tenantId, (db) => retrieveForFollowUp(db, A.tenantId, cid, q))).preferredChannel).toBeNull();
    const raw = await pool.query(`SELECT value, summary FROM memory_records WHERE id = $1 OR supersedes_id = $1 OR id = $2`, [corrected, recordId]);
    for (const row of raw.rows) expect(JSON.stringify(row)).not.toMatch(/telefon|E-Mail/i);
  });

  it('TEST 8: zwei Betriebe – keinerlei Vermischung', async () => {
    for (const t of [A, B]) {
      await tx(t.tenantId, (db) => ingestMessage(db, t.tenantId, quoteMail('gemeinsam@example.de')));
      const cid = await customerId(t.tenantId, 'gemeinsam@example.de');
      await tx(t.tenantId, (db) => remember(db, t.tenantId, 'customer', {
        layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'customer.note', value: `Notiz von ${t === A ? 'A' : 'B'}`,
        summary: `Notiz von ${t === A ? 'A' : 'B'}`, source: src('owner_explicit'),
      }));
    }
    const recallA = await tx(A.tenantId, (db) => recallCustomerByEmail(db, A.tenantId, 'customer', 'gemeinsam@example.de'));
    const recallB = await tx(B.tenantId, (db) => recallCustomerByEmail(db, B.tenantId, 'customer', 'gemeinsam@example.de'));
    expect(recallA!.memories.map((m) => m.summary)).toEqual(['Notiz von A']);
    expect(recallB!.memories.map((m) => m.summary)).toEqual(['Notiz von B']);
    expect(recallA!.customer.id).not.toBe(recallB!.customer.id);
    // Direkter Abruf mit der Kunden-ID des anderen Betriebs liefert nichts.
    const leak = await tx(B.tenantId, (db) => retrieve(db, 'customer', { subjects: [{ type: 'customer', id: recallA!.customer.id }] }));
    expect(leak.records).toHaveLength(0);
    // Volltextsuche über alles: nur eigene Treffer.
    const search = await tx(B.tenantId, async (db) => (await db.query(`SELECT summary FROM memory_records WHERE search @@ plainto_tsquery('german', 'Notiz')`)).rows);
    expect(search.map((r) => r.summary)).toEqual(['Notiz von B']);
  });
});

describe('Speicherlogik in der Datenbank', () => {
  const tenantFact = (value: string, kind: SourceKind = 'observed') => ({
    layer: 'business' as const, subjectType: 'tenant' as const, subjectId: A.tenantId, key: 'company.opening_hours', value,
    summary: `Arbeitszeiten: ${value}`, source: src(kind, 'customer'),
  });

  it('Duplikate stärken eine Erinnerung statt sie zu vervielfachen', async () => {
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', tenantFact('Mo–Fr 7–16 Uhr', 'customer_stated')));
    const r = await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', tenantFact('mo–fr  7–16 uhr', 'customer_stated')));
    expect(r.outcome.kind).toBe('reinforce');
    const rows = (await pool.query(`SELECT evidence_count, confidence, jsonb_array_length(sources) AS n FROM memory_records WHERE status = 'active'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ evidence_count: 2, n: 2 });
    expect(Number(rows[0].confidence)).toBeGreaterThan(0.85);
  });

  it('Widerspruch zu bestätigtem Wissen erzeugt eine Klärungsanfrage', async () => {
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'owner', { ...tenantFact('Mo–Fr 7–16 Uhr'), source: src('owner_explicit', 'owner') }));
    const r = await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', tenantFact('Mo–Sa 8–18 Uhr', 'customer_stated')));
    expect(r.outcome.kind).toBe('conflict');
    const res = await tx(A.tenantId, (db) => retrieve(db, 'customer', { subjects: [{ type: 'tenant', id: A.tenantId }], keys: ['company.opening_hours'] }));
    expect(res.records).toHaveLength(0); // umstrittene Werte werden nicht als Fakt geliefert …
    expect(res.conflicts).toHaveLength(2); // … sondern als Widerspruch ausgewiesen
    const item = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM attention_items WHERE kind = 'MEMORY_CONFLICT'`)).rowCount);
    expect(item).toBe(1);
    // Inhaber klärt zugunsten des neuen Werts.
    await tx(A.tenantId, (db) => confirmMemory(db, A.tenantId, A.owner, r.recordId!));
    const after = await tx(A.tenantId, (db) => retrieve(db, 'customer', { subjects: [{ type: 'tenant', id: A.tenantId }], keys: ['company.opening_hours'] }));
    expect(after.records.map((x) => x.value)).toEqual(['Mo–Sa 8–18 Uhr']);
    expect(after.conflicts).toHaveLength(0);
  });

  it('zeitlich begrenzte Informationen veralten', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const q = await tx(A.tenantId, async (db) => (await db.query('SELECT id FROM quotes')).rows[0].id as string);
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'operational', subjectType: 'quote', subjectId: q, key: 'decision.pending', value: 'Fliesenfarbe klären',
      summary: 'Fliesenfarbe klären', source: src('owner_explicit'), validUntil: new Date('2026-03-10T00:00:00Z'),
    }, SENT));
    const query = { subjects: [{ type: 'quote' as const, id: q }] };
    expect((await tx(A.tenantId, (db) => retrieve(db, 'customer', query, new Date('2026-03-05T00:00:00Z')))).records).toHaveLength(1);
    expect((await tx(A.tenantId, (db) => retrieve(db, 'customer', query, new Date('2026-03-11T00:00:00Z')))).records).toHaveLength(0);
    const rep = await tx(A.tenantId, (db) => consolidate(db, A.tenantId, new Date('2026-03-11T00:00:00Z')));
    expect(rep.expired).toBe(1);
  });

  it('personenbezogene Daten werden nach Ablauf der Aufbewahrung gelöscht', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'customer.note', value: 'Hund im Haus',
      summary: 'Hund im Haus', source: src('customer_stated'),
    }, SENT));
    const rec = (await pool.query('SELECT retention_until FROM memory_records')).rows[0];
    expect(new Date(rec.retention_until).getTime()).toBeCloseTo(SENT.getTime() + 3 * 365 * DAY, -5);
    const rep = await tx(A.tenantId, (db) => consolidate(db, A.tenantId, new Date(SENT.getTime() + 4 * 365 * DAY)));
    expect(rep.purgedPersonalData).toBe(1);
    expect((await pool.query('SELECT * FROM memory_records')).rowCount).toBe(0);
  });

  it('flüchtige oder unbekannte Informationen landen nicht im Langzeitgedächtnis', async () => {
    const r = await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'tenant', subjectId: A.tenantId, key: 'chat.smalltalk', value: 'Wetter ist schön', summary: 'Wetter',
      source: src('customer_stated'),
    }));
    expect(r.outcome.kind).toBe('reject');
    expect((await pool.query('SELECT * FROM memory_records')).rowCount).toBe(0);
  });
});

describe('Rechte und Datenschutz', () => {
  it('Agenten erhalten nur, was sie brauchen', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'contact.preferred_channel', value: 'email', summary: 'E-Mail',
      source: src('customer_stated'),
    }));
    const forContent = await tx(A.tenantId, (db) => retrieve(db, 'content', { subjects: [{ type: 'customer', id: cid }] }));
    expect(forContent.records).toHaveLength(0);
    expect(forContent.withheld).toBe(1);
    await expect(tx(A.tenantId, (db) => remember(db, A.tenantId, 'content', {
      layer: 'customer', subjectType: 'customer', subjectId: cid, key: 'customer.note', value: 'x', summary: 'x', source: src('inferred', 'content'),
    }))).rejects.toThrow(MemoryAccessDenied);
  });

  it('nur berechtigte Nutzer dürfen ändern, löschen und exportieren', async () => {
    const { recordId } = await tx(A.tenantId, (db) => remember(db, A.tenantId, 'owner', {
      layer: 'business', subjectType: 'tenant', subjectId: A.tenantId, key: 'company.trade', value: 'Sanitär', summary: 'Sanitär',
      source: src('owner_explicit', 'owner'),
    }));
    await expect(tx(A.tenantId, (db) => deleteMemory(db, A.tenantId, A.staff, recordId!))).rejects.toThrow(/keine Berechtigung/);
    await expect(tx(A.tenantId, (db) => correctMemory(db, A.tenantId, A.viewer, recordId!, 'x', 'x'))).rejects.toThrow(/keine Berechtigung/);
    await expect(tx(A.tenantId, (db) => exportMemory(db, A.tenantId, A.staff))).rejects.toThrow(/keine Berechtigung/);
    await expect(tx(B.tenantId, (db) => deleteMemory(db, B.tenantId, A.owner, recordId!))).rejects.toThrow(/gehört nicht/);
  });

  it('Export enthält Herkunft und Status; Löschung eines Kunden entfernt alles zu ihm', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    const cid = await customerId(A.tenantId);
    for (const [key, value] of [['customer.note', 'Zugang über Hof'], ['contact.preferred_channel', 'email']] as const) {
      await tx(A.tenantId, (db) => remember(db, A.tenantId, 'customer', {
        layer: 'customer', subjectType: 'customer', subjectId: cid, key, value, summary: value, source: src('customer_stated'),
      }));
    }
    const exp = (await tx(A.tenantId, (db) => exportMemory(db, A.tenantId, A.owner, cid))) as { records: Array<{ sources: unknown[] }> };
    expect(exp.records).toHaveLength(2);
    expect(exp.records[0]!.sources).toHaveLength(1);
    expect(await tx(A.tenantId, (db) => eraseCustomerMemory(db, A.tenantId, A.owner, cid))).toBe(2);
    expect((await pool.query('SELECT * FROM memory_records')).rowCount).toBe(0);
    const audit = await tx(A.tenantId, async (db) => (await db.query(`SELECT * FROM audit_events WHERE action = 'memory.erase_customer'`)).rowCount);
    expect(audit).toBe(1);
  });
});

describe('Lernen aus Ergebnissen', () => {
  it('wertet echte Versand- und Antwortdaten aus und kennzeichnet sie als Beobachtung', async () => {
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, quoteMail()));
    await tx(A.tenantId, (db) => runRevenueCycle(db, A.tenantId, DUE));
    const [f] = await drafts(A.tenantId);
    await tx(A.tenantId, (db) => approveFollowUp(db, A.tenantId, A.owner, f.id, undefined, DUE));
    await dispatchDueFollowUps(pool, A.tenantId, new FakeMailbox(), FROM, DUE);
    await tx(A.tenantId, (db) => ingestMessage(db, A.tenantId, {
      direction: 'inbound', externalId: 'antwort@kunde', inReplyTo: f.outbound_message_id, fromAddress: 'maria.schulz@example.de',
      toAddresses: [FROM], subject: 'Re', bodyText: 'Wir melden uns im Frühjahr.', sentAt: new Date(DUE.getTime() + DAY),
    }));
    const id = await tx(A.tenantId, (db) => updateFollowUpInsights(db, A.tenantId, new Date(DUE.getTime() + 10 * DAY)));
    const rec = (await pool.query('SELECT * FROM memory_records WHERE id = $1', [id])).rows[0];
    expect(rec).toMatchObject({ layer: 'learning', epistemic: 'observation' });
    expect(rec.summary).toContain('Schritt 1: 1 von 1 beantwortet');
    expect(rec.summary).toContain('zu wenige Fälle');
  });
});
