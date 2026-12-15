import { describe, expect, it } from 'vitest';
import { analyzeReply, consequenceOf } from '../../src/domain/replyAnalysis.js';
import { matchReplyToQuote, type QuoteCandidate } from '../../src/domain/replyMatching.js';
import { stripQuotedReply } from '../../src/domain/text.js';

const reply = (bodyText: string, extra: Partial<{ subject: string; fromAddress: string; headers: Record<string, string> }> = {}) =>
  analyzeReply({ subject: 'Re: Angebot', fromAddress: 'kunde@example.de', headers: {}, bodyText, ...extra });

describe('Antwortanalyse', () => {
  it.each([
    ['Wir nehmen Ihr Angebot gerne an. Wann können Sie anfangen?', 'accepted'],
    ['Hiermit erteilen wir Ihnen den Auftrag.', 'accepted'],
    ['Wir haben uns für einen anderen Anbieter entschieden.', 'declined'],
    ['Danke, hat sich erledigt.', 'declined'],
    ['Wir melden uns im Frühjahr noch einmal.', 'postponed'],
    ['Das ist uns leider zu teuer. Geht da preislich noch was?', 'price_objection'],
    ['Ist die Entsorgung der alten Fliesen enthalten?', 'question'],
    ['Bitte keine weiteren E-Mails mehr.', 'opt_out'],
    ['Ich bin mit der bisherigen Arbeit sehr unzufrieden und möchte mich beschweren.', 'complaint'],
    ['Okay.', 'unknown'],
  ])('"%s" → %s', (text, intent) => {
    expect(reply(text).intent).toBe(intent);
  });

  it('bewertet nur den neuen Text, nicht den zitierten Verlauf', () => {
    const body = 'Danke, hat sich erledigt.\n\nAm 02.03.2026 um 10:00 schrieb Huber Sanitär:\n> Wann können Sie anfangen? Wir nehmen das Angebot an';
    expect(stripQuotedReply(body)).toBe('Danke, hat sich erledigt.');
    expect(reply(body).intent).toBe('declined');
  });

  it('erkennt Abwesenheitsnotizen über Header und Betreff – sie zählen nicht als Antwort', () => {
    const a = reply('Ich bin bis 20.03. nicht im Büro.', { headers: { 'auto-submitted': 'auto-replied' } });
    expect(a.nature).toBe('auto_reply');
    expect(consequenceOf(a).cancelPendingFollowUps).toBe(false);
    expect(reply('...', { subject: 'Abwesenheitsnotiz: Re: Angebot' }).nature).toBe('auto_reply');
  });

  it('erkennt Unzustellbarkeitsmeldungen', () => {
    expect(reply('Delivery failed', { fromAddress: 'MAILER-DAEMON@mx.example.de' }).nature).toBe('bounce');
  });

  it('jede echte Antwort stoppt das Nachfassen; Widerspruch sperrt den Kunden', () => {
    for (const text of ['Danke!', 'Wir nehmen das Angebot an', 'Wir melden uns später']) {
      expect(consequenceOf(reply(text)).cancelPendingFollowUps).toBe(true);
    }
    const optOut = consequenceOf(reply('Bitte nicht mehr kontaktieren.'));
    expect(optOut.markCustomerDoNotContact).toBe(true);
  });

  it('setzt Angebotsstatus nie selbst, sondern schlägt ihn vor', () => {
    expect(consequenceOf(reply('Wir nehmen das Angebot an')).suggestedQuoteStatus).toBe('accepted');
  });
});

describe('Zuordnung von Antworten zu Angeboten', () => {
  const cands: QuoteCandidate[] = [
    { quoteId: 'q1', quoteNumber: 'AN-14', customerEmail: 'kunde@example.de', isOpen: true, knownMessageIds: ['quote1@betrieb.de', 'wf-q1-s1@werkflow.app'] },
    { quoteId: 'q2', quoteNumber: 'AN-15', customerEmail: 'kunde@example.de', isOpen: true, knownMessageIds: ['quote2@betrieb.de'] },
    { quoteId: 'q3', quoteNumber: 'AN-16', customerEmail: 'andere@example.de', isOpen: true, knownMessageIds: ['quote3@betrieb.de'] },
  ];
  const base = { inReplyTo: null, references: [] as string[], subject: 'Frage', bodyText: 'Hallo', fromAddress: 'kunde@example.de' };

  it('nutzt E-Mail-Header als verlässlichstes Signal', () => {
    expect(matchReplyToQuote({ ...base, inReplyTo: '<wf-q1-s1@werkflow.app>' }, cands)).toMatchObject({ quoteId: 'q1', method: 'header' });
  });
  it('nutzt die Angebotsnummer, wenn Header fehlen', () => {
    expect(matchReplyToQuote({ ...base, subject: 'Zu AN-15' }, cands)).toMatchObject({ quoteId: 'q2', method: 'quote_number' });
  });
  it('verwechselt AN-1 nicht mit AN-15', () => {
    expect(matchReplyToQuote({ ...base, subject: 'AN-1' }, cands).method).not.toBe('quote_number');
  });
  it('rät nicht bei mehreren offenen Angeboten desselben Kunden', () => {
    expect(matchReplyToQuote(base, cands)).toMatchObject({ quoteId: null, method: 'ambiguous', candidates: ['q1', 'q2'] });
  });
  it('ordnet über die Absenderadresse zu, wenn sie eindeutig ist', () => {
    expect(matchReplyToQuote({ ...base, fromAddress: 'Andere <ANDERE@example.de>' }, cands)).toMatchObject({ quoteId: 'q3', method: 'sender' });
  });
});
