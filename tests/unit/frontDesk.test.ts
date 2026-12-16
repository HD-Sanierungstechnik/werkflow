import { describe, expect, it } from 'vitest';
import { understandInquiry, type InquiryText } from '../../src/domain/intake/understand.js';
import { composeClarification, composeSafetyNotice, findCommitments, missingInformation } from '../../src/domain/intake/questions.js';
import { findMergeTarget, intakeTypeOf, mergeFields } from '../../src/domain/intake/case.js';
import { qualify, type BusinessProfile } from '../../src/domain/opportunity/qualify.js';
import { deriveProposals } from '../../src/domain/opportunity/learning.js';
import { intakePermission } from '../../src/domain/autonomy.js';
import { parseWebhook, verifySignature } from '../../src/integrations/whatsapp.js';
import { toE164 } from '../../src/domain/phone.js';
import { createHmac } from 'node:crypto';

const DEC = new Date('2026-12-16T09:00:00Z');
const JUL = new Date('2026-07-16T09:00:00Z');
const inq = (text: string, extra: Partial<InquiryText> = {}): InquiryText => ({ channel: 'email', ref: 'message:1', text, receivedAt: DEC, ...extra });
const needsOf = (i: InquiryText) => {
  const u = understandInquiry(i);
  return { u, missing: missingInformation({ category: u.category, priority: u.priority, fields: u.fields, photos: u.photos, problem: u.problem, channel: i.channel }) };
};

describe('Anfrageverständnis: Anfragetypen', () => {
  it('Gasgeruch ist ein Notfall – auch wenn im Formular „Wartung“ gewählt wurde', () => {
    const u = understandInquiry(inq('Hallo, im Keller riecht es stark nach Gas. Was sollen wir tun?', { channel: 'web_form', form: { service: 'heating_maintenance', phone: '0170 1234567' } }));
    expect(u.category).toBe('gas_smell');
    expect(u.priority).toBe('emergency');
    expect(u.priorityReasons).toContain('Gasgeruch gemeldet');
  });

  it('Rohrbruch ist ein Notfall', () => {
    const u = understandInquiry(inq('Wasserrohrbruch in der Küche, das Wasser läuft über den Boden!'));
    expect(u.category).toBe('water_leak');
    expect(u.priority).toBe('emergency');
  });

  it('Heizungsausfall im Dezember ist dringend, im Juli normal', () => {
    const text = 'Unsere Heizung ist seit heute Morgen ausgefallen, Vaillant Therme zeigt F28.';
    expect(understandInquiry(inq(text)).priority).toBe('urgent');
    const summer = understandInquiry(inq(text, { receivedAt: JUL }));
    expect(summer.priority).toBe('normal');
    expect(summer.priorityReasons).toContain('Heizungsausfall außerhalb der Heizperiode');
  });

  it('Gefährdete Personen machen eine Anfrage dringend', () => {
    const u = understandInquiry(inq('Kein warmes Wasser mehr, wir haben ein Baby im Haus.'));
    expect(u.priority).toBe('urgent');
    expect(u.priorityReasons).toEqual(expect.arrayContaining(['Gefährdete Personen im Haushalt erwähnt']));
  });

  it('Unverbindliche Anfrage wird erkannt', () => {
    const u = understandInquiry(inq('Wir überlegen, irgendwann das Bad zu sanieren. Was würde so etwas ungefähr kosten? Nur mal unverbindlich gefragt.'));
    expect(u.category).toBe('bathroom_renovation');
    expect(u.priority).toBe('non_binding');
  });

  it('Bestehender Kunde wird an Hinweisen im Text erkannt', () => {
    const u = understandInquiry(inq('Ihr Monteur war letzte Woche bei uns, die Armatur tropft schon wieder. Ist das Gewährleistung?'));
    expect(u.existingCustomerSignals.length).toBe(1);
    expect(intakeTypeOf(u.priority, true)).toBe('urgent'); // „tropft“ = Undichtigkeit
    expect(intakeTypeOf('normal', true)).toBe('existing_customer');
  });

  it('Angaben tragen Quelle, Konfidenz und Fundstelle; nichts wird erfunden', () => {
    const u = understandInquiry(inq(
      'Guten Tag,\nunsere Gastherme (Buderus) macht Geräusche. Bitte um Wartung.\nAdresse: Lindenstraße 12, 80331 München\nTel. 089 1234567\n\nViele Grüße\nMaria Schulz',
      { sender: { email: 'M.Schulz@Example.de', name: 'M. Schulz' } },
    ));
    expect(u.fields.name).toMatchObject({ value: 'Maria Schulz', source: { kind: 'customer_stated' } });
    expect(u.fields.email).toMatchObject({ value: 'm.schulz@example.de', source: { kind: 'sender_header' } });
    expect(u.fields.phone?.value).toBe('+49891234567');
    expect(u.fields.street?.value).toBe('Lindenstraße 12');
    expect(u.fields.postal_code?.value).toBe('80331');
    expect(u.fields.city?.value).toBe('München');
    expect(u.fields.street?.evidence).toContain('Lindenstraße 12');
    expect(u.fields.timeframe).toBeUndefined();
    expect(u.fields.size).toBeUndefined();
  });

  it('Formularfelder schlagen Text, Signatur „Ihr Team“ ist kein Name', () => {
    const u = understandInquiry(inq('Bitte Angebot für neue Heizung.\n\nViele Grüße\nIhr Team', { channel: 'web_form', form: { name: 'Alex Berg', postal_code: '80333', street: 'Hauptstr. 1' } }));
    expect(u.fields.name).toMatchObject({ value: 'Alex Berg', source: { kind: 'form_field' }, confidence: 1 });
  });
});

