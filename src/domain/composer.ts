/**
 * Erstellt Nachfass-Mails aus festen, geprüften Bausteinen.
 *
 * Bewusst KEIN freies KI-Schreiben im MVP: Die Texte enthalten ausschließlich
 * Fakten, die WERKFLOW tatsächlich kennt (Angebotsnummer, Datum, Titel, Absender).
 * Keine erfundenen Rabatte, Fristen, Dringlichkeit oder Anrede nach vermutetem Geschlecht.
 * KI-gestützte Personalisierung ist geplant und wird über dieselbe Schnittstelle
 * mit Faktenprüfung angebunden.
 */
import type { Customer, Quote, RevenueSettings } from './types.js';

export type Tone = 'standard' | 'zurueckhaltend';

export interface ComposeInput {
  step: number;
  totalSteps: number;
  quote: Pick<Quote, 'quoteNumber' | 'title' | 'sentAt'>;
  customer: Pick<Customer, 'name'>;
  originalSubject: string;
  settings: Pick<RevenueSettings, 'addressForm' | 'senderName' | 'companyName' | 'signature' | 'sendWindow'>;
  /** Aus dem Gedächtnis: bestätigte Präferenzen. Überschreiben die Grundeinstellungen. */
  preferences?: {
    tone?: Tone;
    addressForm?: 'sie' | 'du';
  };
}

export interface ComposedMessage {
  subject: string;
  bodyText: string;
  /** Welche Präferenzen den Text beeinflusst haben – für die Nachvollziehbarkeit. */
  appliedPreferences: string[];
}

export function composeFollowUp(input: ComposeInput): ComposedMessage {
  const applied: string[] = [];
  const tone: Tone = input.preferences?.tone ?? 'standard';
  if (input.preferences?.tone) applied.push(`Tonalität: ${tone}`);
  const form = input.preferences?.addressForm ?? input.settings.addressForm;
  if (input.preferences?.addressForm) applied.push(`Anrede: ${form}`);

  const du = form === 'du';
  const name = input.customer.name?.trim();
  const greeting = du ? (name ? `Hallo ${name},` : 'Hallo,') : name ? `Guten Tag ${name},` : 'Guten Tag,';
  const date = new Intl.DateTimeFormat('de-DE', {
    timeZone: input.settings.sendWindow.timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(input.quote.sentAt);
  const ref = input.quote.quoteNumber
    ? `unser Angebot ${input.quote.quoteNumber} vom ${date}`
    : `unser Angebot vom ${date}`;
  const topic = input.quote.title ? ` zu „${input.quote.title}“` : '';
  const isLast = input.step >= input.totalSteps;

  const t = du ? DU : SIE;
  let middle: string;
  if (input.step === 1) {
    middle = tone === 'zurueckhaltend' ? t.firstSoft(ref, topic) : t.first(ref, topic);
  } else if (isLast) {
    middle = t.last(ref, topic);
  } else {
    middle = tone === 'zurueckhaltend' ? t.secondSoft(ref, topic) : t.second(ref, topic);
  }

  const closing = [
    'Viele Grüße',
    input.settings.senderName,
    input.settings.signature.trim() || input.settings.companyName,
  ]
    .filter(Boolean)
    .join('\n');

  const subject = /^(re|aw):/i.test(input.originalSubject.trim())
    ? input.originalSubject.trim()
    : `Re: ${input.originalSubject.trim()}`;

  return { subject, bodyText: `${greeting}\n\n${middle}\n\n${closing}`, appliedPreferences: applied };
}

const SIE = {
  first: (ref: string, topic: string) =>
    `ich wollte kurz nachfragen, ob ${ref}${topic} gut bei Ihnen angekommen ist und ob noch Fragen offen sind.\n\nWenn etwas unklar ist oder Sie Änderungen wünschen, antworten Sie einfach auf diese Mail.`,
  firstSoft: (ref: string, topic: string) =>
    `ich hoffe, ${ref}${topic} ist gut bei Ihnen angekommen. Falls Sie Fragen dazu haben, bin ich gerne für Sie da.`,
  second: (ref: string, topic: string) =>
    `${capitalize(ref)}${topic} liegt Ihnen nun schon eine Weile vor. Passt es für Sie grundsätzlich?\n\nFalls sich an Ihrem Vorhaben etwas geändert hat, genügt auch eine kurze Rückmeldung.`,
  secondSoft: (ref: string, topic: string) =>
    `ich melde mich noch einmal kurz zu ${ref}${topic}. Wenn Sie noch Zeit für die Entscheidung brauchen, ist das selbstverständlich in Ordnung.`,
  last: (ref: string, topic: string) =>
    `ich melde mich ein letztes Mal zu ${ref}${topic}.\n\nWenn das Vorhaben aktuell nicht ansteht, ist das völlig in Ordnung. Dann schließe ich den Vorgang bei uns ab. Sollten Sie später darauf zurückkommen wollen, sind wir gerne für Sie da.`,
};

const DU = {
  first: (ref: string, topic: string) =>
    `ich wollte kurz nachfragen, ob ${ref}${topic} gut bei dir angekommen ist und ob noch Fragen offen sind.\n\nWenn etwas unklar ist oder du Änderungen möchtest, antworte einfach auf diese Mail.`,
  firstSoft: (ref: string, topic: string) =>
    `ich hoffe, ${ref}${topic} ist gut bei dir angekommen. Falls du Fragen dazu hast, melde dich gerne.`,
  second: (ref: string, topic: string) =>
    `${capitalize(ref)}${topic} liegt dir nun schon eine Weile vor. Passt es für dich grundsätzlich?\n\nFalls sich an deinem Vorhaben etwas geändert hat, genügt auch eine kurze Rückmeldung.`,
  secondSoft: (ref: string, topic: string) =>
    `ich melde mich noch einmal kurz zu ${ref}${topic}. Wenn du noch Zeit für die Entscheidung brauchst, ist das natürlich in Ordnung.`,
  last: (ref: string, topic: string) =>
    `ich melde mich ein letztes Mal zu ${ref}${topic}.\n\nWenn das Vorhaben gerade nicht ansteht, ist das völlig in Ordnung. Dann schließe ich den Vorgang bei uns ab. Wenn du später darauf zurückkommen möchtest, sind wir gerne für dich da.`,
};

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
