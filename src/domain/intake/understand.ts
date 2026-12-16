/**
 * Anfrageverständnis für SHK-Betriebe (regelbasiert, deutsch, erklärbar).
 *
 * Jede erkannte Angabe trägt Quelle, Konfidenz und Fundstelle. Was nicht eindeutig im Text oder
 * in einem Formularfeld steht, bleibt leer. Es wird nichts ergänzt, geraten oder „plausibel gemacht“.
 */
import { toE164 } from '../phone.js';
import { normalizeEmail, stripQuotedReply } from '../text.js';

export const CATEGORIES = [
  'gas_smell', 'water_leak', 'heating_failure', 'hot_water_failure', 'blockage', 'heating_maintenance',
  'heat_pump', 'heating_replacement', 'bathroom_renovation', 'sanitary_repair', 'other',
] as const;
export type IntakeCategory = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<IntakeCategory, string> = {
  gas_smell: 'Gasgeruch',
  water_leak: 'Wasserschaden / Rohrbruch',
  heating_failure: 'Heizungsausfall',
  hot_water_failure: 'Kein Warmwasser',
  blockage: 'Verstopfung',
  heating_maintenance: 'Heizungswartung',
  heat_pump: 'Wärmepumpe',
  heating_replacement: 'Heizungstausch',
  bathroom_renovation: 'Badsanierung',
  sanitary_repair: 'Sanitär-Reparatur',
  other: 'Sonstiges',
};

/** Leistungen, die einen Einsatz vor Ort brauchen (Adresse nötig). */
export const ON_SITE: ReadonlySet<IntakeCategory> = new Set(CATEGORIES.filter((c) => c !== 'other'));

export type Priority = 'emergency' | 'urgent' | 'normal' | 'non_binding';
export const PRIORITY_ORDER: Priority[] = ['non_binding', 'normal', 'urgent', 'emergency'];
export const PRIORITY_LABELS: Record<Priority, string> = { emergency: 'Notfall', urgent: 'Dringend', normal: 'Normal', non_binding: 'Unverbindlich' };
export const priorityAtLeast = (p: Priority, min: Priority) => PRIORITY_ORDER.indexOf(p) >= PRIORITY_ORDER.indexOf(min);

export type FieldName = 'name' | 'email' | 'phone' | 'street' | 'postal_code' | 'city' | 'service' | 'problem' | 'timeframe' | 'heating_system' | 'size' | 'location_in_building';
export type SourceKind = 'form_field' | 'customer_stated' | 'sender_header' | 'customer_record' | 'staff_note' | 'memory';
export interface FieldValue {
  value: string;
  source: { kind: SourceKind; ref: string | null; channel?: string };
  confidence: number;
  evidence?: string;
}
export type Fields = Partial<Record<FieldName, FieldValue>>;

export interface InquiryText {
  channel: 'email' | 'web_form' | 'whatsapp' | 'phone_note';
  /** Verweis auf die Quelle, z. B. message:<id>. */
  ref: string;
  subject?: string | null;
  text: string;
  sender?: { name?: string | null; email?: string | null; phone?: string | null };
  /** Ausdrücklich ausgefüllte Formularfelder (höchste Verlässlichkeit). */
  form?: Partial<Record<'name' | 'email' | 'phone' | 'street' | 'postal_code' | 'city' | 'service' | 'timeframe', string>>;
  attachments?: { filename: string; mimeType: string }[];
  receivedAt: Date;
}

export interface Understanding {
  fields: Fields;
  category: IntakeCategory;
  categoryEvidence: string | null;
  priority: Priority;
  priorityReasons: string[];
  nonBinding: boolean;
  existingCustomerSignals: string[];
  photos: number;
  documents: number;
  /** Text ohne zitierte Vorgeschichte und Grußformel. */
  problem: string;
}

const lineOf = (text: string, index: number) => {
  const start = text.lastIndexOf('\n', index) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end === -1 ? undefined : end).trim().slice(0, 160);
};