describe('Fehlende Angaben und Rückfragen', () => {
  it('Notfall Gas: nur Telefon und Adresse, keine Fragen nach Gerät oder Fotos', () => {
    const { missing } = needsOf(inq('Es riecht nach Gas im Treppenhaus!', { sender: { email: 'a@b.de' } }));
    expect(missing).toEqual(['phone', 'address']);
  });

  it('Badsanierung: Größe, Fotos, Zeitraum – bekannte Angaben werden nicht erfragt', () => {
    const { missing } = needsOf(inq('Wir möchten unser Bad sanieren (ca. 8 m²). Wohnung: Ahornweg 3, 80995 München.', { sender: { email: 'a@b.de' } }));
    expect(missing).toEqual(['photos', 'timeframe']);
    expect(missing).not.toContain('size');
    expect(missing).not.toContain('address');
  });

  it('Rückfrage: höchstens drei Fragen, wiederholt Bekanntes nur als Zusammenfassung, keine Zusagen', () => {
    const u = understandInquiry(inq('Heizung ausgefallen. Bitte melden.', { sender: { email: 'a@b.de', name: 'Kim Meyer' } }));
    const missing = missingInformation({ category: u.category, priority: u.priority, fields: u.fields, photos: 0, problem: u.problem, channel: 'email' });
    const r = composeClarification({ category: u.category, fields: u.fields, missing, reference: 'FD-2026-0007', addressForm: 'sie', companyName: 'Huber SHK', signature: 'Huber SHK' })!;
    expect(r.questions.length).toBeLessThanOrEqual(3);
    expect(r.body).toContain('Guten Tag Kim Meyer,');
    expect(r.body).not.toMatch(/Herr|Frau/);
    expect(r.body).toContain('Anliegen: Heizungsausfall');
    expect(r.body).not.toMatch(/E-Mail-Adresse erreichen/); // E-Mail ist bekannt
    expect(findCommitments(r.body)).toEqual([]);
  });

  it('Du-Form wird eingehalten', () => {
    const u = understandInquiry(inq('Abfluss verstopft.'));
    const r = composeClarification({ category: u.category, fields: u.fields, missing: ['location_in_building', 'address'], reference: 'FD-2026-0001', addressForm: 'du', companyName: 'X', signature: 'X' })!;
    expect(r.body).toMatch(/Hallo,/);
    expect(r.body).toMatch(/Antworte einfach/);
    expect(r.body).not.toMatch(/\bSie\b/);
  });

  it('Sicherheitshinweis Gas nennt 112 und verspricht keinen Termin', () => {
    const r = composeSafetyNotice('gas_smell', { fields: {}, reference: 'FD-2026-0002', addressForm: 'sie', companyName: 'X', signature: 'X' })!;
    expect(r.body).toContain('112');
    expect(r.body).toMatch(/Gebäude/);
    expect(findCommitments(r.body)).toEqual([]);
  });

  it('Zusagen-Schutz erkennt Preise, Daten, Uhrzeiten und Terminzusagen', () => {
    expect(findCommitments('Das kostet ca. 450 € inkl. Anfahrt.')).toEqual(expect.arrayContaining(['Geldbetrag', 'Preisangabe']));
    expect(findCommitments('Wir kommen am 18.12. um 9 Uhr.')).toEqual(expect.arrayContaining(['Datum', 'Uhrzeit', 'Termin- oder Leistungszusage']));
    expect(findCommitments('Ihre Anfrage FD-2026-0012 ist eingegangen.')).toEqual([]);
  });
});

