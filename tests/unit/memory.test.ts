import { describe, expect, it } from 'vitest';
import { reconcile } from '../../src/domain/memory/reconcile.js';
import type { MemoryCandidate, MemoryRecord, SourceKind } from '../../src/domain/memory/model.js';
import { agentMayRead } from '../../src/domain/memory/agentAccess.js';
import { detectAddressForm, detectPreferencePatterns, deriveStepResponseInsight, feedbackFromEdit, wilsonInterval } from '../../src/domain/memory/learning.js';
import { DAY } from './fixtures.js';

const now = new Date('2026-06-01T10:00:00Z');
const cand = (value: unknown, kind: SourceKind, key = 'contact.preferred_channel'): MemoryCandidate => ({
  layer: key.startsWith('contact') ? 'customer' : key.startsWith('company') ? 'business' : 'preference',
  subjectType: 'customer', subjectId: 'c1', key, value, summary: String(value),
  source: { kind, ref: null, at: now.toISOString(), agent: 'customer' },
});
const rec = (value: unknown, p: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: 'r1', tenantId: 't', layer: 'customer', subjectType: 'customer', subjectId: 'c1', key: 'contact.preferred_channel', value,
  summary: String(value), status: 'active', epistemic: 'fact', confirmed: false, confidence: 0.85, evidenceCount: 1, sources: [],
  containsPersonalData: true, validUntil: null, retentionUntil: null, createdAt: now, updatedAt: now, supersedesId: null, ...p,
});

describe('Speicherlogik', () => {
  it('lehnt unbekannte oder flüchtige Informationen ab', () => {
    expect(reconcile({ ...cand('x', 'observed'), key: 'random.smalltalk' }, []).kind).toBe('reject');
    expect(reconcile(cand('', 'owner_explicit'), []).kind).toBe('reject');
    expect(reconcile({ ...cand('email', 'owner_explicit'), layer: 'business' }, []).kind).toBe('reject');
  });
  it('speichert ausdrückliche Aussagen des Inhabers sofort als bestätigt', () => {
    expect(reconcile(cand('email', 'owner_explicit'), [])).toMatchObject({ kind: 'create', status: 'active', confirmed: true, confidence: 1 });
  });
  it('speichert bloße Ableitungen nur als Vorschlag', () => {
    expect(reconcile(cand('email', 'inferred'), [])).toMatchObject({ kind: 'create', status: 'proposed', confirmed: false });
  });
  it('erkennt Duplikate (auch bei Schreibvarianten) und stärkt die Konfidenz', () => {
    const r = reconcile(cand('  E-Mail ', 'customer_stated'), [rec('e-mail', { confidence: 0.6 })]);
    expect(r.kind).toBe('reinforce');
    if (r.kind === 'reinforce') expect(r.confidence).toBeGreaterThan(0.6);
  });
  it('ersetzt einen alten Wert durch einen neueren gleich verlässlichen', () => {
    expect(reconcile(cand('telefon', 'customer_stated'), [rec('email')]).kind).toBe('supersede');
  });
  it('behält den verlässlicheren Wert gegenüber einer schwachen Ableitung', () => {
    expect(reconcile(cand('telefon', 'inferred'), [rec('email')]).kind).toBe('keep');
  });
  it('meldet einen Widerspruch zu bestätigtem Wissen, statt willkürlich zu entscheiden', () => {
    expect(reconcile(cand('telefon', 'customer_stated'), [rec('email', { confirmed: true, confidence: 1 })]).kind).toBe('conflict');
  });
  it('der Inhaber hat immer das letzte Wort', () => {
    expect(reconcile(cand('telefon', 'owner_explicit'), [rec('email', { confirmed: true, confidence: 1 })])).toMatchObject({ kind: 'supersede', confirmed: true });
  });
  it('erlaubt mehrere Werte bei mehrwertigen Schlüsseln', () => {
    const c = { ...cand('Heizungswartung', 'owner_explicit', 'company.services'), subjectType: 'tenant' as const };
    expect(reconcile(c, [rec('Badsanierung', { key: 'company.services', layer: 'business', subjectType: 'tenant' })]).kind).toBe('create');
  });
});

