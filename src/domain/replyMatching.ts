/**
 * Ordnet eine eingehende Nachricht dem richtigen Angebot zu.
 *
 * Reihenfolge nach Verlässlichkeit:
 *  1. E-Mail-Header (In-Reply-To / References) verweisen auf eine bekannte Mail des Vorgangs.
 *  2. Angebotsnummer im Betreff oder neuen Text.
 *  3. Absenderadresse mit genau EINEM offenen Angebot.
 * Mehrdeutige Fälle werden nie geraten, sondern dem Inhaber vorgelegt.
 */
import type { Message } from './types.js';
import { normalizeEmail, normalizeMessageId, normalizeText, stripQuotedReply } from './text.js';

export interface QuoteCandidate {
  quoteId: string;
  quoteNumber: string | null;
  customerEmail: string | null;
  isOpen: boolean;
  /** Message-IDs aller ausgehenden Mails dieses Vorgangs (Angebot + Nachfass-Mails). */
  knownMessageIds: string[];
}

export type MatchMethod = 'header' | 'quote_number' | 'sender' | 'none' | 'ambiguous';

export interface MatchResult {
  quoteId: string | null;
  method: MatchMethod;
  candidates: string[];
}

export function matchReplyToQuote(
  message: Pick<Message, 'inReplyTo' | 'references' | 'subject' | 'bodyText' | 'fromAddress'>,
  candidates: QuoteCandidate[],
): MatchResult {
  const refs = new Set(
    [message.inReplyTo, ...message.references].filter((r): r is string => !!r).map(normalizeMessageId),
  );
  if (refs.size > 0) {
    const byHeader = candidates.filter((c) => c.knownMessageIds.some((id) => refs.has(normalizeMessageId(id))));
    const unique = unique1(byHeader);
    if (unique) return { quoteId: unique, method: 'header', candidates: [unique] };
    if (byHeader.length > 1) return ambiguous(byHeader);
  }

  const searchable = normalizeText(`${message.subject}\n${stripQuotedReply(message.bodyText)}`);
  const byNumber = candidates.filter(
    (c) => c.quoteNumber && containsToken(searchable, normalizeText(c.quoteNumber)),
  );
  const uniqueNumber = unique1(byNumber);
  if (uniqueNumber) return { quoteId: uniqueNumber, method: 'quote_number', candidates: [uniqueNumber] };
  if (byNumber.length > 1) return ambiguous(byNumber);

  const sender = normalizeEmail(message.fromAddress);
  const bySender = candidates.filter((c) => c.isOpen && c.customerEmail && normalizeEmail(c.customerEmail) === sender);
  const uniqueSender = unique1(bySender);
  if (uniqueSender) return { quoteId: uniqueSender, method: 'sender', candidates: [uniqueSender] };
  if (bySender.length > 1) return ambiguous(bySender);

  return { quoteId: null, method: 'none', candidates: [] };
}

function unique1(list: QuoteCandidate[]): string | null {
  const ids = [...new Set(list.map((c) => c.quoteId))];
  return ids.length === 1 ? (ids[0] as string) : null;
}

function ambiguous(list: QuoteCandidate[]): MatchResult {
  return { quoteId: null, method: 'ambiguous', candidates: [...new Set(list.map((c) => c.quoteId))] };
}

function containsToken(haystack: string, token: string): boolean {
  if (!token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
}