// Reihenfolge = Vorrang. Notfälle zuerst.
const CATEGORY_RULES: Array<[IntakeCategory, RegExp]> = [
  ['gas_smell', /\b(gasgeruch|riecht (es )?(stark )?nach gas|gas riecht|gasleck|co[- ]?melder|kohlenmonoxid)/i],
  ['water_leak', /\b(rohrbruch|wasserrohrbruch|wasserschaden|wasser (läuft|tritt|kommt|spritzt|steht)|überschwemm|unter wasser|leck(age)?\b|undicht|tropft)/i],
  ['heating_failure', /\b(heizung|therme|kessel|brenner|heizkörper)\b[^.\n]{0,60}\b(aus(gefallen|gegangen)?|kaputt|defekt|geht nicht|funktioniert nicht|springt nicht an|störung|kalt|fehler)|\b(keine heizung|heizungsausfall|wohnung (ist )?kalt|störung (an )?der (heizung|therme))/i],
  ['hot_water_failure', /\b(kein(e)? warm(es)? ?wasser|warmwasser (geht|funktioniert) nicht|boiler (defekt|kaputt)|durchlauferhitzer (defekt|kaputt|geht nicht))/i],
  ['blockage', /\b(verstopf|abfluss (ist )?(zu|dicht)|läuft nicht ab|rohrreinigung)/i],
  ['heating_maintenance', /\b(wartung|heizungscheck|jahresinspektion|inspektion der (heizung|therme)|abgasmessung)/i],
  ['heat_pump', /\bw(ä|ae)rmepumpe/i],
  ['heating_replacement', /\b(neue heizung|heizung(s)?(tausch|erneuerung|modernisierung)|(öl|gas)?heizung\b[^.\n]{0,30}\b(austauschen|erneuern|tauschen|ersetzen|modernisieren))/i],
  ['bathroom_renovation', /\b(badsanierung|badrenovierung|badumbau|neues bad|barrierefreies bad|bodengleiche dusche)|\b(bad|badezimmer)\b[^.\n]{0,30}\b(sanier|renovier|umbau|umbauen|modernisier|erneuer)/i],
  ['sanitary_repair', /\b(wasserhahn|armatur|spülkasten|toilette|wc|siphon|dusche|waschbecken)\b[^.\n]{0,40}\b(defekt|kaputt|tropft|undicht|läuft|wechseln|tauschen)/i],
];

const EMERGENCY_REASONS: Array<[RegExp, string]> = [
  [/\b(gasgeruch|riecht (es )?(stark )?nach gas|gas riecht|gasleck)/i, 'Gasgeruch gemeldet'],
  [/\b(co[- ]?melder|kohlenmonoxid)/i, 'CO-Melder / Kohlenmonoxid'],
  [/\b(rohrbruch|wasserrohrbruch|wasser (läuft|tritt|spritzt|steht)|überschwemm|unter wasser)/i, 'Wasser tritt aus'],
];
const URGENT_REASONS: Array<[RegExp, string]> = [
  [/\b(dringend|sofort|schnellstmöglich|so schnell wie möglich|asap|eilt|notdienst|heute noch)/i, 'Kunde bittet um schnelle Hilfe'],
  [/\b(baby|säugling|kleinkind|kleine kinder|pflegebedürftig|ältere|senior|krank im bett)/i, 'Gefährdete Personen im Haushalt erwähnt'],
  [/\b(kein(e)? warm(es)? ?wasser)/i, 'Kein Warmwasser'],
  [/\b(tropft|undicht|leck)/i, 'Undichtigkeit gemeldet'],
];
const NON_BINDING = /\b(unverbindlich|grob(e)? (kosten|preis|einschätzung)|ungefähr (was|wie viel)|was (würde|kostet) (das|so etwas|sowas) (ungefähr|in etwa)|richtpreis|preisvorstellung|nur mal (fragen|informieren)|erstmal informieren|irgendwann|in den nächsten jahren|perspektivisch)/i;
const EXISTING = /\b(ihr (monteur|mitarbeiter|kollege|techniker)|letzte(n)? woche bei (uns|mir)|sie waren (letzte|vor)|auftrag(snummer)?\s*(nr\.?)?\s*\d|rechnung(snummer)?\s*(nr\.?)?\s*\d|garantie|gewährleistung|nacharbeit|reklamation|wie besprochen|unser(em)? termin)/i;

const TIMEFRAME: RegExp[] = [
  /\b(heute( noch)?|morgen( früh| vormittag| nachmittag)?|übermorgen)\b/i,
  /\b(diese|nächste|kommende|übernächste) woche\b/i,
  /\b(am |ab |bis )?(montag|dienstag|mittwoch|donnerstag|freitag|samstag)( vormittag| nachmittag)?\b/i,
  /\b(bis|ab|vor|nach) (dem |zum )?\d{1,2}\.\d{1,2}\.(\d{2,4})?/i,
  /\b(im|ab|bis|anfang|mitte|ende) (januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember)( \d{4})?\b/i,
  /\b(im |ab |bis )?(frühjahr|sommer|herbst|winter)( \d{4})?\b/i,
  /\b(zeitnah|so schnell wie möglich|schnellstmöglich|in den nächsten (tagen|wochen))\b/i,
  /\b(vormittags|nachmittags|abends|nach \d{1,2} uhr|ab \d{1,2} uhr)\b/i,
];
const HEATING_SYSTEM = /\b(gas(therme|heizung|brennwert)?|öl(heizung|brenner)?|wärmepumpe|pellet|fernwärme|nachtspeicher|viessmann|vaillant|buderus|junkers|bosch|wolf|weishaupt|brötje|remeha|stiebel|fehler(code|meldung)?\s*[a-z]?\d+)\b/i;
const SIZE = /\b(\d{1,3}(?:[.,]\d)?)\s*(m²|m2|qm|quadratmeter)/i;
const LOCATION_IN_BUILDING = /\b(küche|bad(ezimmer)?|gäste-?wc|wc|toilette|keller|dusche|waschbecken|spüle|waschmaschine|hauptleitung)\b/i;

