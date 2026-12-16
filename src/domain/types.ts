/**
 * Gemeinsame Domänentypen von WERKFLOW REVENUE.
 *
 * Grundsatz: Diese Typen beschreiben nur, was das System tatsächlich weiß.
 * Unbekannte Werte sind `null`, niemals geschätzt oder erfunden.
 */

export type TenantId = string;
export type Id = string;

export type Role = 'owner' | 'admin' | 'staff' | 'viewer';

export type Plan = 'starter' | 'professional' | 'autonomous';

export interface Attachment {
  filename: string;
  mimeType: string;
}

/** Eine einzelne Nachricht (zunächst nur E-Mail). */
export interface Message {
  id: Id;
  tenantId: TenantId;
  direction: 'inbound' | 'outbound';
  channel: 'email' | 'web_form' | 'whatsapp' | 'phone_note';
  /** RFC-5322 Message-ID ohne spitze Klammern, eindeutig pro Mandant. */
  externalId: string;
  inReplyTo: string | null;
  references: string[];
  fromAddress: string;
  toAddresses: string[];
  subject: string;
  bodyText: string;
  sentAt: Date;
  attachments: Attachment[];
  /** Relevante Header in Kleinbuchstaben, z. B. auto-submitted, x-autoreply. */
  headers: Record<string, string>;
}

export type QuoteStatus = 'open' | 'accepted' | 'declined' | 'expired' | 'withdrawn';

export interface Quote {
  id: Id;
  tenantId: TenantId;
  customerId: Id;
  quoteNumber: string | null;
  title: string;
  /** Netto in Cent, nur wenn tatsächlich bekannt. */
  amountNetCents: number | null;
  sentAt: Date;
  validUntil: Date | null;
  sourceMessageId: Id | null;
  status: QuoteStatus;
}

export interface Customer {
  id: Id;
  tenantId: TenantId;
  name: string | null;
  email: string | null;
  /** Kunde hat Kontaktaufnahmen widersprochen (DSGVO Art. 21 / UWG §7). */
  doNotContact: boolean;
}

export type FollowUpStatus =
  | 'draft' // vorbereitet, wartet auf Freigabe
  | 'approved' // freigegeben, wartet auf Versand
  | 'sending' // Versand beansprucht (Sperre gegen Doppelversand)
  | 'sent'
  | 'failed'
  | 'cancelled';

export interface FollowUp {
  id: Id;
  tenantId: TenantId;
  quoteId: Id;
  step: number; // 1, 2, 3 …
  status: FollowUpStatus;
  subject: string;
  bodyText: string;
  scheduledFor: Date;
  sentAt: Date | null;
  /** Deterministische Message-ID der ausgehenden Mail, für idempotenten Versand. */
  outboundMessageId: string;
  createdAt: Date;
}

export interface SendWindow {
  /** IANA-Zeitzone, z. B. Europe/Berlin */
  timeZone: string;
  /** 1 = Montag … 7 = Sonntag */
  weekdays: number[];
  startHour: number; // inklusive
  endHour: number; // exklusive
  /** Gesetzliche Feiertage vermeiden. */
  avoidPublicHolidays: boolean;
}

export interface RevenueSettings {
  /** Tage nach letztem Kontakt bis Nachfass-Schritt n (Index 0 = Schritt 1). */
  followUpDelaysDays: number[];
  /** Mindestabstand zu JEDER Kommunikation mit dem Kunden. */
  minDaysSinceAnyContact: number;
  /** @deprecated Ersetzt durch Autonomiestufe "autonomous" (autonomy_settings). Wird ignoriert. */
  autoSendEnabled: boolean;
  /** Welche Schritte automatisch (ohne Freigabe) gesendet werden dürfen – nur in Stufe "autonomous". */
  autoSendSteps: number[];
  sendWindow: SendWindow;
  addressForm: 'sie' | 'du';
  senderName: string;
  companyName: string;
  signature: string;
}

export const DEFAULT_SETTINGS: Omit<RevenueSettings, 'senderName' | 'companyName' | 'signature'> = {
  followUpDelaysDays: [5, 10, 21],
  minDaysSinceAnyContact: 3,
  autoSendEnabled: false,
  autoSendSteps: [],
  sendWindow: {
    timeZone: 'Europe/Berlin',
    weekdays: [1, 2, 3, 4, 5],
    startHour: 8,
    endHour: 18,
    avoidPublicHolidays: true,
  },
  addressForm: 'sie',
};
