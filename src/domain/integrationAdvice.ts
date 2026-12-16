/**
 * Empfehlungen beim Verbinden: Welcher Weg passt zu diesem Betrieb?
 *
 * Voreinstellungen für Hoster sind nur Vorschläge zum Ausfüllen. Ob sie stimmen, entscheidet der
 * Verbindungstest gegen den echten Server, nicht diese Liste.
 * Quelle der Servernamen: teltarif.de, „E-Mail konfigurieren: POP- und IMAP-Daten“ (Stand 28.10.2026).
 * Strato ist dort nicht aufgeführt und deshalb bewusst NICHT voreingestellt (manuelle Eingabe).
 */
import { normalizeEmail } from './text.js';

export interface ImapPreset { provider: string; host: string; port: number; secure: boolean; hint: string | null }

const PRESETS: Array<{ domains: RegExp; preset: ImapPreset }> = [
  { domains: /^(t-online\.de|magenta\.de)$/, preset: { provider: 'Telekom (T-Online)', host: 'secureimap.t-online.de', port: 993, secure: true, hint: 'Telekom verlangt ein eigenes „Passwort für E-Mail-Programme“, nicht das Kundencenter-Passwort.' } },
  { domains: /^(gmx\.de|gmx\.net|gmx\.at|gmx\.ch)$/, preset: { provider: 'GMX', host: 'imap.gmx.net', port: 993, secure: true, hint: 'IMAP muss in den GMX-Einstellungen aktiviert sein. Mit Zwei-Faktor-Anmeldung ein App-Passwort verwenden.' } },
  { domains: /^web\.de$/, preset: { provider: 'WEB.DE', host: 'imap.web.de', port: 993, secure: true, hint: 'IMAP muss in den WEB.DE-Einstellungen aktiviert sein. Mit Zwei-Faktor-Anmeldung ein App-Passwort verwenden.' } },
];

export type IntegrationPath =
  | { kind: 'imap'; preset: ImapPreset | null; reason: string }
  | { kind: 'planned'; name: string; reason: string; meanwhile: string };

/**
 * Bei eigener Firmendomain (z. B. info@huber-sanitaer.de) ist der Hoster aus der Adresse nicht erkennbar:
 * Dann wird IMAP mit manueller Servereingabe vorgeschlagen (die Daten stehen in der Hoster-Verwaltung).
 */
export function recommendMailConnection(email: string): IntegrationPath {
  const domain = normalizeEmail(email).split('@')[1] ?? '';
  if (/^(gmail\.com|googlemail\.com)$/.test(domain)) {
    return {
      kind: 'planned', name: 'Gmail',
      reason: 'Gmail-Lesezugriff erfordert eine Sicherheitsprüfung durch Google, die noch aussteht.',
      meanwhile: 'Angebote können bis dahin per CSV-Export aus der Fachsoftware importiert werden.',
    };
  }
  if (/^(outlook\.(de|com)|hotmail\.(de|com)|live\.(de|com))$/.test(domain)) {
    return {
      kind: 'planned', name: 'Microsoft 365 / Outlook',
      reason: 'Die Microsoft-Anbindung ist geplant, aber noch nicht gegen einen echten Microsoft-Zugang getestet.',
      meanwhile: 'Angebote können bis dahin per CSV-Export aus der Fachsoftware importiert werden.',
    };
  }
  const hit = PRESETS.find((p) => p.domains.test(domain));
  if (hit) return { kind: 'imap', preset: hit.preset, reason: `Postfach bei ${hit.preset.provider}: Verbindung über IMAP, nur lesend.` };
  return {
    kind: 'imap', preset: null,
    reason: 'Eigene Firmendomain: Server und Port stehen in der Verwaltung Ihres Hosters (z. B. IONOS: imap.ionos.de, Port 993). Verbindung über IMAP, nur lesend.',
  };
}
