/**
 * Analyse eingehender Antworten.
 *
 * Grundregel: Jede echte menschliche Antwort stoppt das automatische Nachfassen.
 * Die Klassifikation bestimmt nur, WIE der Vorgang dem Inhaber vorgelegt wird.
 * Statusänderungen am Angebot (gewonnen/verloren) werden vorgeschlagen, nicht
 * eigenmächtig gesetzt – mit Ausnahme des Widerspruchs gegen Kontaktaufnahme,
 * der sofort und ohne Rückfrage wirkt.
 */
import type { Message } from './types.js';
import { normalizeEmail, normalizeText, stripQuotedReply } from './text.js';

export type ReplyIntent =
  | 'opt_out'
  | 'complaint'
  | 'declined'
  | 'accepted'
  | 'postponed'
  | 'price_objection'
  | 'question'
  | 'unknown';

export type MessageNature = 'human' | 'auto_reply' | 'bounce';

export interface ReplyAnalysis {
  nature: MessageNature;
  intent: ReplyIntent | null; // null bei automatischen Nachrichten
  signals: string[];
  /** Text ohne zitierten Verlauf – Grundlage der Bewertung. */
  newText: string;
}

const PATTERNS: Array<{ intent: ReplyIntent; patterns: RegExp[] }> = [
  {
    intent: 'opt_out',
    patterns: [
      /keine (weiteren )?(e-?mails|mails|nachrichten|werbung|erinnerungen)/,
      /(nicht mehr|nie wieder) (kontaktieren|anschreiben|anrufen|schreiben)/,
      /\b(abmelden|austragen)\b/,
      /hoeren sie auf,? mir zu schreiben/,
      /widerspreche[^.]{0,40}(kontakt|verwendung|nutzung)/,
    ],
  },
  {
    intent: 'complaint',
    patterns: [
      /\b(reklamation|beschwerde|reklamiere|beschwere)/,
      /\bunzufrieden/,
      /\b(rechtsanwalt|anwalt|verbraucherzentrale|gericht)\b/,
      /\b(frechheit|unverschaemt|unserioes|belaestigung)/,
      /\b(schaden|mangel|maengel)\b.{0,40}\b(verursacht|entstanden|festgestellt)/,
    ],
  },
  {
    intent: 'declined',
    patterns: [
      /kein (weiteres )?interesse/,
      /(fuer|an) (einen |eine )?(anderen|andere|anderes) (anbieter|firma|betrieb|handwerker|unternehmen)/,
      /(anderweitig|woanders) (vergeben|beauftragt|entschieden)/,
      /(haben|hat) sich (erledigt|zerschlagen)/,
      /(nehmen|werden) (das|ihr|dein|euer) angebot nicht an/,
      /\b(absagen|absage|sagen ab|sage ab)\b/,
      /nicht mehr aktuell/,
      /(projekt|vorhaben|bauvorhaben) (wird|ist) (nicht|abgesagt|gestrichen)/,
      /(verzichten|entschieden uns dagegen|uns dagegen entschieden)/,
    ],
  },
  {
    intent: 'accepted',
    patterns: [
      /(nehmen|nehme) (das|ihr|dein|euer) angebot (gerne )?an/,
      /\bauftrag (erteilen|erteile|erteilt|vergeben)/,
      /(erteilen|erteile|geben|gebe) (wir |ich )?(ihnen|euch|dir) (hiermit )?den auftrag/,
      /(moechten|wollen|moechte|will) (sie|euch|dich) (gerne )?(beauftragen|damit beauftragen)/,
      /\bbeauftragen (sie|euch|dich)\b/,
      /\b(zusage|sagen zu|sage zu)\b/,
      /(wann|ab wann) (koennen|koennten|koennt) (sie|ihr|du) (anfangen|beginnen|loslegen)/,
      /\bangebot (ist )?(angenommen|unterschrieben)/,
      /\b(machen wir so|einverstanden)\b/,
    ],
  },
  {
    intent: 'postponed',
    patterns: [
      /(melde|melden) (mich|uns) (noch|wieder|spaeter|nochmal|im|in|naechste)/,
      /\b(im|ab) (fruehjahr|fruehling|sommer|herbst|winter|naechsten jahr|neuen jahr)/,
      /(brauchen|benoetigen) (noch )?(etwas |ein wenig )?(zeit|bedenkzeit)/,
      /\b(derzeit|momentan|aktuell|im moment) (noch )?nicht\b/,
      /(verschieben|verschoben|zurueckgestellt)/,
    ],
  },
  {
    intent: 'price_objection',
    patterns: [
      /\b(zu teuer|zu hoch|teurer als|guenstiger)\b/,
      /\b(preisnachlass|rabatt|skonto|nachlass|verhandeln|verhandlungsspielraum)\b/,
      /(anderes|anderen|zweites|weiteres) angebot (eingeholt|vorliegen|liegt)/,
    ],
  },
  {
    intent: 'question',
    patterns: [
      /\?/,
      /\b(frage|fragen|rueckfrage)\b/,
      /\b(koennten sie|koennen sie|koennt ihr|kannst du)\b/,
      /\b(ist|sind) .{0,40} (enthalten|inbegriffen|inklusive)/,
    ],
  },
];

const AUTO_SUBJECT =
  /^(abwesenheitsnotiz|automatische antwort|auto(matic)? reply|autoreply|out of office|abwesend|ich bin (derzeit )?nicht im buero)/;