describe('Agentenrechte (Need-to-know)', () => {
  it('Content Agent sieht keine personenbezogenen Kundendaten', () => {
    expect(agentMayRead('content', 'customer', 'contact.preferred_channel', true)).toBe(false);
    expect(agentMayRead('content', 'business', 'company.services', false)).toBe(true);
  });
  it('Revenue Agent sieht Kontaktpräferenzen, aber keine Mitarbeiterzuständigkeiten', () => {
    expect(agentMayRead('revenue', 'customer', 'contact.preferred_channel', true)).toBe(true);
    expect(agentMayRead('revenue', 'business', 'company.responsibility', true)).toBe(false);
  });
  it('Intelligence Agent arbeitet ohne personenbezogene Daten', () => {
    expect(agentMayRead('intelligence', 'learning', 'insight.followup_timing', false)).toBe(true);
    expect(agentMayRead('intelligence', 'customer', 'contact.preferred_channel', true)).toBe(false);
  });
});

describe('Präferenzlernen', () => {
  const ev = (tag: 'too_pushy', subjectId: string, daysAgo: number) => ({ tag, subjectId, at: new Date(now.getTime() - daysAgo * DAY) });
  it('eine einzelne Korrektur ist keine Präferenz', () => {
    expect(detectPreferencePatterns([ev('too_pushy', 'q1', 1)], now)).toEqual([]);
  });
  it('drei Korrekturen am selben Vorgang sind kein Muster', () => {
    expect(detectPreferencePatterns([1, 2, 3].map((d) => ev('too_pushy', 'q1', d)), now)).toEqual([]);
  });
  it('wiederholte Korrekturen über mehrere Vorgänge ergeben einen Vorschlag', () => {
    const p = detectPreferencePatterns([ev('too_pushy', 'q1', 1), ev('too_pushy', 'q2', 5), ev('too_pushy', 'q3', 9)], now);
    expect(p).toMatchObject([{ key: 'followup.tone', value: 'zurueckhaltend', evidence: 3 }]);
  });
  it('alte Korrekturen verfallen', () => {
    expect(detectPreferencePatterns([ev('too_pushy', 'q1', 100), ev('too_pushy', 'q2', 120), ev('too_pushy', 'q3', 1)], now)).toEqual([]);
  });
  it('erkennt Wechsel von Sie zu Du in einer Bearbeitung', () => {
    const sie = 'Guten Tag,\nich wollte fragen, ob Ihnen das Angebot zusagt und ob Sie Fragen haben.';
    const du = 'Hallo,\nich wollte fragen, ob dir das Angebot zusagt und ob du Fragen hast.';
    expect(detectAddressForm(sie)).toBe('sie');
    expect(detectAddressForm(du)).toBe('du');
    expect(feedbackFromEdit(sie, du)).toContain('address_du');
  });
});

describe('Lernen aus Ergebnissen', () => {
  const outcomes = (step: number, n: number, replies: number) =>
    Array.from({ length: n }, (_, i) => ({ step, replied: i < replies }));
  it('bei wenig Daten nur Beobachtung mit Hinweis', () => {
    const i = deriveStepResponseInsight([...outcomes(1, 8, 3), ...outcomes(2, 5, 1)]);
    expect(i?.epistemic).toBe('observation');
    expect(i?.summary).toContain('zu wenige Fälle');
  });
  it('deutlicher Unterschied mit genug Daten ist ein Zusammenhang – keine Ursache', () => {
    const i = deriveStepResponseInsight([...outcomes(1, 80, 40), ...outcomes(2, 80, 8)]);
    expect(i?.epistemic).toBe('correlation');
    expect(i?.summary).toContain('kein Beweis');
  });
  it('kleine Unterschiede werden als Zufall ausgewiesen', () => {
    expect(deriveStepResponseInsight([...outcomes(1, 40, 12), ...outcomes(2, 40, 10)])?.epistemic).toBe('observation');
  });
  it('erzeugt nie automatisch eine Regel', () => {
    expect(deriveStepResponseInsight([...outcomes(1, 1000, 900), ...outcomes(2, 1000, 10)])?.epistemic).not.toBe('rule');
  });
  it('Wilson-Intervall ist plausibel', () => {
    const w = wilsonInterval(50, 100);
    expect(w.low).toBeCloseTo(0.404, 2);
    expect(w.high).toBeCloseTo(0.596, 2);
  });
});
