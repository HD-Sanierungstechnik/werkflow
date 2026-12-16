/**
 * Öffentliche Eingänge des Front Desk (ohne Anmeldung, weil Kunden und Meta sie aufrufen):
 *   GET  /health
 *   POST /v1/intake/forms/:key        Website-Formular (JSON oder application/x-www-form-urlencoded)
 *   GET  /v1/webhooks/whatsapp        Webhook-Verifizierung (Meta)
 *   POST /v1/webhooks/whatsapp        Eingehende WhatsApp-Nachrichten (Signatur X-Hub-Signature-256)
 *
 * Dazu die Mitarbeiter-Oberfläche mit Anmeldung (siehe staff.ts): /anmelden, /heute, /chancen, /anfragen/:id …
 *
 * Reihenfolge je Anfrage: prüfen → roh sichern (eigene Transaktion) → verarbeiten. Was gesichert ist,
 * geht nicht verloren, auch wenn die Verarbeitung scheitert.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { resolveIntakeRoute, withTenant } from '../db/pool.js';
import { CATEGORIES } from '../domain/intake/understand.js';
import { toE164 } from '../domain/phone.js';
import { parseWebhook, verifySignature, verifySubscription } from '../integrations/whatsapp.js';
import { hashFormKey, loadFormConfig } from '../services/channels.js';
import { receiveInquiryDurable, type FrontDeskDeps, type IntakeAttachment } from '../services/frontDesk.js';
import { createStaffHandler } from './staff.js';

export interface ServerOptions {
  pool: pg.Pool;
  deps?: FrontDeskDeps;
  whatsappAppSecret?: string;
  whatsappVerifyToken?: string;
  /** Anfragen je Formular und IP-Adresse in 10 Minuten. */
  rateLimit?: number;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Sitzungs-Cookie nur über HTTPS senden (in Produktion Pflicht). */
  secureCookies?: boolean;
  /** Öffentliche Adresse der Oberfläche (für Einladungslinks und Origin-Prüfung). */
  publicBaseUrl?: string;
}

export const LIMITS = {
  maxBodyBytes: 36 * 1024 * 1024,
  maxFiles: 5,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalFileBytes: 25 * 1024 * 1024,
  maxTextChars: 5000,
  allowedMime: ['image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp', 'application/pdf'],
};