const BOUNCE_SENDER = /^(mailer-daemon|postmaster)@/;
const BOUNCE_SUBJECT =
  /(unzustellbar|undeliverable|delivery status notification|mail delivery failed|returned mail|zustellung fehlgeschlagen)/;

export function detectNature(message: Pick<Message, 'fromAddress' | 'subject' | 'headers'>): MessageNature {
  const from = normalizeEmail(message.fromAddress);
  const subject = normalizeText(message.subject);
  if (BOUNCE_SENDER.test(from) || BOUNCE_SUBJECT.test(subject)) return 'bounce';
  const h = message.headers;
  const autoSubmitted = h['auto-submitted']?.toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return 'auto_reply';
  if (h['x-autoreply'] || h['x-autorespond'] || h['x-auto-response-suppress']?.toLowerCase() === 'all') {
    return 'auto_reply';
  }
  const precedence = h['precedence']?.toLowerCase();
  if (precedence && ['auto_reply', 'bulk', 'junk'].includes(precedence)) return 'auto_reply';
  if (AUTO_SUBJECT.test(subject.replace(/^(re|aw|wg|fw|fwd):\s*/, ''))) return 'auto_reply';
  return 'human';
}

export function classifyIntent(text: string): { intent: ReplyIntent; signals: string[] } {
  const normalized = normalizeText(text);
  if (!normalized) return { intent: 'unknown', signals: ['Leere Antwort.'] };
  for (const group of PATTERNS) {
    const hits = group.patterns.filter((p) => p.test(normalized));
    if (hits.length > 0) {
      return { intent: group.intent, signals: hits.map((h) => `Muster ${h.source}`) };
    }
  }
  return { intent: 'unknown', signals: ['Kein bekanntes Muster – Inhaber entscheidet.'] };
}

export function analyzeReply(
  message: Pick<Message, 'fromAddress' | 'subject' | 'headers' | 'bodyText'>,
): ReplyAnalysis {
  const nature = detectNature(message);
  const newText = stripQuotedReply(message.bodyText);
  if (nature !== 'human') {
    return { nature, intent: null, signals: [`Automatische Nachricht (${nature}).`], newText };
  }
  const { intent, signals } = classifyIntent(newText);
  return { nature, intent, signals, newText };
}

/** Was das System als Reaktion auf eine Antwort tut. Rein deklarativ, ausgeführt im Service. */
export interface ReplyConsequence {
  cancelPendingFollowUps: boolean;
  markCustomerDoNotContact: boolean;
  /** Vorschlag an den Inhaber – wird nicht automatisch gesetzt. */
  suggestedQuoteStatus: 'accepted' | 'declined' | null;
  ownerAttention: 'urgent' | 'normal' | 'none';
  summary: string;
}

export function consequenceOf(analysis: ReplyAnalysis): ReplyConsequence {
  if (analysis.nature === 'auto_reply') {
    return {
      cancelPendingFollowUps: false,
      markCustomerDoNotContact: false,
      suggestedQuoteStatus: null,
      ownerAttention: 'none',
      summary: 'Automatische Antwort (z. B. Abwesenheitsnotiz) – zählt nicht als Rückmeldung.',
    };
  }
  if (analysis.nature === 'bounce') {
    return {
      cancelPendingFollowUps: true,
      markCustomerDoNotContact: false,
      suggestedQuoteStatus: null,
      ownerAttention: 'normal',
      summary: 'E-Mail konnte nicht zugestellt werden. Adresse prüfen, Nachfassen pausiert.',
    };
  }
  const base = { cancelPendingFollowUps: true, markCustomerDoNotContact: false };
  switch (analysis.intent) {
    case 'opt_out':
      return {
        ...base,
        markCustomerDoNotContact: true,
        suggestedQuoteStatus: null,
        ownerAttention: 'normal',
        summary: 'Kunde wünscht keine weitere Kontaktaufnahme. Automatisch gesperrt.',
      };
    case 'complaint':
      return {
        ...base,
        suggestedQuoteStatus: null,
        ownerAttention: 'urgent',
        summary: 'Beschwerde oder kritische Nachricht. Bitte persönlich antworten.',
      };
    case 'declined':
      return {
        ...base,
        suggestedQuoteStatus: 'declined',
        ownerAttention: 'normal',
        summary: 'Kunde hat voraussichtlich abgesagt. Bitte bestätigen.',
      };
    case 'accepted':
      return {
        ...base,
        suggestedQuoteStatus: 'accepted',
        ownerAttention: 'urgent',
        summary: 'Kunde möchte voraussichtlich beauftragen. Bitte zeitnah bestätigen.',
      };
    case 'postponed':
      return {
        ...base,
        suggestedQuoteStatus: null,
        ownerAttention: 'normal',
        summary: 'Kunde möchte sich später melden. Wiedervorlage festlegen.',
      };
    case 'price_objection':
      return {
        ...base,
        suggestedQuoteStatus: null,
        ownerAttention: 'urgent',
        summary: 'Einwand zum Preis. Ein persönlicher Anruf hat hier die besten Chancen.',
      };
    case 'question':
      return {
        ...base,
        suggestedQuoteStatus: null,
        ownerAttention: 'urgent',
        summary: 'Kunde hat eine Rückfrage und wartet auf Antwort.',
      };
    default:
      return {
        ...base,
        suggestedQuoteStatus: null,
        ownerAttention: 'normal',
        summary: 'Kunde hat geantwortet. Inhalt bitte selbst prüfen.',
      };
  }
}
