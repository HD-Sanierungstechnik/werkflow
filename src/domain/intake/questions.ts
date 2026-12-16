/**
 * Fehlende Angaben und Rückfragen.
 *
 * Grundsätze:
 *  - Nur fragen, was für DIESE Leistung wirklich gebraucht wird (Regeln je Kategorie).
 *  - Nie nach etwas fragen, das schon bekannt ist (aus Anfrage, Formular, Kundenakte, Gedächtnis).
 *  - Höchstens drei Fragen auf einmal, die wichtigste zuerst.
 *  - Keine Preise, keine Termine, keine Zusagen. Kein Geschlecht raten, keine Anrede „Herr/Frau“.
 */
import { CATEGORY_LABELS, ON_SITE, type Fields, type IntakeCategory, type Priority } from './understand.js';

export type NeedKey =
  | 'service' | 'problem_detail' | 'contact' | 'phone' | 'address' | 'heating_system' | 'size' | 'photos' | 'timeframe'
  | 'location_in_building';

export const NEED_LABELS: Record<NeedKey, string> = {
  service: 'Gewünschte Leistung',
  problem_detail: 'Beschreibung des Anliegens',
  contact: 'Kontaktmöglichkeit',
  phone: 'Telefonnummer für Rückruf',
  address: 'Adresse des Einsatzorts',
  heating_system: 'Heizungsart / Gerät',
  size: 'Fläche bzw. Größe',
  photos: 'Fotos',
  timeframe: 'Gewünschter Zeitraum',
  location_in_building: 'Ort im Gebäude',
};

export interface NeedsInput {
  category: IntakeCategory;
  priority: Priority;
  fields: Fields;
  photos: number;
  /** Text der Anfrage ohne Grußformel (für „zu knapp beschrieben“). */
  problem: string;
  channel: 'email' | 'web_form' | 'whatsapp' | 'phone_note';
}

const has = (f: Fields, k: keyof Fields) => !!f[k]?.value;

/** Fehlende Angaben in Reihenfolge ihrer Wichtigkeit. */
export function missingInformation(i: NeedsInput): NeedKey[] {
  const f = i.fields;
  const out: NeedKey[] = [];
  const add = (k: NeedKey) => { if (!out.includes(k)) out.push(k); };
  const words = i.problem.split(/\s+/).filter(Boolean).length;

  if (i.category === 'other') add(words < 12 ? 'service' : 'problem_detail');
  else if (words < 5 && i.photos === 0 && i.category !== 'gas_smell') add('problem_detail');

  // Erreichbarkeit: ohne Kontakt keine Rückfrage möglich; bei Eile zählt das Telefon.
  if (!has(f, 'email') && !has(f, 'phone')) add('contact');
  if ((i.priority === 'emergency' || i.priority === 'urgent') && !has(f, 'phone')) add('phone');

  if (ON_SITE.has(i.category) && (!has(f, 'street') || (!has(f, 'postal_code') && !has(f, 'city')))) add('address');

  switch (i.category) {
    case 'gas_smell':
    case 'water_leak':
      break; // Im Notfall nur Telefon und Adresse. Alles andere klärt der Einsatz.
    case 'heating_failure':
    case 'hot_water_failure':
    case 'heating_maintenance':
      if (!has(f, 'heating_system')) add('heating_system');
      break;
    case 'heat_pump':
    case 'heating_replacement':
      if (!has(f, 'heating_system')) add('heating_system');
      if (!has(f, 'size')) add('size');
      if (!has(f, 'timeframe')) add('timeframe');
      break;
    case 'bathroom_renovation':
      if (!has(f, 'size')) add('size');
      if (i.photos === 0) add('photos');
      if (!has(f, 'timeframe')) add('timeframe');
      break;
    case 'blockage':
      if (!has(f, 'location_in_building')) add('location_in_building');
      break;
    case 'sanitary_repair':
      if (i.photos === 0) add('photos');
      break;
    case 'other':
      break;
  }
  return out;
}

