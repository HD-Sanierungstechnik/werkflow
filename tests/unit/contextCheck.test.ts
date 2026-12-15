import { describe, expect, it } from 'vitest';
import { evaluateFollowUp, type FollowUpContext } from '../../src/domain/contextCheck.js';
import { DAY, customer, followUp, msg, quote, settings } from './fixtures.js';

const sentAt = new Date('2026-03-02T09:00:00Z'); // Montag
const quoteMail = msg({ sentAt, subject: 'Angebot AN-2026-014' });

function ctx(p: Partial<FollowUpContext> = {}): FollowUpContext {
  return {
    quote: quote({ sentAt }), customer: customer(), thread: [quoteMail], followUps: [], settings,
    now: new Date(sentAt.getTime() + 6 * DAY), ...p,
  };
}
const inbound = (bodyText: string, daysAfter: number, extra = {}) =>
  msg({ direction: 'inbound', fromAddress: 'Maria Schulz <kunde@example.de>', toAddresses: ['info@betrieb.de'], bodyText, subject: 'Re: Angebot', sentAt: new Date(sentAt.getTime() + daysAfter * DAY), ...extra });

describe('Kontextprüfung: echte Verkaufschance', () => {
  it('fasst nach Ablauf der Wartezeit nach – im Versandfenster', () => {
    const d = evaluateFollowUp(ctx());
    expect(d.action).toBe('create_follow_up');
    expect(d.step).toBe(1);
    expect(d.reasons).toEqual(['DUE']);
    expect(d.scheduledFor!.getTime()).toBeGreaterThanOrEqual(ctx().now.getTime());
  });

  it('wartet, solange die Frist nicht erreicht ist, und nennt den Termin', () => {
    const d = evaluateFollowUp(ctx({ now: new Date(sentAt.getTime() + 2 * DAY) }));
    expect(d.action).toBe('wait');
    expect(d.reasons).toEqual(['NOT_DUE_YET']);
    expect(d.nextCheckAt!.getTime()).toBe(sentAt.getTime() + 5 * DAY);
  });

  it('richtet Schritt 2 am letzten Follow-up aus, nicht am Angebot', () => {
    const f1 = followUp({ sentAt: new Date(sentAt.getTime() + 7 * DAY) });
    expect(evaluateFollowUp(ctx({ followUps: [f1], now: new Date(sentAt.getTime() + 12 * DAY) })).action).toBe('wait');
    const d = evaluateFollowUp(ctx({ followUps: [f1], now: new Date(sentAt.getTime() + 18 * DAY) }));
    expect(d).toMatchObject({ action: 'create_follow_up', step: 2 });
  });

  it('berücksichtigt manuelles Nachfassen des Inhabers als Kontakt', () => {
    const manual = msg({ sentAt: new Date(sentAt.getTime() + 4 * DAY), subject: 'Re: Angebot', bodyText: 'Kurze Nachfrage …' });
    const d = evaluateFollowUp(ctx({ thread: [quoteMail, manual], now: new Date(sentAt.getTime() + 6 * DAY) }));
    expect(d.action).toBe('wait');
  });
});