describe('Dubletten und Zusammenführung', () => {
  const open = [{ id: 'c1', reference: 'FD-2026-0001', customerId: 'k1', category: 'heating_failure' as const, fingerprint: 'heizung ist ausgefallen bitte schnell kommen', lastActivityAt: DEC, firstReceivedAt: DEC }];
  it('gleicher Text innerhalb 24 h → Dublette', () => {
    expect(findMergeTarget({ customerId: 'k1', category: 'heating_failure', fingerprint: open[0]!.fingerprint, at: new Date(DEC.getTime() + 3600_000) }, open).kind).toBe('duplicate');
  });
  it('gleicher Kunde, gleiches Anliegen, neue Nachricht → anhängen', () => {
    expect(findMergeTarget({ customerId: 'k1', category: 'other', fingerprint: 'hier die fotos', at: new Date(DEC.getTime() + 86400_000) }, open)).toMatchObject({ kind: 'append', caseId: 'c1' });
  });
  it('gleicher Kunde, anderes Anliegen → neuer Vorgang, verwandt', () => {
    expect(findMergeTarget({ customerId: 'k1', category: 'bathroom_renovation', fingerprint: 'bad sanieren', at: DEC }, open)).toMatchObject({ kind: 'new', relatedCaseIds: ['c1'] });
  });
  it('anderer Kunde mit ähnlichem Text → kein Zusammenführen über den Namen', () => {
    expect(findMergeTarget({ customerId: 'k2', category: 'heating_failure', fingerprint: 'heizung kaputt', at: DEC }, open).kind).toBe('new');
  });
  it('Mitarbeiter-Korrektur wird von Kundenangaben nicht überschrieben', () => {
    const staff = { street: { value: 'Ahornweg 3', source: { kind: 'staff_note' as const, ref: 'user:1' }, confidence: 1 } };
    const incoming = { street: { value: 'Ahornweg 5', source: { kind: 'customer_stated' as const, ref: 'm' }, confidence: 0.85 }, size: { value: '8 m²', source: { kind: 'customer_stated' as const, ref: 'm' }, confidence: 0.85 } };
    const r = mergeFields(staff, incoming);
    expect(r.fields.street?.value).toBe('Ahornweg 3');
    expect(r.changed).toEqual(['size']);
  });
});

