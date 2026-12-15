/**
 * Gemeinsame Sprache aller Anbindungen (Postfach, Fachsoftware, Dateien).
 *
 * Jede Anbindung liefert: Verbindungstest, Rechteprüfung, Abruf ab einem Fortschrittsstand
 * (Erstimport und inkrementell) und klassifizierte Fehler. Verbindungsdaten, Sync-Protokoll,
 * Fehlerbehandlung, Wiederholung und Widerruf übernimmt `services/connections.ts` einheitlich.
 */
import type { IncomingMessage } from '../services/ingestion.js';

export type ConnectorErrorKind =
  | 'auth'          // Zugangsdaten falsch oder abgelaufen → Inhaber muss neu verbinden
  | 'unreachable'   // Server nicht erreichbar → automatisch erneut versuchen
  | 'permission'    // Ordner/Bereich fehlt oder nicht lesbar
  | 'protocol';     // unerwartete Antwort des Servers

export class ConnectorError extends Error {
  constructor(public readonly kind: ConnectorErrorKind, message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'ConnectorError';
  }
  get retryable(): boolean { return this.kind === 'unreachable'; }
}

export interface ConnectionTestResult {
  ok: boolean;
  /** Was die Anbindung lesen kann, z. B. { inbox: 'INBOX', sent: 'Gesendet' }. */
  scopes: Record<string, string | null>;
  /** Hinweise für den Inhaber (deutsch). */
  notes: string[];
  error?: ConnectorError;
}

export interface MailCursor { uidValidity: string; lastUid: number }

export interface MailBatch {
  messages: IncomingMessage[];
  cursor: MailCursor;
  /** Der Server hat die Ordnernummerierung zurückgesetzt (UIDVALIDITY geändert): alles neu lesen. Duplikate verhindert die Aufnahme. */
  resetDetected: boolean;
  /** Es liegen noch weitere Nachrichten vor (Stapelgrenze erreicht). */
  more: boolean;
}

export type MailScope = 'inbox' | 'sent';

/** Lesender Zugriff auf ein Postfach. Kein Löschen, kein Verschieben, kein Markieren. */
export interface MailSource {
  test(): Promise<ConnectionTestResult>;
  fetch(scope: MailScope, cursor: MailCursor | null, opts: { since: Date; limit: number }): Promise<MailBatch>;
  close(): Promise<void>;
}
