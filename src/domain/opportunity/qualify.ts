/**
 * WERKFLOW OPPORTUNITY INTELLIGENCE – erklärbare Qualifizierung von Anfragen.
 *
 * Was der Score IST: ein Maß für Passung zum Betrieb und Bearbeitungsreife der Anfrage
 * (Leistung, Gebiet, Beschreibung, Erreichbarkeit, Zeitrahmen, Unterlagen, belegte Kundenbeziehung).
 * Was er NICHT ist: keine Erfolgswahrscheinlichkeit, keine Einschätzung von Zahlungsfähigkeit,
 * Wohngegend, Name, Herkunft, Alter oder anderen persönlichen Eigenschaften. Solche Merkmale
 * werden nicht erhoben und fließen nirgends ein.
 *
 * Jeder Punkt im Score ist einem Kriterium mit Begründung zugeordnet. Unbekanntes gibt 0 Punkte
 * und wird als „nicht bewertbar“ ausgewiesen, statt geschätzt zu werden.
 */
import { CATEGORY_LABELS, type Fields, type IntakeCategory, type Priority } from '../intake/understand.js';
import { NEED_LABELS, type NeedKey } from '../intake/questions.js';

export type Fit = 'fits' | 'not_offered' | 'unknown';
export type AreaFit = 'inside' | 'outside' | 'unknown';
export type Description = 'sufficient' | 'partial' | 'insufficient';
export type Timeframe = 'stated' | 'urgent' | 'vague' | 'none';
export type SiteVisit = 'required' | 'service_call' | 'not_required' | 'depends';

export type NextStep = 'ask_clarification' | 'prepare_site_visit' | 'review' | 'prepare_quote' | 'decline_politely';
export const NEXT_STEP_LABELS: Record<NextStep, string> = {
  ask_clarification: 'Rückfrage stellen',
  prepare_site_visit: 'Besichtigung vorbereiten',
  review: 'Zur Prüfung vorlegen',
  prepare_quote: 'Angebot vorbereiten',
  decline_politely: 'Freundlich absagen',
};

export type Flag = 'promising' | 'missing_information' | 'unclear_description' | 'possible_duplicate' | 'out_of_scope' | 'clarify_first';
export const FLAG_LABELS: Record<Flag, string> = {
  promising: 'Potenziell interessanter Auftrag',
  missing_information: 'Fehlende Angaben',
  unclear_description: 'Unklare Leistungsbeschreibung',
  possible_duplicate: 'Mögliche Doppelanfrage',
  out_of_scope: 'Außerhalb des Leistungsspektrums',
  clarify_first: 'Zuerst Rückfrage sinnvoll',
};

/** Vom Inhaber hinterlegtes Profil. `null` = nicht hinterlegt (dann wird nicht bewertet, nicht geraten). */
export interface BusinessProfile {
  offeredCategories: IntakeCategory[] | null;
  /** Postleitzahlen oder -präfixe des Tätigkeitsgebiets, z. B. ["80", "81", "85521"]. */
  servicePostalPrefixes: string[] | null;
  /** Darf WERKFLOW Absagen vorbereiten? Versand immer nur nach Freigabe. */
  declineDraftsAllowed: boolean;
}

/** Belegte Zahlen aus den eigenen Daten des Betriebs (keine Prognose). */
export interface CategoryHistory {
  category: IntakeCategory;
  quotesSent: number;
  won: number;
  lost: number;
  acceptedRequests: number;
  rejectedRequests: number;
  sinceMonths: number;
}

export interface QualificationInput {
  category: IntakeCategory;
  priority: Priority;
  fields: Fields;
  missing: NeedKey[];
  photos: number;
  documents: number;
  problem: string;
  nonBinding: boolean;
  /** Belegt: Anzahl gewonnener (angenommener) Angebote dieses Kunden. null = kein bekannter Kunde. */
  customerWonQuotes: number | null;
  possibleDuplicateOf: string | null;
  profile: BusinessProfile;
  history: CategoryHistory | null;
}

export interface ScoreFactor {
  key: 'service_fit' | 'service_area' | 'description' | 'reachability' | 'timeframe' | 'documents' | 'relationship';
  label: string;
  points: number;
  max: number;
  /** false = Grundlage fehlt (z. B. Leistungsspektrum nicht hinterlegt). */
  assessable: boolean;
  explanation: string;
  basis: 'fact' | 'rule';
}