describe('Opportunity-Scoring', () => {
  const profile: BusinessProfile = { offeredCategories: ['bathroom_renovation', 'heating_failure', 'heating_maintenance'], servicePostalPrefixes: ['80', '81'], declineDraftsAllowed: true };
  const base = (text: string, extra: Partial<InquiryText> = {}) => {
    const { u, missing } = needsOf(inq(text, { sender: { email: 'kunde@example.de' }, ...extra }));
    return { category: u.category, priority: u.priority, fields: u.fields, missing, photos: u.photos, documents: u.documents, problem: u.problem, nonBinding: u.nonBinding, customerWonQuotes: null, possibleDuplicateOf: null, profile, history: null };
  };

  it('Jeder Punkt ist einem Faktor mit Begründung zugeordnet; Summe stimmt', () => {
    const q = qualify(base('Wir möchten unser Bad sanieren, ca. 9 m², bis Ende März 2027. Ahornweg 3, 80995 München. Fotos anbei.', { attachments: [{ filename: 'bad.jpg', mimeType: 'image/jpeg' }] }));
    expect(q.factors.reduce((s, f) => s + f.points, 0)).toBe(q.score);
    for (const f of q.factors) expect(f.explanation.length).toBeGreaterThan(5);
    expect(q.score).toBeGreaterThanOrEqual(80);
    expect(q.flags[0]).toBe('promising');
    expect(q.nextStep).toBe('prepare_site_visit');
    expect(q.priorityExplanation).toMatch(/^Weit vorne\. Stärken:/);
  });

  it('Außerhalb des Gebiets → zur Prüfung, Absage nur als Option', () => {
    const q = qualify(base('Bad sanieren, 10 m², im Frühjahr. Seeweg 1, 90402 Nürnberg.'));
    expect(q.criteria.area).toBe('outside');
    expect(q.flags).toContain('out_of_scope');
    expect(q.nextStep).toBe('review');
    expect(q.alternatives).toContain('decline_politely');
  });

  it('Nicht angebotene Leistung wird erkannt', () => {
    const q = qualify(base('Wir interessieren uns für eine Wärmepumpe, 140 m² Wohnfläche, Gasheizung vorhanden. 80995 München, Ahornweg 3.'));
    expect(q.criteria.serviceFit).toBe('not_offered');
    expect(q.flags).toContain('out_of_scope');
  });

  it('Unklare Anfrage → zuerst Rückfrage', () => {
    const q = qualify(base('Hallo, können Sie mal vorbeikommen?'));
    expect(q.flags).toEqual(expect.arrayContaining(['unclear_description', 'clarify_first']));
    expect(q.nextStep).toBe('ask_clarification');
  });

  it('Ohne hinterlegtes Profil: nicht bewertbar statt geraten', () => {
    const q = qualify({ ...base('Heizung ausgefallen, Vaillant. Ahornweg 3, 80995 München.'), profile: { offeredCategories: null, servicePostalPrefixes: null, declineDraftsAllowed: false } });
    expect(q.notAssessable).toEqual(['Leistung passt zum Betrieb', 'Einsatzort im Tätigkeitsgebiet']);
    expect(q.maxAssessable).toBe(50);
  });

  it('Score enthält keine persönlichen Merkmale: Name und Wohnort-Vermutungen ändern nichts', () => {
    const a = qualify(base('Bad sanieren, 9 m², bis März. Ahornweg 3, 80995 München.', { sender: { email: 'a@example.de', name: 'Kim Yilmaz' } }));
    const b = qualify(base('Bad sanieren, 9 m², bis März. Ahornweg 3, 80995 München.', { sender: { email: 'b@example.de', name: 'Max Graf von Hohenberg' } }));
    expect(a.score).toBe(b.score);
    expect(a.factors.map((f) => f.key)).toEqual(['service_fit', 'service_area', 'description', 'reachability', 'timeframe', 'documents', 'relationship']);
  });

  it('Historie nur ab genug Daten und ausdrücklich ohne Vorhersage', () => {
    const few = qualify({ ...base('Bad sanieren 9 m².'), history: { category: 'bathroom_renovation', quotesSent: 3, won: 1, lost: 1, acceptedRequests: 3, rejectedRequests: 0, sinceMonths: 24 } });
    expect(few.history).toMatch(/zu wenige/);
    const many = qualify({ ...base('Bad sanieren 9 m².'), history: { category: 'bathroom_renovation', quotesSent: 9, won: 4, lost: 5, acceptedRequests: 9, rejectedRequests: 0, sinceMonths: 24 } });
    expect(many.history).toMatch(/4 von 9/);
    expect(many.history).toMatch(/keine Vorhersage/);
    expect(JSON.stringify(many)).not.toMatch(/Wahrscheinlichkeit/);
  });

  it('Mögliche Doppelanfrage → zur Prüfung', () => {
    const q = qualify({ ...base('Heizung ausgefallen, Buderus. Ahornweg 3, 80995 München.'), possibleDuplicateOf: 'FD-2026-0003' });
    expect(q.flags).toContain('possible_duplicate');
    expect(q.nextStep).toBe('review');
  });
});

