/**
 * Erkennung von Angeboten in ausgehender Geschäftskommunikation.
 *
 * Regelbasiert und erklärbar: Jede Entscheidung liefert die Gründe mit, damit der
 * Inhaber nachvollziehen kann, warum WERKFLOW eine Mail als Angebot einstuft.
 * Unsichere Fälle werden NICHT automatisch übernommen, sondern zur Prüfung vorgelegt.
 */
import type { Message } from './types.js';
import { normalizeText } from './text.js';

export type DocumentType =
  | 'quote'
  | 'order_confirmation'
  | 'invoice'
  | 'payment_reminder'
  | 'other';

export type DetectionVerdict = 'quote' | 'needs_review' | 'not_quote';

export interface DetectionResult {
  documentType: DocumentType;
  verdict: DetectionVerdict;
  /** 0..1, heuristischer Wert – keine Wahrscheinlichkeit im statistischen Sinn. */
  score: number;
  quoteNumber: string | null;
  reasons: string[];
}

export const QUOTE_THRESHOLD = 0.6;
export const REVIEW_THRESHOLD = 0.35;
/** Ab so vielen Empfängern handelt es sich eher um einen Rundbrief als um ein Angebot. */
export const MAX_RECIPIENTS_FOR_QUOTE = 4;

const QUOTE_WORD = /\b(angebot|kostenvoranschlag|kva|offerte)/;
const QUOTE_ATTACHMENT = /(angebot|kostenvoranschlag|kva|offerte)/;
const QUOTE_BODY_PHRASES: RegExp[] = [
  /(anbei|im anhang|beigefuegt|als anlage)[^.]{0,60}(angebot|kostenvoranschlag)/,
  /(unser|unseren|das|mein|ihr)e?s? (gewuenschte[sn]? )?(angebot|kostenvoranschlag)[^.]{0,40}(fuer|zu|ueber|zum|zur)/,
  /(sende|senden|schicke|schicken|uebersende|uebersenden)[^.]{0,40}(angebot|kostenvoranschlag)/,
];
const NEGATIVE_TYPES: Array<{ type: Exclude<DocumentType, 'quote' | 'other'>; pattern: RegExp }> = [
  { type: 'order_confirmation', pattern: /\bauftragsbestaetigung|\bauftragsbestatigung|\bauftrag bestaetigt/ },
  { type: 'payment_reminder', pattern: /\b(mahnung|zahlungserinnerung)/ },
  { type: 'invoice', pattern: /\b(rechnung|schlussrechnung|abschlagsrechnung|teilrechnung)\b/ },
];
/** Werbliche Nutzung des Wortes "Angebot" – kein Kundenangebot. */
const PROMO_PATTERN = /\b(sonderangebot|angebot des monats|newsletter|rabattaktion|nur fuer kurze zeit)/;

const QUOTE_NUMBER_PATTERN =
  /(?:angebot|angebots|kostenvoranschlag|kva)[\s-]*(?:nr\.?|nummer|no\.?|#)?\s*[:.]?\s*([a-z]{0,4}[-/]?\d[\d\-/]{2,14}\d)/i;

export function extractQuoteNumber(text: string): string | null {
  const m = text.match(QUOTE_NUMBER_PATTERN);
  return m?.[1] ? m[1].toUpperCase() : null;
}

export function detectDocument(message: Pick<
  Message,
  'direction' | 'subject' | 'bodyText' | 'attachments' | 'toAddresses'
>): DetectionResult {
  const reasons: string[] = [];
  const subject = normalizeText(message.subject);
  const body = normalizeText(message.bodyText);
  const attachmentNames = message.attachments.map((a) => normalizeText(a.filename));

  if (message.direction !== 'outbound') {
    return {
      documentType: 'other',
      verdict: 'not_quote',
      score: 0,
      quoteNumber: null,
      reasons: ['Eingehende Nachricht: Angebote werden nur in vom Betrieb versendeten Mails gesucht.'],
    };
  }

  // Andere Geschäftsdokumente zuerst: Betreff und Anhänge sind hier eindeutiger als der Text.
  const headline = [subject, ...attachmentNames].join(' ');
  for (const neg of NEGATIVE_TYPES) {
    if (neg.pattern.test(headline)) {
      return {
        documentType: neg.type,
        verdict: 'not_quote',
        score: 0,
        quoteNumber: extractQuoteNumber(`${message.subject}\n${message.bodyText}`),
        reasons: [`Betreff oder Anhang weist auf ${labelFor(neg.type)} hin.`],
      };
    }
  }

  if (PROMO_PATTERN.test(subject) || PROMO_PATTERN.test(body)) {
    return {
      documentType: 'other',
      verdict: 'not_quote',
      score: 0,
      quoteNumber: null,
      reasons: ['Werbliche Formulierung (z. B. Sonderangebot/Newsletter), kein individuelles Angebot.'],
    };
  }

  if (message.toAddresses.length > MAX_RECIPIENTS_FOR_QUOTE) {
    return {
      documentType: 'other',
      verdict: 'not_quote',
      score: 0,
      quoteNumber: null,
      reasons: [`An ${message.toAddresses.length} Empfänger verschickt – eher Rundmail als Angebot.`],
    };
  }

  let score = 0;
  const pdfQuote = message.attachments.some(
    (a) => QUOTE_ATTACHMENT.test(normalizeText(a.filename)) && /pdf/i.test(a.mimeType + a.filename),
  );
  if (pdfQuote) {
    score += 0.5;
    reasons.push('PDF-Anhang mit Angebotsbezeichnung im Dateinamen.');
  } else if (message.attachments.some((a) => /pdf/i.test(a.mimeType + a.filename))) {
    score += 0.1;
    reasons.push('PDF-Anhang vorhanden.');
  }
  if (QUOTE_WORD.test(subject)) {
    score += 0.3;
    reasons.push('Betreff enthält "Angebot" oder "Kostenvoranschlag".');
  }
  if (QUOTE_BODY_PHRASES.some((p) => p.test(body))) {
    score += 0.3;
    reasons.push('Text enthält typische Angebotsformulierung (z. B. "anbei unser Angebot").');
  }
  const quoteNumber = extractQuoteNumber(`${message.subject}\n${message.bodyText}\n${message.attachments.map((a) => a.filename).join('\n')}`);
  if (quoteNumber) {
    score += 0.15;
    reasons.push(`Angebotsnummer erkannt: ${quoteNumber}.`);
  }

  score = Math.min(1, Math.round(score * 100) / 100);
  const verdict: DetectionVerdict =
    score >= QUOTE_THRESHOLD ? 'quote' : score >= REVIEW_THRESHOLD ? 'needs_review' : 'not_quote';
  if (verdict === 'needs_review') {
    reasons.push('Nicht eindeutig: wird dem Inhaber zur Bestätigung vorgelegt, nicht automatisch übernommen.');
  }

  return {
    documentType: verdict === 'not_quote' ? 'other' : 'quote',
    verdict,
    score,
    quoteNumber,
    reasons,
  };
}

function labelFor(type: DocumentType): string {
  switch (type) {
    case 'order_confirmation':
      return 'eine Auftragsbestätigung';
    case 'invoice':
      return 'eine Rechnung';
    case 'payment_reminder':
      return 'eine Mahnung/Zahlungserinnerung';
    default:
      return 'ein anderes Dokument';
  }
}