const PHONE = /(?:\+49|0049|\b0)[\s/-]?\(?\d{2,5}\)?(?:[\s/-]?\d){5,12}\b/;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const STREET = /\b([A-ZÄÖÜ][a-zäöüß-]+(?:[ -][A-ZÄÖÜ][a-zäöüß-]+)*?(?:straße|strasse|str\.|weg|allee|platz|gasse|ring|damm|ufer|steig|pfad|chaussee|markt)|(?:Am|An der|Auf dem|Im|In der|Zum|Zur) [A-ZÄÖÜ][a-zäöüß-]+)\s+(\d{1,4}\s?[a-zA-Z]?)\b/;
const POSTAL_CITY = /\b(\d{5})\s+([A-ZÄÖÜ][a-zäöüß-]+(?:[ -](?:am|an der|im|ob der|bei)?\s?[A-ZÄÖÜ][a-zäöüß-]+)?)/;
const CLOSING = /^(mit )?(freundlichen|besten|lieben|herzlichen|viele|beste|liebe)? ?(grüßen|grüße|gruß)|^mfg|^lg|^vg|^danke( und gruß)?/i;

function signatureName(text: string): { name: string; line: string } | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!CLOSING.test(lines[i]!)) continue;
    // Name kann auf derselben Zeile ("Viele Grüße, Maria Schulz") oder der nächsten stehen.
    const sameLine = lines[i]!.split(/[,]\s*/)[1];
    const candidates = [sameLine, ...lines.slice(i + 1, i + 3)].filter(Boolean) as string[];
    for (const c of candidates) {
      if (/^([A-ZÄÖÜ][a-zäöüß-]+\.?)(\s(von |van |de )?[A-ZÄÖÜ][a-zäöüß-]+){1,3}$/.test(c) && !/^(Ihr|Ihre|Euer|Team)\b/.test(c)) return { name: c, line: lines[i]! };
    }
  }
  return null;
}

/** Text ohne zitierte Vorgeschichte und ohne Grußformel samt Signatur. */
export function problemText(text: string): string {
  const body = stripQuotedReply(text);
  const lines = body.split(/\r?\n/);
  const cut = lines.findIndex((l) => CLOSING.test(l.trim()));
  return (cut > 0 ? lines.slice(0, cut) : lines).join('\n').trim().slice(0, 3000);
}