describe('Lernen aus Ergebnissen', () => {
  it('Vorschlag erst ab 5 gleichgerichteten Fällen', () => {
    const rows = (n: number, outcome: 'accepted' | 'rejected') => Array.from({ length: n }, (_, i) => ({ caseId: `${outcome}${i}`, category: 'heat_pump' as const, outcome, area: 'inside' as const, postalCode: '80331', serviceFit: 'fits' as const }));
    expect(deriveProposals(rows(4, 'rejected'), { offeredCategories: null, servicePostalPrefixes: null })).toEqual([]);
    const p = deriveProposals(rows(5, 'rejected'), { offeredCategories: null, servicePostalPrefixes: null });
    expect(p).toMatchObject([{ kind: 'remove_category', category: 'heat_pump', evidence: 5 }]);
    expect(deriveProposals([...rows(5, 'rejected'), ...rows(3, 'accepted')], { offeredCategories: null, servicePostalPrefixes: null })).toEqual([]);
  });
});

describe('Autonomie Front Desk', () => {
  it('Neue Betriebe: keine Texte an Kunden; Selbstständig nur ohne Pause', () => {
    expect(intakePermission({ followUpLevel: 'autonomous', paused: false, pausedAt: null, pauseReason: null })).toBe('none');
    expect(intakePermission({ followUpLevel: 'observe', intakeLevel: 'prepare', paused: false, pausedAt: null, pauseReason: null })).toBe('draft');
    expect(intakePermission({ followUpLevel: 'observe', intakeLevel: 'autonomous', paused: false, pausedAt: null, pauseReason: null })).toBe('auto_send');
    expect(intakePermission({ followUpLevel: 'observe', intakeLevel: 'autonomous', paused: true, pausedAt: null, pauseReason: null })).toBe('draft_and_send_after_approval');
  });
});

describe('WhatsApp-Webhook (übernommen aus AI Front Desk)', () => {
  it('Signaturprüfung und Auswertung', () => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '111' }, contacts: [{ wa_id: '4915112345678', profile: { name: 'Kim' } }],
      messages: [{ id: 'wamid.1', from: '4915112345678', timestamp: '1765875600', type: 'text', text: { body: 'Heizung kaputt' } }, { id: 'wamid.2', from: '4915112345678', timestamp: '1765875601', type: 'image' }] } }] }] });
    const sig = 'sha256=' + createHmac('sha256', 'geheim').update(body).digest('hex');
    expect(verifySignature(body, sig, 'geheim')).toBe(true);
    expect(verifySignature(body, sig, 'falsch')).toBe(false);
    const ev = parseWebhook(JSON.parse(body));
    expect(ev).toHaveLength(2);
    expect(ev[1]).toMatchObject({ supported: false });
  });
  it('Telefonnummern werden E.164', () => {
    expect(toE164('0170 / 123 45 67')).toBe('+491701234567');
    expect(toE164('4915112345678')).toBe('+4915112345678');
    expect(toE164('abc')).toBeNull();
  });
});