export interface Qualification {
  score: number;
  maxAssessable: number;
  notAssessable: string[];
  factors: ScoreFactor[];
  criteria: { serviceFit: Fit; area: AreaFit; description: Description; timeframe: Timeframe; siteVisit: SiteVisit; missing: NeedKey[] };
  flags: Flag[];
  nextStep: NextStep;
  nextStepReason: string;
  alternatives: NextStep[];
  /** Belegte Tatsachen (aus Anfrage und eigenen Daten). */
  facts: string[];
  /** Regelbasierte Einschätzungen, als solche gekennzeichnet. */
  assessments: string[];
  /** Warum diese Anfrage (nicht) vorne steht. */
  priorityExplanation: string;
  /** Zahlen aus der Vergangenheit, nur ab ausreichender Menge, ausdrücklich ohne Vorhersage. */
  history: string | null;
}

export const SCORE_VERSION = 1;
export const MIN_HISTORY_FOR_DISPLAY = 5;

/** Welche Leistungen typischerweise eine Besichtigung vor dem Angebot brauchen. */
const SITE_VISIT: Record<IntakeCategory, SiteVisit> = {
  gas_smell: 'service_call',
  water_leak: 'service_call',
  heating_failure: 'service_call',
  hot_water_failure: 'service_call',
  blockage: 'service_call',
  heating_maintenance: 'not_required',
  heat_pump: 'required',
  heating_replacement: 'required',
  bathroom_renovation: 'required',
  sanitary_repair: 'depends',
  other: 'depends',
};

export function serviceFit(category: IntakeCategory, profile: BusinessProfile): Fit {
  if (!profile.offeredCategories) return 'unknown';
  if (category === 'other') return 'unknown';
  return profile.offeredCategories.includes(category) ? 'fits' : 'not_offered';
}

export function areaFit(postalCode: string | undefined, profile: BusinessProfile): AreaFit {
  if (!profile.servicePostalPrefixes?.length || !postalCode) return 'unknown';
  return profile.servicePostalPrefixes.some((p) => postalCode.startsWith(p)) ? 'inside' : 'outside';
}

export function descriptionQuality(category: IntakeCategory, problem: string, photos: number, missing: NeedKey[]): Description {
  const words = problem.split(/\s+/).filter(Boolean).length;
  if (category === 'other') return words >= 25 ? 'partial' : 'insufficient';
  if (missing.includes('problem_detail')) return 'insufficient';
  if (words >= 15 || photos > 0) return 'sufficient';
  return 'partial';
}

export function timeframeOf(fields: Fields, priority: Priority, nonBinding: boolean): Timeframe {
  if (priority === 'emergency' || priority === 'urgent') return 'urgent';
  if (nonBinding) return 'vague';
  if (fields.timeframe) return 'stated';
  return 'none';
}

