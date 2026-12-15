import { describe, expect, it } from 'vitest';
import { composeFollowUp } from '../../src/domain/composer.js';
import { PermissionDenied, assertCan, can, mayAutoSend } from '../../src/domain/access.js';
import { encryptSecret, decryptSecret, keyRingFromEnv } from '../../src/security/secrets.js';
import { settings } from './fixtures.js';
import { randomBytes } from 'node:crypto';

const base = {
  step: 1, totalSteps: 3, quote: { quoteNumber: 'AN-14', title: 'Badsanierung', sentAt: new Date('2026-03-02T09:00:00Z') },
  customer: { name: 'Maria Schulz' }, originalSubject: 'Angebot AN-14 Badsanierung', settings,
};

describe('Nachfass-Mails', () => {
  it('enthält nur bekannte Fakten und bleibt im Mail-Verlauf', () => {
    const m = composeFollowUp(base);
    expect(m.subject).toBe('Re: Angebot AN-14 Badsanierung');
    expect(m.bodyText).toContain('AN-14 vom 02.03.2026');
    expect(m.bodyText).toContain('Badsanierung');
    expect(m.bodyText).toMatch(/^Guten Tag Maria Schulz,/);
    expect(m.bodyText).not.toMatch(/rabatt|nur noch|letzte chance|frau|herr/i);
  });
  it('rät nie das Geschlecht und kommt ohne Namen aus', () => {
    expect(composeFollowUp({ ...base, customer: { name: null } }).bodyText).toMatch(/^Guten Tag,/);
  });
  it('wendet bestätigte Präferenzen an und weist sie aus', () => {
    const m = composeFollowUp({ ...base, preferences: { tone: 'zurueckhaltend', addressForm: 'du' } });
    expect(m.bodyText).toMatch(/^Hallo Maria Schulz,/);
    expect(m.bodyText).toContain('dir');
    expect(m.appliedPreferences).toEqual(['Tonalität: zurueckhaltend', 'Anrede: du']);
  });
  it('kündigt im letzten Schritt den Abschluss an', () => {
    expect(composeFollowUp({ ...base, step: 3 }).bodyText).toContain('ein letztes Mal');
  });
});

describe('Rechte und Tarife', () => {
  it('Betrachter dürfen nichts freigeben, Mitarbeiter keine Einstellungen ändern', () => {
    expect(can('viewer', 'followup.approve')).toBe(false);
    expect(can('staff', 'followup.approve')).toBe(true);
    expect(can('staff', 'settings.update')).toBe(false);
    expect(() => assertCan('staff', 'memory.delete')).toThrow(PermissionDenied);
  });
  it('automatischer Versand braucht Tarif UND Einstellung UND Schritt', () => {
    const on = { autoSendEnabled: true, autoSendSteps: [1, 2] };
    expect(mayAutoSend('starter', on, 1)).toBe(false);
    expect(mayAutoSend('professional', on, 1)).toBe(true);
    expect(mayAutoSend('professional', on, 2)).toBe(false);
    expect(mayAutoSend('autonomous', { ...on, autoSendEnabled: false }, 1)).toBe(false);
  });
});

describe('Verschlüsselung von Zugangsdaten', () => {
  const ring = keyRingFromEnv(`1:${randomBytes(32).toString('base64')},2:${randomBytes(32).toString('base64')}`);
  it('verschlüsselt und entschlüsselt mit aktueller Schlüsselversion', () => {
    const { ciphertext, keyVersion } = encryptSecret('refresh-token-123', ring, 'tenantA:gmail');
    expect(keyVersion).toBe(2);
    expect(ciphertext).not.toContain('refresh-token');
    expect(decryptSecret(ciphertext, keyVersion, ring, 'tenantA:gmail')).toBe('refresh-token-123');
  });
  it('lässt sich nicht in einen anderen Mandanten kopieren', () => {
    const { ciphertext, keyVersion } = encryptSecret('secret', ring, 'tenantA:gmail');
    expect(() => decryptSecret(ciphertext, keyVersion, ring, 'tenantB:gmail')).toThrow();
  });
  it('erkennt Manipulation', () => {
    const { ciphertext, keyVersion } = encryptSecret('secret', ring, 'a');
    const raw = Buffer.from(ciphertext, 'base64'); raw[raw.length - 1]! ^= 1;
    expect(() => decryptSecret(raw.toString('base64'), keyVersion, ring, 'a')).toThrow();
  });
});