type Form = 'sie' | 'du';
const Q: Record<NeedKey, Record<Form, string>> = {
  service: {
    sie: 'Um welche Leistung geht es genau (z. B. Reparatur, Wartung, Neuinstallation)?',
    du: 'Um welche Leistung geht es genau (z. B. Reparatur, Wartung, Neuinstallation)?',
  },
  problem_detail: {
    sie: 'Können Sie kurz beschreiben, was genau passiert ist bzw. was gemacht werden soll?',
    du: 'Kannst du kurz beschreiben, was genau passiert ist bzw. was gemacht werden soll?',
  },
  contact: {
    sie: 'Unter welcher Telefonnummer oder E-Mail-Adresse erreichen wir Sie?',
    du: 'Unter welcher Telefonnummer oder E-Mail-Adresse erreichen wir dich?',
  },
  phone: {
    sie: 'Unter welcher Telefonnummer erreichen wir Sie kurzfristig?',
    du: 'Unter welcher Telefonnummer erreichen wir dich kurzfristig?',
  },
  address: {
    sie: 'Wie lautet die Adresse des Einsatzorts (Straße, Hausnummer, PLZ und Ort)?',
    du: 'Wie lautet die Adresse des Einsatzorts (Straße, Hausnummer, PLZ und Ort)?',
  },
  heating_system: {
    sie: 'Welche Heizung ist verbaut (Art, Hersteller und – falls sichtbar – Fehlermeldung)? Ein Foto vom Typenschild genügt.',
    du: 'Welche Heizung ist verbaut (Art, Hersteller und – falls sichtbar – Fehlermeldung)? Ein Foto vom Typenschild genügt.',
  },
  size: {
    sie: 'Wie groß ist die Fläche ungefähr (Bad bzw. beheizte Wohnfläche in m²)?',
    du: 'Wie groß ist die Fläche ungefähr (Bad bzw. beheizte Wohnfläche in m²)?',
  },
  photos: {
    sie: 'Können Sie uns ein bis drei Fotos der Stelle schicken?',
    du: 'Kannst du uns ein bis drei Fotos der Stelle schicken?',
  },
  timeframe: {
    sie: 'Bis wann soll die Arbeit idealerweise erledigt sein?',
    du: 'Bis wann soll die Arbeit idealerweise erledigt sein?',
  },
  location_in_building: {
    sie: 'Wo genau ist die Verstopfung (z. B. Küche, Bad, WC, Keller)?',
    du: 'Wo genau ist die Verstopfung (z. B. Küche, Bad, WC, Keller)?',
  },
};

export const MAX_QUESTIONS = 3;