export function understandInquiry(input: InquiryText): Understanding {
  const subject = input.subject ?? '';
  const raw = input.text ?? '';
  const problem = problemText(raw);
  const scan = `${subject}\n${problem}`;
  const fields: Fields = {};
  const src = (kind: SourceKind) => ({ kind, ref: input.ref, channel: input.channel });
  const set = (k: FieldName, value: string | null | undefined, kind: SourceKind, confidence: number, evidence?: string) => {
    const v = value?.trim();
    if (!v) return;
    const prev = fields[k];
    if (prev && prev.confidence >= confidence) return;
    fields[k] = { value: v, source: src(kind), confidence, ...(evidence ? { evidence } : {}) };
  };

  // 1. Formularfelder: vom Kunden ausdrücklich ausgefüllt.
  const f = input.form ?? {};
  set('name', f.name, 'form_field', 1);
  if (f.email && EMAIL.test(f.email)) set('email', normalizeEmail(f.email), 'form_field', 1);
  set('phone', toE164(f.phone ?? null) ?? undefined, 'form_field', 1);
  set('street', f.street, 'form_field', 1);
  if (f.postal_code && /^\d{5}$/.test(f.postal_code.trim())) set('postal_code', f.postal_code, 'form_field', 1);
  set('city', f.city, 'form_field', 1);
  set('timeframe', f.timeframe, 'form_field', 1);

  // 2. Absenderangaben des Kanals.
  if (input.sender?.email) set('email', normalizeEmail(input.sender.email), 'sender_header', 0.95);
  set('phone', toE164(input.sender?.phone ?? null) ?? undefined, 'sender_header', 0.95);
  if (input.sender?.name && /\s/.test(input.sender.name.trim())) set('name', input.sender.name, 'sender_header', 0.7);

  // 3. Im Text genannt.
  const sig = signatureName(raw);
  if (sig) set('name', sig.name, 'customer_stated', 0.8, sig.line);
  const phone = PHONE.exec(raw);
  if (phone) set('phone', toE164(phone[0]) ?? undefined, 'customer_stated', 0.85, lineOf(raw, phone.index));
  const mail = EMAIL.exec(problem);
  if (mail) set('email', normalizeEmail(mail[0]), 'customer_stated', 0.85, lineOf(problem, mail.index));
  const street = STREET.exec(raw);
  if (street) set('street', `${street[1]} ${street[2]}`.replace(/\s+/g, ' '), 'customer_stated', 0.85, lineOf(raw, street.index));
  const pc = POSTAL_CITY.exec(raw);
  if (pc) {
    set('postal_code', pc[1], 'customer_stated', 0.85, lineOf(raw, pc.index));
    set('city', pc[2], 'customer_stated', 0.8, lineOf(raw, pc.index));
  }
  for (const re of TIMEFRAME) {
    const m = re.exec(scan);
    if (m) { set('timeframe', m[0], 'customer_stated', 0.8, lineOf(scan, m.index)); break; }
  }
  const hs = HEATING_SYSTEM.exec(scan);
  if (hs) set('heating_system', hs[0], 'customer_stated', 0.8, lineOf(scan, hs.index));
  const size = SIZE.exec(scan);
  if (size) set('size', size[0], 'customer_stated', 0.85, lineOf(scan, size.index));
  const loc = LOCATION_IN_BUILDING.exec(scan);
  if (loc) set('location_in_building', loc[0], 'customer_stated', 0.7, lineOf(scan, loc.index));

  // 4. Leistung. Ein ausgewähltes Formularfeld zählt nur, wenn es einer bekannten Kategorie entspricht.
  let category: IntakeCategory = 'other';
  let categoryEvidence: string | null = null;
  const formService = f.service ? (CATEGORIES.find((c) => c === f.service || CATEGORY_LABELS[c].toLowerCase() === f.service!.toLowerCase()) ?? null) : null;
  for (const [cat, re] of CATEGORY_RULES) {
    const m = re.exec(scan);
    if (m) { category = cat; categoryEvidence = lineOf(scan, m.index); break; }
  }
  // Ein Notfall im Text sticht die Auswahl im Formular („Wartung“ angekreuzt, aber „riecht nach Gas“).
  if (formService && !['gas_smell', 'water_leak'].includes(category)) { category = formService; categoryEvidence = `Formular: ${f.service}`; }
  if (category !== 'other') set('service', CATEGORY_LABELS[category], formService === category ? 'form_field' : 'customer_stated', formService === category ? 1 : 0.75, categoryEvidence ?? undefined);
  if (problem) fields.problem = { value: problem.slice(0, 1500), source: src(input.channel === 'phone_note' ? 'staff_note' : 'customer_stated'), confidence: 1 };

  // 5. Priorität mit Begründung.
  const reasons: string[] = [];
  let priority: Priority = 'normal';
  for (const [re, why] of EMERGENCY_REASONS) if (re.test(scan)) { priority = 'emergency'; reasons.push(why); }
  if (priority !== 'emergency') {
    for (const [re, why] of URGENT_REASONS) if (re.test(scan)) { priority = 'urgent'; reasons.push(why); }
    if (category === 'heating_failure') {
      const month = input.receivedAt.getUTCMonth(); // 0 = Januar
      if (month >= 9 || month <= 3) { priority = 'urgent'; reasons.push('Heizungsausfall in der Heizperiode'); }
      else reasons.push('Heizungsausfall außerhalb der Heizperiode');
    }
  }
  const nonBinding = NON_BINDING.test(scan);
  if (priority === 'normal' && nonBinding) { priority = 'non_binding'; reasons.push('Kunde fragt ausdrücklich unverbindlich bzw. ohne Zeitdruck'); }

  const existing = EXISTING.exec(scan);
  const att = input.attachments ?? [];
  return {
    fields, category, categoryEvidence, priority, priorityReasons: reasons, nonBinding,
    existingCustomerSignals: existing ? [lineOf(scan, existing.index)] : [],
    photos: att.filter((a) => a.mimeType.startsWith('image/')).length,
    documents: att.filter((a) => !a.mimeType.startsWith('image/')).length,
    problem,
  };
}

/** Fingerabdruck für Doppel-Einsendungen (gleiches Formular zweimal abgeschickt). */
export function contentFingerprint(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9äöüß]+/g, ' ').trim().slice(0, 500);
}
