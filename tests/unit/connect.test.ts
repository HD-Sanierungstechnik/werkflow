import { describe, expect, it } from 'vitest';
import { extractQuoteFields, parseGermanAmountToCents } from '../../src/domain/documentFields.js';
import { compareCustomers, normalizeName, normalizePhone } from '../../src/domain/entityResolution.js';
import { parseCsv, readCustomerCsv, readQuoteCsv } from '../../src/domain/csv.js';
import { recommendMailConnection } from '../../src/domain/integrationAdvice.js';
import { nextAttemptAt } from '../../src/services/connections.js';

describe('Dokumentfelder', () => {
  it('liest beschriftete Angaben', () => {
    const f = extractQuoteFields('Angebot Nr. AN-2026-120\nBadsanierung\nSumme netto: 9.800,00 €\nMwSt 19 %: 1.862,00 €\nGültig bis: 31.03.2026');
    expect(f).toMatchObject({ quoteNumber: 'AN-2026-120', amountNetCents: 980000, missing: [] });
    expect(f.validUntil?.toISOString().slice(0, 10)).toBe('2026-03-31');
    expect(f.evidence.amount_net).toContain('9.800,00');
  });
  it('rechnet Brutto nie selbst in Netto um', () => {
    const f = extractQuoteFields('Angebot AN-2026-121\nGesamtbetrag inkl. MwSt: 11.662,00 €');
    expect(f.amountNetCents).toBeNull();
    expect(f.missing).toContain('amount_net');
    expect(f.notes.join(' ')).toContain('Bruttobetrag');
  });
  it('lässt mehrdeutige Nettobeträge leer', () => {
    const f = extractQuoteFields('Variante A Summe netto: 5.000,00 €\nVariante B Summe netto: 7.500,00 €');
    expect(f.amountNetCents).toBeNull();
    expect(f.notes.join(' ')).toContain('Mehrere');
  });
  it('erfindet kein Datum aus ungültigen Angaben', () => {
    const f = extractQuoteFields('Angebot 4711\nNetto: 100,00 €\nGültig bis: 31.02.2026');
    expect(f.validUntil).toBeNull();
    expect(f.missing).toContain('valid_until');
  });
  it('Betragsformat', () => {
    expect(parseGermanAmountToCents('1.234,56')).toBe(123456);
    expect(parseGermanAmountToCents('980')).toBe(98000);
    expect(parseGermanAmountToCents('abc')).toBeNull();
  });
});

describe('Kundenabgleich', () => {
  it('gleiche E-Mail ist derselbe Kunde', () => {
    expect(compareCustomers({ emails: ['Maria.Schulz@Example.de'] }, { emails: ['maria.schulz@example.de'] }).decision).toBe('same');
  });
  it('gleiche Kundennummer derselben Quelle ist derselbe Kunde, verschiedene sind verschieden', () => {
    expect(compareCustomers({ customerNumbers: [{ source: 's1', value: 'K-1' }] }, { customerNumbers: [{ source: 's1', value: 'K-1' }] }).decision).toBe('same');
    expect(compareCustomers(
      { name: 'Maria Schulz', phone: '0171 1234567', customerNumbers: [{ source: 's1', value: 'K-1' }] },
      { name: 'Maria Schulz', phone: '0171 1234567', customerNumbers: [{ source: 's1', value: 'K-2' }] },
    ).decision).toBe('different');
  });
  it('gleicher Name allein reicht nie', () => {
    const r = compareCustomers({ name: 'Thomas Müller' }, { name: 'Müller, Thomas' });
    expect(r.decision).toBe('different');
    expect(r.reasons.join(' ')).toContain('reicht nicht');
  });
  it('Name plus Telefon wird vorgelegt, nie automatisch zusammengeführt', () => {
    const r = compareCustomers({ name: 'Familie Schulz Maria', phone: '+49 171 1234567' }, { name: 'Maria Schulz', phone: '0171/1234567' });
    expect(r.decision).toBe('review');
  });
  it('andere Postleitzahl spricht dagegen', () => {
    expect(compareCustomers({ name: 'Maria Schulz', street: 'Hauptstr. 5', postalCode: '80331' }, { name: 'Maria Schulz', street: 'Hauptstraße 5', postalCode: '90402' }).decision).toBe('different');
  });
  it('Normalisierung', () => {
    expect(normalizePhone('+49 (171) 123-4567')).toBe('01711234567');
    expect(normalizeName('Herr Jörg Weiß')).toBe('joerg weiss');
  });
});

describe('CSV', () => {
  it('erkennt Semikolon, BOM und Anführungszeichen', () => {
    expect(parseCsv('﻿a;b\n"x;y";"he said ""hi"""\n')).toEqual([['a', 'b'], ['x;y', 'he said "hi"']]);
  });
  it('Kunden: ungültige Zeilen werden mit Grund abgelehnt', () => {
    const r = readCustomerCsv('Kundennummer;Name;E-Mail;Telefon;PLZ\nK-1;Maria Schulz;maria@example.de;0171 1;80331\nK-2;;kaputt;;\n;;;;\n');
    expect(r.rows).toHaveLength(1);
    expect(r.rejected[0]!.reason).toContain('Ungültige E-Mail');
  });
  it('Angebote: fehlender Netto bleibt leer, nur Brutto wird benannt', () => {
    const r = readQuoteCsv('Angebotsnummer;Kundennummer;Datum;Betrag netto;Betrag brutto;Gültig bis;Titel\nAN-1;K-1;02.03.2026;9.800,00;;31.03.2026;Bad\nAN-2;K-1;03.03.2026;;1.190,00;;Wartung\nAN-3;K-1;;;;;\n');
    expect(r.rows[0]).toMatchObject({ quoteNumber: 'AN-1', amountNetCents: 980000, gaps: [] });
    expect(r.rows[1]!.amountNetCents).toBeNull();
    expect(r.rows[1]!.gaps).toEqual(['amount_net_only_gross', 'valid_until']);
    expect(r.rejected[0]!.reason).toContain('Datum');
  });
  it('fehlende Pflichtspalten werden gemeldet', () => {
    expect(readQuoteCsv('Titel;Betrag\nx;1\n').missingColumns).toEqual(['Angebotsnummer', 'Datum']);
  });
});

describe('Empfehlungen und Wiederholung', () => {
  it('schlägt nur geprüfte Hoster vor, Gmail und Microsoft ehrlich als geplant', () => {
    const t = recommendMailConnection('meister@t-online.de');
    expect(t.kind === 'imap' && t.preset?.host).toBe('secureimap.t-online.de');
    expect(recommendMailConnection('info@huber-sanitaer.de')).toMatchObject({ kind: 'imap', preset: null });
    expect(recommendMailConnection('huber@gmail.com').kind).toBe('planned');
    expect(recommendMailConnection('huber@outlook.de').kind).toBe('planned');
  });
  it('wartet bei Fehlern zunehmend länger', () => {
    const t = new Date('2026-03-02T09:00:00Z');
    expect(nextAttemptAt(t, 0)).toBeNull();
    expect(nextAttemptAt(t, 1)!.getTime() - t.getTime()).toBe(5 * 60_000);
    expect(nextAttemptAt(t, 3)!.getTime() - t.getTime()).toBe(20 * 60_000);
    expect(nextAttemptAt(t, 20)!.getTime() - t.getTime()).toBe(360 * 60_000);
  });
});