export function qualify(i: QualificationInput): Qualification {
  const fit = serviceFit(i.category, i.profile);
  const area = areaFit(i.fields.postal_code?.value, i.profile);
  const description = descriptionQuality(i.category, i.problem, i.photos, i.missing);
  const timeframe = timeframeOf(i.fields, i.priority, i.nonBinding);
  const siteVisit = SITE_VISIT[i.category];
  const label = CATEGORY_LABELS[i.category];

  const factors: ScoreFactor[] = [];
  // 1. Leistung (30)
  factors.push({
    key: 'service_fit', label: 'Leistung passt zum Betrieb', max: 30, basis: 'fact',
    assessable: fit !== 'unknown',
    points: fit === 'fits' ? 30 : 0,
    explanation: fit === 'fits' ? `${label} gehört zu Ihren hinterlegten Leistungen.`
      : fit === 'not_offered' ? `${label} ist nicht in Ihren hinterlegten Leistungen.`
      : i.category === 'other' ? 'Leistung aus der Anfrage nicht eindeutig erkennbar.' : 'Leistungsspektrum ist nicht hinterlegt.',
  });
  // 2. Gebiet (20)
  factors.push({
    key: 'service_area', label: 'Einsatzort im Tätigkeitsgebiet', max: 20, basis: 'fact',
    assessable: area !== 'unknown',
    points: area === 'inside' ? 20 : 0,
    explanation: area === 'inside' ? `PLZ ${i.fields.postal_code!.value} liegt in Ihrem Tätigkeitsgebiet.`
      : area === 'outside' ? `PLZ ${i.fields.postal_code!.value} liegt außerhalb Ihres hinterlegten Gebiets.`
      : !i.fields.postal_code ? 'Postleitzahl des Einsatzorts fehlt.' : 'Tätigkeitsgebiet ist nicht hinterlegt.',
  });
  // 3. Beschreibung (15)
  factors.push({
    key: 'description', label: 'Anliegen ausreichend beschrieben', max: 15, basis: 'rule', assessable: true,
    points: description === 'sufficient' ? 15 : description === 'partial' ? 7 : 0,
    explanation: description === 'sufficient' ? 'Anliegen ist konkret beschrieben' + (i.photos ? ` und mit ${i.photos} Foto(s) belegt.` : '.')
      : description === 'partial' ? 'Anliegen ist erkennbar, aber knapp beschrieben.' : 'Was gemacht werden soll, geht aus der Anfrage nicht hervor.',
  });
  // 4. Erreichbarkeit und Adresse (10)
  const contact = !!(i.fields.email || i.fields.phone);
  const address = !!(i.fields.street && (i.fields.postal_code || i.fields.city));
  factors.push({
    key: 'reachability', label: 'Kontakt und Adresse vollständig', max: 10, basis: 'fact', assessable: true,
    points: (contact ? 5 : 0) + (address ? 5 : 0),
    explanation: [contact ? 'Kontakt vorhanden' : 'kein Kontaktweg', address ? 'Adresse vollständig' : 'Adresse unvollständig'].join(', ') + '.',
  });
  // 5. Zeitrahmen (10)
  factors.push({
    key: 'timeframe', label: 'Realistischer Zeitrahmen erkennbar', max: 10, basis: 'rule', assessable: true,
    points: timeframe === 'stated' || timeframe === 'urgent' ? 10 : timeframe === 'vague' ? 3 : 0,
    explanation: timeframe === 'stated' ? `Wunschzeitraum genannt: „${i.fields.timeframe!.value}“.`
      : timeframe === 'urgent' ? 'Akuter Bedarf (dringend bzw. Notfall).'
      : timeframe === 'vague' ? 'Kunde fragt ausdrücklich unverbindlich bzw. ohne Zeitplan.' : 'Kein Zeitraum genannt.',
  });
  // 6. Unterlagen (5)
  factors.push({
    key: 'documents', label: 'Fotos oder Unterlagen beigefügt', max: 5, basis: 'fact', assessable: true,
    points: i.photos + i.documents > 0 ? 5 : 0,
    explanation: i.photos + i.documents > 0 ? `${i.photos} Foto(s), ${i.documents} Dokument(e).` : 'Keine Fotos oder Unterlagen.',
  });
  // 7. Belegte Kundenbeziehung (10): nur angenommene Aufträge, nichts über die Person.
  factors.push({
    key: 'relationship', label: 'Bestehende Kundenbeziehung (belegt)', max: 10, basis: 'fact', assessable: true,
    points: (i.customerWonQuotes ?? 0) > 0 ? 10 : 0,
    explanation: (i.customerWonQuotes ?? 0) > 0 ? `${i.customerWonQuotes} angenommene(s) Angebot(e) dieses Kunden in Ihren Daten.` : 'Keine früheren Aufträge dieses Kunden in Ihren Daten.',
  });

  const score = factors.reduce((s, f) => s + f.points, 0);
  const maxAssessable = factors.filter((f) => f.assessable).reduce((s, f) => s + f.max, 0);
  const notAssessable = factors.filter((f) => !f.assessable).map((f) => f.label);

  // Erkennung
  const flags: Flag[] = [];
  const outOfScope = fit === 'not_offered' || area === 'outside';
  if (outOfScope) flags.push('out_of_scope');
  if (i.possibleDuplicateOf) flags.push('possible_duplicate');
  if (i.missing.length) flags.push('missing_information');
  if (description !== 'sufficient') flags.push('unclear_description');
  const blocking = i.missing.filter((m) => ['service', 'problem_detail', 'contact', 'address', 'phone'].includes(m));
  const clarifyFirst = !outOfScope && (blocking.length > 0 || description === 'insufficient');
  if (clarifyFirst) flags.push('clarify_first');
  const promising = !outOfScope && !i.possibleDuplicateOf && fit === 'fits' && !i.nonBinding && score >= 60;
  if (promising) flags.unshift('promising');

  // Nächster Schritt
  let nextStep: NextStep;
  let reason: string;
  const alternatives: NextStep[] = [];
  if (i.priority === 'emergency') {
    nextStep = 'review'; reason = 'Notfall: sofort persönlich prüfen und Einsatz klären.';
  } else if (i.possibleDuplicateOf) {
    nextStep = 'review'; reason = `Möglicherweise dieselbe Anfrage wie ${i.possibleDuplicateOf}. Bitte prüfen, bevor doppelt gearbeitet wird.`;
  } else if (outOfScope) {
    nextStep = 'review';
    reason = fit === 'not_offered' ? `${label} ist nicht in Ihren Leistungen hinterlegt.` : 'Einsatzort liegt außerhalb Ihres Gebiets.';
    reason += ' Bitte entscheiden: annehmen oder freundlich absagen.';
    if (i.profile.declineDraftsAllowed) alternatives.push('decline_politely');
  } else if (clarifyFirst) {
    nextStep = 'ask_clarification';
    reason = `Für eine Einschätzung fehlt noch: ${i.missing.slice(0, 3).map((m) => NEED_LABELS[m]).join(', ')}.`;
    alternatives.push('review');
  } else if (siteVisit === 'required') {
    nextStep = 'prepare_site_visit'; reason = `${label} lässt sich ohne Besichtigung nicht seriös anbieten.`;
    if (i.missing.length) alternatives.push('ask_clarification');
  } else if (siteVisit === 'service_call') {
    nextStep = 'review'; reason = `${label}: Einsatz vor Ort planen; ein Angebot vorab ist meist nicht nötig.`;
  } else {
    nextStep = 'prepare_quote'; reason = 'Angaben reichen für ein Angebot' + (i.missing.length ? `; offen ist noch: ${i.missing.map((m) => NEED_LABELS[m]).join(', ')}.` : '.');
    if (i.missing.length) alternatives.push('ask_clarification');
  }
  if (!alternatives.includes('review') && nextStep !== 'review') alternatives.push('review');

  // Fakten und Einschätzungen getrennt
  const facts: string[] = [];
  if (i.fields.service) facts.push(`Gewünschte Leistung: ${i.fields.service.value}`);
  if (i.fields.postal_code) facts.push(`Einsatzort: ${[i.fields.postal_code.value, i.fields.city?.value].filter(Boolean).join(' ')}`);
  if (i.fields.timeframe) facts.push(`Zeitraum laut Kunde: ${i.fields.timeframe.value}`);
  if (i.photos + i.documents) facts.push(`${i.photos} Foto(s), ${i.documents} Dokument(e) beigefügt`);
  if ((i.customerWonQuotes ?? 0) > 0) facts.push(`${i.customerWonQuotes} angenommene(s) Angebot(e) dieses Kunden`);
  const assessments: string[] = [
    `Besichtigung: ${{ required: 'nötig vor einem Angebot', service_call: 'Einsatz vor Ort statt Besichtigung', not_required: 'nicht nötig', depends: 'hängt von Fotos/Details ab' }[siteVisit]} (Regel je Leistung)`,
    `Beschreibung: ${{ sufficient: 'ausreichend', partial: 'knapp', insufficient: 'unzureichend' }[description]} (Regel: Umfang, Fotos, erkannte Leistung)`,
  ];

  const top = factors.filter((f) => f.points > 0).sort((a, b) => b.points - a.points).slice(0, 2).map((f) => f.label.toLowerCase());
  const priorityExplanation = i.priority === 'emergency' ? 'Steht ganz oben, weil ein Notfall gemeldet wurde.'
    : i.priority === 'urgent' ? 'Steht weit oben, weil der Kunde dringend Hilfe braucht.'
    : promising ? `Vorne, weil ${top.join(' und ')}.`
    : outOfScope ? 'Hinten, weil die Anfrage nicht zu Ihrem hinterlegten Leistungsspektrum bzw. Gebiet passt.'
    : clarifyFirst ? 'Wartet auf Angaben, bevor sie sich bewerten lässt.'
    : `Score ${score} von ${maxAssessable} bewertbaren Punkten.`;

  let history: string | null = null;
  if (i.history) {
    const h = i.history;
    const decided = h.won + h.lost;
    history = decided >= MIN_HISTORY_FOR_DISPLAY
      ? `Ihre Daten (letzte ${h.sinceMonths} Monate, ${label}): ${h.won} von ${decided} entschiedenen Angeboten angenommen. Das ist Vergangenheit, keine Vorhersage für diese Anfrage.`
      : `Für ${label} gibt es noch zu wenige entschiedene Angebote (${decided}) für eine Aussage.`;
  }

  return {
    score, maxAssessable, notAssessable, factors,
    criteria: { serviceFit: fit, area, description, timeframe, siteVisit, missing: i.missing },
    flags, nextStep, nextStepReason: reason, alternatives, facts, assessments, priorityExplanation, history,
  };
}

/** Reihenfolge im Dashboard: Notfall > dringend > Entscheidung nötig > Score. */
export function rankKey(priority: Priority, q: Pick<Qualification, 'score' | 'flags'>): number {
  const base = { emergency: 4000, urgent: 3000, normal: 1000, non_binding: 0 }[priority];
  const penalty = q.flags.includes('out_of_scope') ? 500 : 0;
  return base + q.score - penalty;
}
