import { describe, expect, it } from 'vitest';
import { detectDocument, extractQuoteNumber } from '../../src/domain/quoteDetection.js';
import { msg } from './fixtures.js';

const pdf = (filename: string) => ({ filename, mimeType: 'application/pdf' });

describe('Angebotserkennung', () => {
  it('erkennt ein klassisches Angebot mit PDF, Betreff und Nummer', () => {
    const r = detectDocument(msg({
      subject: 'Ihr Angebot Nr. AN-2026-014 – Badsanierung',
      bodyText: 'Sehr geehrte Frau Schulz,\nanbei erhalten Sie unser Angebot für die Badsanierung.',
      attachments: [pdf('Angebot_AN-2026-014.pdf')],
    }));
    expect(r.verdict).toBe('quote');
    expect(r.quoteNumber).toBe('AN-2026-014');
    expect(r.reasons.length).toBeGreaterThan(2);
  });

  it('erkennt einen Kostenvoranschlag', () => {
    const r = detectDocument(msg({ subject: 'Kostenvoranschlag Dachrinne', attachments: [pdf('KVA_4711.pdf')] }));
    expect(r.verdict).toBe('quote');
  });

  it('legt unklare Fälle zur Prüfung vor statt sie zu übernehmen', () => {
    const r = detectDocument(msg({ subject: 'Unterlagen Badsanierung', bodyText: 'anbei wie besprochen unser Angebot.', attachments: [pdf('scan_001.pdf')] }));
    expect(r.verdict).toBe('needs_review');
  });

  it('ignoriert eingehende Mails', () => {
    const r = detectDocument(msg({ direction: 'inbound', subject: 'Angebot', attachments: [pdf('Angebot.pdf')] }));
    expect(r.verdict).toBe('not_quote');
  });

  it.each([
    ['Rechnung 2026-118', 'Rechnung_2026-118.pdf', 'invoice'],
    ['Auftragsbestätigung zu Angebot AN-2026-014', 'AB_2026.pdf', 'order_confirmation'],
    ['Zahlungserinnerung', 'Mahnung.pdf', 'payment_reminder'],
  ])('unterscheidet andere Geschäftsdokumente: %s', (subject, file, type) => {
    const r = detectDocument(msg({ subject, attachments: [pdf(file)] }));
    expect(r.verdict).toBe('not_quote');
    expect(r.documentType).toBe(type);
  });

  it('wertet Werbung mit dem Wort "Angebot" nicht als Kundenangebot', () => {
    const r = detectDocument(msg({ subject: 'Unser Sonderangebot im März', attachments: [pdf('Angebot_Maerz.pdf')] }));
    expect(r.verdict).toBe('not_quote');
  });

  it('wertet Rundmails an viele Empfänger nicht als Angebot', () => {
    const r = detectDocument(msg({ subject: 'Angebot', toAddresses: ['a@x.de', 'b@x.de', 'c@x.de', 'd@x.de', 'e@x.de'], attachments: [pdf('Angebot.pdf')] }));
    expect(r.verdict).toBe('not_quote');
  });

  it('extrahiert verschiedene Nummernformate', () => {
    expect(extractQuoteNumber('Angebotsnummer: 2026/0042')).toBe('2026/0042');
    expect(extractQuoteNumber('KVA-Nr. 4711')).toBe('4711');
    expect(extractQuoteNumber('Kein Angebot hier')).toBeNull();
  });
});
