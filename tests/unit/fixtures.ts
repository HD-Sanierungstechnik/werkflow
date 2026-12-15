import type { Customer, FollowUp, Message, Quote, RevenueSettings } from '../../src/domain/types.js';
import { DEFAULT_SETTINGS } from '../../src/domain/types.js';

export const T = '00000000-0000-4000-8000-000000000001';
export const DAY = 24 * 60 * 60 * 1000;

let n = 0;
export function msg(p: Partial<Message> = {}): Message {
  n++;
  return {
    id: `m${n}`, tenantId: T, direction: 'outbound', channel: 'email', externalId: `id${n}@test`, inReplyTo: null, references: [],
    fromAddress: 'info@betrieb.de', toAddresses: ['kunde@example.de'], subject: '', bodyText: '', sentAt: new Date('2026-03-02T09:00:00Z'),
    attachments: [], headers: {}, ...p,
  };
}

export function quote(p: Partial<Quote> = {}): Quote {
  return {
    id: 'q1', tenantId: T, customerId: 'c1', quoteNumber: 'AN-2026-014', title: 'Badsanierung', amountNetCents: null,
    sentAt: new Date('2026-03-02T09:00:00Z'), validUntil: null, sourceMessageId: 'm0', status: 'open', ...p,
  };
}

export function customer(p: Partial<Customer> = {}): Customer {
  return { id: 'c1', tenantId: T, name: 'Maria Schulz', email: 'kunde@example.de', doNotContact: false, ...p };
}

export function followUp(p: Partial<FollowUp> = {}): FollowUp {
  return {
    id: `f${++n}`, tenantId: T, quoteId: 'q1', step: 1, status: 'sent', subject: 'Re: Angebot', bodyText: '...',
    scheduledFor: new Date('2026-03-09T08:00:00Z'), sentAt: new Date('2026-03-09T08:00:00Z'), outboundMessageId: `wf-q1-s1@werkflow.app`,
    createdAt: new Date('2026-03-08T08:00:00Z'), ...p,
  };
}

export const settings: RevenueSettings = { ...DEFAULT_SETTINGS, senderName: 'Thomas Huber', companyName: 'Huber Sanitär', signature: 'Huber Sanitär GmbH' };