describe('Kontextprüfung: Kontaktaufnahme wäre unangemessen', () => {
  it.each(['accepted', 'declined', 'withdrawn', 'expired'] as const)('stoppt bei Angebotsstatus %s', (status) => {
    expect(evaluateFollowUp(ctx({ quote: quote({ sentAt, status }) }))).toMatchObject({ action: 'stop', reasons: ['QUOTE_CLOSED'] });
  });

  it('stoppt bei Widerspruch des Kunden', () => {
    expect(evaluateFollowUp(ctx({ customer: customer({ doNotContact: true }) })).reasons).toEqual(['CUSTOMER_OPTED_OUT']);
  });

  it('eskaliert, wenn der Kunde geschrieben hat und auf Antwort wartet', () => {
    const d = evaluateFollowUp(ctx({ thread: [quoteMail, inbound('Ist das Silikon enthalten?', 2)] }));
    expect(d).toMatchObject({ action: 'escalate', reasons: ['CUSTOMER_AWAITING_REPLY'] });
  });

  it('stoppt, wenn das Gespräch persönlich weiterläuft', () => {
    const answer = msg({ sentAt: new Date(sentAt.getTime() + 3 * DAY), subject: 'Re: Angebot', bodyText: 'Ja, ist enthalten.' });
    const d = evaluateFollowUp(ctx({ thread: [quoteMail, inbound('Frage?', 2), answer], now: new Date(sentAt.getTime() + 30 * DAY) }));
    expect(d).toMatchObject({ action: 'stop', reasons: ['CUSTOMER_HAS_RESPONDED'] });
  });

  it('ignoriert Abwesenheitsnotizen als Antwort', () => {
    const ooo = inbound('Bin im Urlaub', 1, { headers: { 'auto-submitted': 'auto-replied' } });
    expect(evaluateFollowUp(ctx({ thread: [quoteMail, ooo] })).action).toBe('create_follow_up');
  });

  it('eskaliert bei Beschwerden im Verlauf – nie automatisch', () => {
    const answer = msg({ sentAt: new Date(sentAt.getTime() + 3 * DAY), bodyText: 'Das tut uns leid.' });
    const d = evaluateFollowUp(ctx({ thread: [quoteMail, inbound('Ich bin sehr unzufrieden, Beschwerde folgt.', 2), answer] }));
    expect(d.reasons).toEqual(['COMPLAINT_IN_THREAD']);
  });

  it('eskaliert nach Unzustellbarkeit', () => {
    const bounce = msg({ direction: 'inbound', fromAddress: 'mailer-daemon@mx.de', subject: 'Undeliverable: Angebot', sentAt: new Date(sentAt.getTime() + 60_000) });
    expect(evaluateFollowUp(ctx({ thread: [quoteMail, bounce] })).reasons).toEqual(['DELIVERY_FAILED']);
  });

  it('eskaliert ohne E-Mail-Adresse', () => {
    expect(evaluateFollowUp(ctx({ customer: customer({ email: null }) })).reasons).toEqual(['MISSING_EMAIL']);
  });

  it('eskaliert bei abgelaufenem Angebot statt alte Preise zu bewerben', () => {
    const d = evaluateFollowUp(ctx({ quote: quote({ sentAt, validUntil: new Date(sentAt.getTime() + 4 * DAY) }) }));
    expect(d.reasons).toEqual(['QUOTE_EXPIRED']);
  });

  it('schreibt beim ersten Verbinden keine uralten Angebote automatisch an', () => {
    const d = evaluateFollowUp(ctx({ now: new Date(sentAt.getTime() + 120 * DAY) }));
    expect(d).toMatchObject({ action: 'escalate', reasons: ['STALE_QUOTE'] });
  });

  it('beendet nach dem letzten Schritt und schlägt Abschluss vor', () => {
    const f = [1, 2, 3].map((step) => followUp({ step, sentAt: new Date(sentAt.getTime() + step * 7 * DAY) }));
    expect(evaluateFollowUp(ctx({ followUps: f, now: new Date(sentAt.getTime() + 60 * DAY) })).reasons).toEqual(['MAX_FOLLOW_UPS_REACHED']);
  });
});

describe('Kontextprüfung: Doppel-Follow-ups', () => {
  it.each(['draft', 'approved', 'sending'] as const)('legt keinen zweiten Entwurf an, solange einer %s ist', (status) => {
    const d = evaluateFollowUp(ctx({ followUps: [followUp({ status, sentAt: null })] }));
    expect(d).toMatchObject({ action: 'wait', reasons: ['FOLLOW_UP_PENDING'] });
  });
  it('wiederholt keinen fehlgeschlagenen Versand eigenmächtig', () => {
    expect(evaluateFollowUp(ctx({ followUps: [followUp({ status: 'failed', sentAt: null })] })).reasons).toEqual(['LAST_FOLLOW_UP_FAILED']);
  });
  it('schlägt nach einem verworfenen Entwurf nichts Neues vor', () => {
    expect(evaluateFollowUp(ctx({ followUps: [followUp({ status: 'cancelled', sentAt: null })] })).reasons).toEqual(['OWNER_DECLINED_FOLLOW_UP']);
  });
  it('ist deterministisch: gleicher Kontext, gleiche Entscheidung', () => {
    expect(evaluateFollowUp(ctx())).toEqual(evaluateFollowUp(ctx()));
  });
});