/** Wiedergabe dessen, was verstanden wurde. Nur Angaben, die tatsächlich vorliegen. */
export function understoodSummary(category: IntakeCategory, fields: Fields): string[] {
  const out: string[] = [];
  if (category !== 'other') out.push(`Anliegen: ${CATEGORY_LABELS[category]}`);
  const place = [fields.street?.value, [fields.postal_code?.value, fields.city?.value].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  if (place) out.push(`Einsatzort: ${place}`);
  if (fields.heating_system) out.push(`Heizung/Gerät: ${fields.heating_system.value}`);
  if (fields.size) out.push(`Größe: ${fields.size.value}`);
  if (fields.location_in_building) out.push(`Ort im Gebäude: ${fields.location_in_building.value}`);
  if (fields.timeframe) out.push(`Wunschzeitraum: ${fields.timeframe.value}`);
  return out;
}

export interface ComposeInput {
  category: IntakeCategory;
  fields: Fields;
  missing: NeedKey[];
  reference: string;
  addressForm: Form;
  companyName: string;
  signature: string;
}

export interface ComposedReply { subject: string; body: string; questions: string[] }

function greeting(name: string | undefined, form: Form) {
  // Vollständiger Name, wie angegeben. Keine Anrede aus dem Namen ableiten.
  if (form === 'du') return name ? `Hallo ${name},` : 'Hallo,';
  return name ? `Guten Tag ${name},` : 'Guten Tag,';
}

function closing(i: ComposeInput) {
  return ['', 'Viele Grüße', i.signature || i.companyName].join('\n');
}

/** Rückfrage: kurz, nur Fehlendes, nichts Bekanntes erneut erfragen. */
export function composeClarification(i: ComposeInput): ComposedReply | null {
  const asks = i.missing.filter((k) => !(k === 'contact')).slice(0, MAX_QUESTIONS);
  if (asks.length === 0) return null;
  const du = i.addressForm === 'du';
  const label = i.category !== 'other' ? CATEGORY_LABELS[i.category] : 'Anfrage';
  const known = understoodSummary(i.category, i.fields);
  const questions = asks.map((k) => Q[k][i.addressForm]);
  const lines = [
    greeting(i.fields.name?.value, i.addressForm),
    '',
    `vielen Dank für ${du ? 'deine' : 'Ihre'} Anfrage. Wir haben sie unter der Nummer ${i.reference} aufgenommen.`,
  ];
  if (known.length) lines.push('', 'Das haben wir bereits notiert:', ...known.map((k) => `– ${k}`));
  lines.push(
    '',
    `Damit wir ${du ? 'dein' : 'Ihr'} Anliegen richtig einschätzen können, fehlt uns noch:`,
    ...questions.map((q, n) => `${n + 1}. ${q}`),
    '',
    `${du ? 'Antworte' : 'Antworten Sie'} einfach auf diese Nachricht. Ein Termin oder Preis ist damit noch nicht vereinbart; wir melden uns persönlich.`,
  );
  return { subject: `${du ? 'Deine' : 'Ihre'} Anfrage ${label} (${i.reference})`, body: lines.join('\n') + closing(i), questions };
}

/** Eingangsbestätigung ohne Fragen (wenn alles da ist). Keine Zusage zu Termin oder Preis. */
export function composeAcknowledgement(i: ComposeInput): ComposedReply {
  const du = i.addressForm === 'du';
  const label = i.category !== 'other' ? CATEGORY_LABELS[i.category] : 'Anfrage';
  const known = understoodSummary(i.category, i.fields);
  const lines = [
    greeting(i.fields.name?.value, i.addressForm),
    '',
    `vielen Dank für ${du ? 'deine' : 'Ihre'} Anfrage. Wir haben sie unter der Nummer ${i.reference} aufgenommen.`,
  ];
  if (known.length) lines.push('', 'Das haben wir notiert:', ...known.map((k) => `– ${k}`));
  lines.push('', 'Wir melden uns persönlich. Ein Termin oder Preis ist damit noch nicht vereinbart.');
  return { subject: `${du ? 'Deine' : 'Ihre'} Anfrage ${label} (${i.reference})`, body: lines.join('\n') + closing(i), questions: [] };
}

/**
 * Sicherheitshinweis bei Gasgeruch bzw. austretendem Wasser. Allgemein anerkannte Verhaltensregeln,
 * keine Einsatzzusage. Der Hinweis auf die 112 bzw. den Gas-Notdienst steht immer drin.
 */
export function composeSafetyNotice(category: IntakeCategory, i: Omit<ComposeInput, 'missing' | 'category'>): ComposedReply | null {
  const du = i.addressForm === 'du';
  let rules: string[];
  if (category === 'gas_smell') {
    rules = du
      ? ['Verlass sofort das Gebäude und warne andere Bewohner – ohne Klingel.', 'Keine Lichtschalter, Stecker oder Elektrogeräte betätigen, kein offenes Feuer, nicht rauchen.', 'Wenn gefahrlos möglich: Fenster und Türen öffnen, Gashaupthahn schließen.', 'Ruf von draußen den Gas-Notdienst deines Netzbetreibers oder die 112 an.']
      : ['Verlassen Sie sofort das Gebäude und warnen Sie andere Bewohner – ohne Klingel.', 'Keine Lichtschalter, Stecker oder Elektrogeräte betätigen, kein offenes Feuer, nicht rauchen.', 'Wenn gefahrlos möglich: Fenster und Türen öffnen, Gashaupthahn schließen.', 'Rufen Sie von draußen den Gas-Notdienst Ihres Netzbetreibers oder die 112 an.'];
  } else if (category === 'water_leak') {
    rules = du
      ? ['Schließ, wenn möglich, den Hauptwasserhahn (meist im Keller am Wasserzähler).', 'Ist Wasser in der Nähe von Steckdosen oder Geräten: Sicherung nur ausschalten, wenn du dabei nicht im Wasser stehst.', 'Bei Gefahr für Personen: 112.']
      : ['Schließen Sie, wenn möglich, den Hauptwasserhahn (meist im Keller am Wasserzähler).', 'Ist Wasser in der Nähe von Steckdosen oder Geräten: Sicherung nur ausschalten, wenn Sie dabei nicht im Wasser stehen.', 'Bei Gefahr für Personen: 112.'];
  } else return null;
  const lines = [
    greeting(i.fields.name?.value, i.addressForm),
    '',
    `${du ? 'deine' : 'Ihre'} Meldung ist bei uns eingegangen (${i.reference}) und wurde als Notfall an den zuständigen Mitarbeiter weitergegeben.`,
    '',
    'Bitte jetzt:',
    ...rules.map((r) => `– ${r}`),
    '',
    'Diese Nachricht wurde automatisch versendet. Wir melden uns so schnell wie möglich persönlich.',
  ];
  return { subject: `Wichtig: Ihre Notfallmeldung (${i.reference})`.replace('Ihre', du ? 'Deine' : 'Ihre'), body: lines.join('\n') + closing({ ...i, category, missing: [] }), questions: [] };
}

/**
 * Schutz vor verbindlichen Zusagen in automatisch erstellten Texten: Geldbeträge, Preisangaben,
 * konkrete Termine, Uhrzeiten, Garantien. Was hier anschlägt, darf nur mit menschlicher Freigabe raus.
 */
const COMMITMENT_PATTERNS: Array<[RegExp, string]> = [
  [/\d[\d.,]*\s?(€|eur\b|euro\b)|(€|eur)\s?\d/i, 'Geldbetrag'],
  [/\b(kostet|kosten (ca\.?|etwa|rund|ungefähr)|festpreis|pauschal(preis)?|preis (von|beträgt|liegt))\b/i, 'Preisangabe'],
  [/\b\d{1,2}\.\d{1,2}\.(\d{2,4})?(?!\d)/, 'Datum'],
  [/\b(um|ab|gegen) \d{1,2}([:.]\d{2})? ?uhr\b/i, 'Uhrzeit'],
  [/\b(wir kommen|kommen wir|sind wir (morgen|heute|am)|termin (ist|steht|bestätigt)|bestätigen (ihnen|dir) (den|einen) termin|garantier)/i, 'Termin- oder Leistungszusage'],
];

export function findCommitments(text: string): string[] {
  const hits: string[] = [];
  // Die eigene Vorgangsnummer (FD-2026-0001) ist kein Datum.
  const t = text.replace(/\bFD-\d{4}-\d{4,}\b/g, '');
  for (const [re, label] of COMMITMENT_PATTERNS) if (re.test(t) && !hits.includes(label)) hits.push(label);
  return hits;
}
