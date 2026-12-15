/**
 * Schnittstelle zum Postfach des Betriebs.
 *
 * STATUS: Nur die Schnittstelle ist implementiert. Gmail- und Microsoft-365-Anbindung
 * (OAuth, Synchronisation, Versand) sind GEPLANT und noch nicht gebaut. In den Tests
 * wird eine als solche gekennzeichnete Test-Attrappe verwendet.
 */
export interface OutgoingMail {
  /** Deterministische Message-ID: Grundlage für idempotenten Versand. */
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  from: string;
  to: string[];
  subject: string;
  bodyText: string;
}

export interface MailProvider {
  readonly name: string;
  send(mail: OutgoingMail): Promise<void>;
  /**
   * Prüft im "Gesendet"-Ordner, ob eine Mail mit dieser Message-ID schon verschickt wurde.
   * Wird nach Abstürzen genutzt, um Doppelversand auszuschließen.
   */
  wasSent(messageId: string): Promise<boolean>;
}
