/**
 * WhatsApp Business Platform (Cloud API): Webhook-Prüfung, -Auswertung und Textversand.
 *
 * Übernommen aus AI Front Desk (dort mit Beispiel-Nutzlasten im dokumentierten Format getestet).
 * STATUS: Webhook-Auswertung und Signaturprüfung getestet; Versand implementiert und gegen eine
 * Test-Attrappe der Graph-API geprüft. Gegen Metas Live-System erst getestet, wenn ein echtes
 * Meta-Konto verbunden ist (Voraussetzungen: docs/FRONT_DESK.md).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Prüft X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(App-Secret, roher Body). */
export function verifySignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header || !header.startsWith('sha256=') || !appSecret) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
  const given = header.slice('sha256='.length);
  if (given.length !== expected.length || !/^[0-9a-f]+$/i.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

/** GET-Verifizierung beim Einrichten des Webhooks in der Meta-App. */
export function verifySubscription(params: URLSearchParams, verifyToken: string): string | null {
  if (!verifyToken) return null;
  if (params.get('hub.mode') !== 'subscribe') return null;
  const token = params.get('hub.verify_token') ?? '';
  if (token.length !== verifyToken.length || !timingSafeEqual(Buffer.from(token), Buffer.from(verifyToken))) return null;
  return params.get('hub.challenge');
}

export interface InboundMessage {
  kind: 'message';
  phoneNumberId: string;
  externalId: string;
  fromWaId: string;
  profileName: string | null;
  sentAt: Date;
  /** Text für Posteingang und KI. Bei nicht unterstützten Typen ein Hinweis. */
  text: string;
  supported: boolean;
  type: string;
}

export interface StatusUpdate {
  kind: 'status';
  phoneNumberId: string;
  externalId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  error: string | null;
}

export type WebhookEvent = InboundMessage | StatusUpdate;

const TYPE_LABEL: Record<string, string> = {
  audio: 'Sprachnachricht', image: 'Bild', video: 'Video', document: 'Dokument', sticker: 'Sticker',
  location: 'Standort', contacts: 'Kontakt', reaction: 'Reaktion', unsupported: 'Nicht unterstützte Nachricht',
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Wandelt eine Webhook-Nutzlast in fachliche Ereignisse. Unbekanntes wird übersprungen, nie geraten. */
export function parseWebhook(payload: unknown): WebhookEvent[] {
  const root = obj(payload);
  if (root.object !== 'whatsapp_business_account') return [];
  const events: WebhookEvent[] = [];
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry).changes)) {
      const c = obj(change);
      if (c.field !== 'messages') continue;
      const value = obj(c.value);
      const phoneNumberId = str(obj(value.metadata).phone_number_id);
      if (!phoneNumberId) continue;
      const names = new Map<string, string>();
      for (const contact of arr(value.contacts)) {
        const ct = obj(contact);
        const name = str(obj(ct.profile).name);
        if (str(ct.wa_id) && name) names.set(str(ct.wa_id), name);
      }
      for (const m of arr(value.messages)) {
        const msg = obj(m);
        const id = str(msg.id);
        const from = str(msg.from);
        if (!id || !from) continue;
        const type = str(msg.type);
        let text = '';
        let supported = true;
        if (type === 'text') text = str(obj(msg.text).body);
        else if (type === 'button') text = str(obj(msg.button).text);
        else if (type === 'interactive') {
          const i = obj(msg.interactive);
          text = str(obj(i.button_reply).title) || str(obj(i.list_reply).title);
        } else {
          supported = false;
          text = `[${TYPE_LABEL[type] ?? 'Nachricht'} – bitte in WhatsApp ansehen]`;
        }
        if (supported && !text.trim()) { supported = false; text = '[Leere Nachricht]'; }
        const ts = Number(str(msg.timestamp));
        events.push({
          kind: 'message', phoneNumberId, externalId: id, fromWaId: from, profileName: names.get(from) ?? null,
          sentAt: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date(), text: text.slice(0, 4000), supported, type: type || 'unknown',
        });
      }
      for (const s of arr(value.statuses)) {
        const st = obj(s);
        const status = str(st.status);
        if (!['sent', 'delivered', 'read', 'failed'].includes(status) || !str(st.id)) continue;
        const err = obj(arr(st.errors)[0]);
        events.push({
          kind: 'status', phoneNumberId, externalId: str(st.id), status: status as StatusUpdate['status'],
          error: status === 'failed' ? `${str(err.title) || 'Zustellung fehlgeschlagen'}${err.code ? ` (Code ${String(err.code)})` : ''}` : null,
        });
      }
    }
  }
  return events;
}

/**
 * Kundenservice-Fenster: Freie Textnachrichten sind nur bis 24 Stunden nach der letzten
 * Kundennachricht erlaubt. Danach nur genehmigte Vorlagen (noch nicht gebaut).
 */
export function withinServiceWindow(lastInboundAt: Date | null, now: Date): boolean {
  return !!lastInboundAt && now.getTime() - lastInboundAt.getTime() < 24 * 3600 * 1000;
}

// ------------------------------------------------------------------ Versand

export interface WhatsAppCredentials { phoneNumberId: string; accessToken: string }

export interface WhatsAppSender {
  sendText(creds: WhatsAppCredentials, toWaId: string, body: string): Promise<{ externalId: string }>;
}

export class WhatsAppApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: number | null, readonly retryable: boolean) { super(message); }
}

export function graphBaseUrl(): string {
  return `${process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com'}/${process.env.WHATSAPP_GRAPH_VERSION || 'v26.0'}`;
}

/** Echter Versand über die Graph-API: POST {base}/{phone-number-id}/messages. */
export const cloudApiSender: WhatsAppSender = {
  async sendText(creds, toWaId, body) {
    const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(creds.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creds.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: toWaId, type: 'text', text: { preview_url: false, body } }),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => ({}))) as { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number } };
    if (!res.ok) {
      throw new WhatsAppApiError(json.error?.message ?? `WhatsApp-API antwortet mit ${res.status}`, res.status, json.error?.code ?? null, res.status >= 500 || res.status === 429);
    }
    const id = json.messages?.[0]?.id;
    if (!id) throw new WhatsAppApiError('WhatsApp-API hat keine Nachrichten-ID geliefert.', res.status, null, false);
    return { externalId: id };
  },
};
