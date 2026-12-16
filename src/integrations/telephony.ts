/**
 * Telefon-Eingang – SCHNITTSTELLE, KEINE IMPLEMENTIERUNG.
 *
 * STATUS: geplant. Es gibt bewusst keinen Adapter, der Anrufe annimmt oder transkribiert.
 * Heute nutzbar ist die Telefonnotiz: Wer im Betrieb einen Anruf annimmt, erfasst ihn mit
 * `recordPhoneNote` (services/frontDesk.ts); daraus entsteht derselbe Vorgang wie aus Mail oder Formular.
 *
 * Technische Voraussetzungen für echte Telefonie (siehe docs/FRONT_DESK.md):
 *  - Telefonanbieter mit Webhook für Anrufe/Mailbox (z. B. sipgate, Twilio, Vonage, Placetel)
 *  - Signaturprüfung der Webhooks, Rufnummernzuordnung zum Betrieb (connections.routing_key)
 *  - Transkription (Speech-to-Text) mit Auftragsverarbeitungsvertrag und EU-Verarbeitung
 *  - Hinweis an Anrufende, dass aufgezeichnet bzw. transkribiert wird (Einwilligung)
 *
 * Ein Adapter liefert nur ein `PhoneIntakeEvent`. Alles Weitere (Verständnis, Dubletten, Priorität,
 * Übergabe) läuft über `receiveInquiry` wie bei jedem anderen Kanal.
 */

export interface PhoneIntakeEvent {
  /** ID des Anrufs/der Mailbox-Nachricht beim Anbieter: Grundlage der Idempotenz. */
  providerCallId: string;
  /** Angerufene Rufnummer des Betriebs (E.164), über die der Mandant bestimmt wird. */
  calledNumberE164: string;
  /** Anrufer; unterdrückte Nummer = null (wird nie geraten). */
  callerE164: string | null;
  startedAt: Date;
  durationSeconds: number;
  kind: 'voicemail' | 'missed_call' | 'answered_call';
  /** Transkript, nur wenn der Anbieter eines geliefert hat. */
  transcript: string | null;
}

export interface PhoneIntakeProvider {
  readonly name: string;
  /** Prüft die Signatur des Anbieter-Webhooks. */
  verifyRequest(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean;
  /** Wandelt den Webhook in Ereignisse um. Unbekanntes wird übersprungen, nie geraten. */
  parse(rawBody: string): PhoneIntakeEvent[];
}