class HttpError extends Error { constructor(readonly status: number, message: string, readonly details?: string[]) { super(message); } }

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { reject(new HttpError(413, 'Anfrage zu groß.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(text);
}

const str = (v: unknown, max = 300): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

interface FormSubmission {
  fields: { name?: string; email?: string; phone?: string; street?: string; postal_code?: string; city?: string; service?: string; timeframe?: string };
  message: string;
  consent: boolean;
  honeypot: boolean;
  submissionId: string | null;
  files: IntakeAttachment[];
}

/** Prüft eine Formular-Einsendung. Fehlerhafte Daten werden mit Begründung abgewiesen, nicht geraten. */
export function parseFormSubmission(raw: Record<string, unknown>, requireConsent: boolean): FormSubmission {
  const errors: string[] = [];
  const message = str(raw.message, LIMITS.maxTextChars + 1) ?? '';
  if (!message) errors.push('Bitte beschreiben Sie Ihr Anliegen (Feld „message“).');
  if (message.length > LIMITS.maxTextChars) errors.push(`Beschreibung ist zu lang (höchstens ${LIMITS.maxTextChars} Zeichen).`);
  const email = str(raw.email, 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('E-Mail-Adresse ist ungültig.');
  const phone = str(raw.phone, 40);
  if (phone && !toE164(phone)) errors.push('Telefonnummer ist ungültig.');
  if (!email && !phone) errors.push('Bitte geben Sie eine E-Mail-Adresse oder Telefonnummer an, damit wir antworten können.');
  const pc = str(raw.postal_code, 10);
  if (pc && !/^\d{5}$/.test(pc)) errors.push('Postleitzahl muss fünfstellig sein.');
  const service = str(raw.service, 60);
  if (service && !(CATEGORIES as readonly string[]).includes(service)) errors.push('Unbekannte Leistung.');
  const consent = raw.consent === true || raw.consent === 'true' || raw.consent === 'on' || raw.consent === '1';
  if (requireConsent && !consent) errors.push('Bitte stimmen Sie der Verarbeitung Ihrer Angaben zu.');

  const files: IntakeAttachment[] = [];
  const list = Array.isArray(raw.files) ? raw.files : [];
  if (list.length > LIMITS.maxFiles) errors.push(`Höchstens ${LIMITS.maxFiles} Dateien.`);
  let total = 0;
  for (const f of list.slice(0, LIMITS.maxFiles)) {
    const o = (f ?? {}) as Record<string, unknown>;
    const mime = str(o.mimeType, 80) ?? '';
    const data = typeof o.dataBase64 === 'string' ? o.dataBase64 : '';
    const name = (str(o.filename, 120) ?? 'datei').replace(/[^\p{L}\p{N}._ -]/gu, '_');
    if (!LIMITS.allowedMime.includes(mime)) { errors.push(`Dateityp nicht erlaubt: ${name}`); continue; }
    if (!/^[A-Za-z0-9+/=\r\n]*$/.test(data) || !data) { errors.push(`Datei beschädigt: ${name}`); continue; }
    const buf = Buffer.from(data, 'base64');
    if (buf.length > LIMITS.maxFileBytes) { errors.push(`Datei zu groß: ${name}`); continue; }
    total += buf.length;
    files.push({ filename: name, mimeType: mime, content: new Uint8Array(buf) });
  }
  if (total > LIMITS.maxTotalFileBytes) errors.push('Dateien zusammen zu groß.');
  if (errors.length) throw new HttpError(400, 'Angaben unvollständig oder fehlerhaft.', errors);
  const submissionId = str(raw.submission_id, 100);
  return {
    fields: { name: str(raw.name, 120), email, phone, street: str(raw.street, 120), postal_code: pc, city: str(raw.city, 80), service, timeframe: str(raw.timeframe, 120) },
    message, consent, honeypot: !!str(raw.website), submissionId: submissionId && /^[\w-]{8,100}$/.test(submissionId) ? submissionId : null, files,
  };
}

export function createServer(opts: ServerOptions): http.Server {
  const log = opts.log ?? ((m: string) => console.error(m));
  const now = opts.now ?? (() => new Date());
  const hits = new Map<string, number[]>();
  const limit = opts.rateLimit ?? 10;

  const rateLimited = (key: string) => {
    const t = Date.now();
    const recent = (hits.get(key) ?? []).filter((x) => t - x < 10 * 60 * 1000);
    recent.push(t);
    hits.set(key, recent);
    return recent.length > limit;
  };

  async function handleForm(req: http.IncomingMessage, res: http.ServerResponse, key: string) {
    const route = /^wf_form_[\w-]{10,60}$/.test(key) ? await resolveIntakeRoute(opts.pool, 'web_form', hashFormKey(key)) : null;
    if (!route) throw new HttpError(404, 'Formular nicht gefunden.');
    const config = await withTenant(opts.pool, route.tenantId, (db) => loadFormConfig(db, route.connectionId));
    if (!config) throw new HttpError(404, 'Formular nicht gefunden.');
    const origin = req.headers.origin;
    const cors: Record<string, string> = {};
    if (config.allowedOrigins.length) {
      if (origin && !config.allowedOrigins.includes(origin)) throw new HttpError(403, 'Diese Website darf das Formular nicht verwenden.');
      if (origin) Object.assign(cors, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
    }
    if (req.method === 'OPTIONS') {
      return send(res, 204, '', { ...cors, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Nur POST.');
    if (rateLimited(`${key}:${req.socket.remoteAddress}`)) throw new HttpError(429, 'Zu viele Anfragen. Bitte später erneut versuchen.');
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const body = await readBody(req, LIMITS.maxBodyBytes);
    let raw: Record<string, unknown>;
    if (type === 'application/json') {
      try { raw = JSON.parse(body); } catch { throw new HttpError(400, 'Ungültiges JSON.'); }
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new HttpError(400, 'Ungültige Daten.');
    } else if (type === 'application/x-www-form-urlencoded') {
      raw = Object.fromEntries(new URLSearchParams(body));
    } else throw new HttpError(415, 'Nur JSON oder Formulardaten.');
    const sub = parseFormSubmission(raw, config.requireConsent);
    // Honeypot ausgefüllt: Bot. Freundlich antworten, nichts speichern.
    if (sub.honeypot) return send(res, 202, { status: 'received', reference: null }, cors);
    const at = now();
    const result = await receiveInquiryDurable(opts.pool, route.tenantId, {
      channel: 'web_form', externalId: sub.submissionId ?? randomUUID(), connectionId: route.connectionId, receivedAt: at,
      subject: 'Anfrage über das Website-Formular', text: sub.message,
      sender: { name: sub.fields.name, email: sub.fields.email, phone: sub.fields.phone }, form: sub.fields, attachments: sub.files,
      meta: { consent: sub.consent ? { given: true, at: at.toISOString() } : { given: false }, origin: origin ?? null },
    }, opts.deps ?? {}, at);
    if (result.status === 'failed') log(`Formular-Anfrage gesichert, Verarbeitung fehlgeschlagen: ${result.error}`);
    return send(res, 202, {
      status: 'received',
      reference: result.reference,
      message: result.reference ? `Vielen Dank! Ihre Anfrage ist unter ${result.reference} eingegangen.` : 'Vielen Dank! Ihre Anfrage ist eingegangen.',
    }, cors);
  }

  async function handleWhatsApp(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method === 'GET') {
      const challenge = verifySubscription(url.searchParams, opts.whatsappVerifyToken ?? '');
      return challenge ? send(res, 200, challenge) : send(res, 403, 'Forbidden');
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Nur GET/POST.');
    if (!opts.whatsappAppSecret) {
      log('WhatsApp-Webhook ohne WHATSAPP_APP_SECRET: abgewiesen.');
      throw new HttpError(503, 'WhatsApp ist nicht eingerichtet.');
    }
    const body = await readBody(req, 2 * 1024 * 1024);
    const sig = req.headers['x-hub-signature-256'];
    if (!verifySignature(body, typeof sig === 'string' ? sig : null, opts.whatsappAppSecret)) throw new HttpError(401, 'Signatur ungültig.');
    let payload: unknown;
    try { payload = JSON.parse(body); } catch { throw new HttpError(400, 'Ungültiges JSON.'); }
    let processed = 0;
    for (const ev of parseWebhook(payload)) {
      if (ev.kind !== 'message') continue;
      const route = await resolveIntakeRoute(opts.pool, 'whatsapp', ev.phoneNumberId);
      if (!route) { log(`WhatsApp-Nachricht für unbekannte Nummer ${ev.phoneNumberId} ignoriert.`); continue; }
      await receiveInquiryDurable(opts.pool, route.tenantId, {
        channel: 'whatsapp', externalId: ev.externalId, connectionId: route.connectionId, receivedAt: ev.sentAt,
        text: ev.text, sender: { name: ev.profileName, phone: `+${ev.fromWaId}` },
        meta: { whatsappType: ev.type, supported: ev.supported },
      }, opts.deps ?? {}, now());
      processed++;
    }
    return send(res, 200, { ok: true, processed });
  }

  const staff = createStaffHandler({ pool: opts.pool, deps: opts.deps, secureCookies: opts.secureCookies, publicBaseUrl: opts.publicBaseUrl, now: opts.now, log });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (url.pathname === '/health') return send(res, 200, { ok: true });
      if (await staff(req, res, url)) return;
      const form = /^\/v1\/intake\/forms\/([^/]+)$/.exec(url.pathname);
      if (form) return await handleForm(req, res, decodeURIComponent(form[1]!));
      if (url.pathname === '/v1/webhooks/whatsapp') return await handleWhatsApp(req, res, url);
      return send(res, 404, { error: 'Nicht gefunden.' });
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message, ...(err.details ? { details: err.details } : {}) });
      log(`Fehler bei ${req.method} ${url.pathname}: ${(err as Error).message}`);
      // 500 lässt Meta erneut zustellen; die Idempotenz verhindert Doppelungen.
      return send(res, 500, { error: 'Interner Fehler. Bitte später erneut versuchen.' });
    }
  });
}
