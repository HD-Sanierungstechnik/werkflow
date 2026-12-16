/**
 * IMAP-Postfach, NUR LESEND (IONOS, Telekom, GMX, WEB.DE, eigene Server …).
 *
 * Ordner werden ausschließlich mit `readOnly` geöffnet: WERKFLOW setzt keine Gelesen-Markierung,
 * verschiebt und löscht nichts. Getestet gegen einen echten Dovecot-Server (tests/imap).
 */
import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import type { IncomingMessage } from '../services/ingestion.js';
import { ConnectorError, type ConnectionTestResult, type MailBatch, type MailCursor, type MailScope, type MailSource } from './connector.js';

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** Wird nur im Arbeitsspeicher gehalten; gespeichert ist es ausschließlich verschlüsselt. */
  password: string;
  /** Mailadresse des Betriebs (Absender ausgehender Angebote). */
  account: string;
}

const HEADER_KEYS = ['auto-submitted', 'x-autoreply', 'x-autorespond', 'x-auto-response-suppress', 'precedence', 'list-id', 'list-unsubscribe'];
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function classifyImapError(err: unknown): ConnectorError {
  if (err instanceof ConnectorError) return err;
  const e = err as { authenticationFailed?: boolean; code?: string; serverResponseCode?: string; message?: string };
  if (e?.authenticationFailed || e?.serverResponseCode === 'AUTHENTICATIONFAILED') {
    return new ConnectorError('auth', 'Anmeldung am Postfach fehlgeschlagen: Benutzername oder Passwort stimmt nicht (mehr).', err);
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'NoConnection', 'ConnectionTimeout', 'EAI_AGAIN'].includes(e?.code ?? '')) {
    return new ConnectorError('unreachable', 'Mailserver nicht erreichbar. WERKFLOW versucht es automatisch erneut.', err);
  }
  return new ConnectorError('protocol', `Unerwartete Antwort des Mailservers: ${e?.message ?? String(err)}`, err);
}

function addresses(a: AddressObject | AddressObject[] | undefined): { address: string; name: string }[] {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  return list.flatMap((x) => x.value).filter((v) => !!v.address).map((v) => ({ address: v.address as string, name: v.name ?? '' }));
}

export function toIncoming(parsed: ParsedMail, direction: 'inbound' | 'outbound', fallbackId: string, internalDate?: Date): IncomingMessage {
  const from = addresses(parsed.from)[0];
  const to = [...addresses(parsed.to), ...addresses(parsed.cc)];
  const headers: Record<string, string> = {};
  for (const k of HEADER_KEYS) {
    const v = parsed.headers.get(k);
    if (v !== undefined && v !== null) headers[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  const refs = parsed.references;
  return {
    direction,
    externalId: parsed.messageId ?? fallbackId,
    inReplyTo: parsed.inReplyTo ?? null,
    references: Array.isArray(refs) ? refs : refs ? [refs] : [],
    fromAddress: from?.address ?? '',
    toAddresses: to.map((t) => t.address),
    subject: parsed.subject ?? '',
    bodyText: parsed.text ?? '',
    sentAt: parsed.date ?? internalDate ?? new Date(),
    headers,
    counterpartName: (direction === 'outbound' ? to[0]?.name : from?.name) || null,
    attachments: parsed.attachments.map((att) => ({
      filename: att.filename ?? 'anhang',
      mimeType: att.contentType,
      // Inhalt nur für PDFs (Angebotsdaten, danach verworfen) und Fotos eingehender Anfragen
      // (Front Desk, mit Aufbewahrungsfrist in intake_files).
      ...((att.contentType === 'application/pdf' && att.size <= MAX_ATTACHMENT_BYTES)
        || (direction === 'inbound' && att.contentType.startsWith('image/') && att.size <= MAX_IMAGE_BYTES)
        ? { content: new Uint8Array(att.content) } : {}),
    })),
  };
}

export class ImapMailSource implements MailSource {
  private client: ImapFlow | null = null;
  private folders: { inbox: string | null; sent: string | null } | null = null;

  constructor(private readonly s: ImapSettings) {}

  private async connect(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    const options = {
      host: this.s.host, port: this.s.port, secure: this.s.secure,
      auth: { user: this.s.user, pass: this.s.password },
      logger: false, disableAutoIdle: true, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
    } as ImapFlowOptions;
    const client = new ImapFlow(options);
    client.on('error', () => { /* Fehler werden über die aufrufende Operation gemeldet */ });
    try {
      await client.connect();
    } catch (err) {
      throw classifyImapError(err);
    }
    this.client = client;
    return client;
  }

  private async resolveFolders(client: ImapFlow) {
    if (this.folders) return this.folders;
    const list = await client.list();
    const inbox = list.find((f) => f.path.toUpperCase() === 'INBOX')?.path ?? null;
    const sent = list.find((f) => f.specialUse === '\\Sent')?.path ?? null;
    this.folders = { inbox, sent };
    return this.folders;
  }

  async test(): Promise<ConnectionTestResult> {
    try {
      const client = await this.connect();
      const folders = await this.resolveFolders(client);
      const notes: string[] = [];
      if (!folders.sent) {
        return {
          ok: false, scopes: folders, notes: ['Kein Gesendet-Ordner gefunden. Ohne ihn kann WERKFLOW keine verschickten Angebote erkennen.'],
          error: new ConnectorError('permission', 'Gesendet-Ordner nicht gefunden.'),
        };
      }
      for (const path of [folders.inbox, folders.sent]) {
        if (!path) continue;
        const lock = await client.getMailboxLock(path, { readOnly: true });
        lock.release();
      }
      notes.push(`Posteingang „${folders.inbox}“ und Gesendet-Ordner „${folders.sent}“ lesbar. WERKFLOW greift nur lesend zu.`);
      return { ok: true, scopes: folders, notes };
    } catch (err) {
      const error = classifyImapError(err);
      return { ok: false, scopes: {}, notes: [error.message], error };
    }
  }

  async fetch(scope: MailScope, cursor: MailCursor | null, opts: { since: Date; limit: number }): Promise<MailBatch> {
    let client: ImapFlow;
    try {
      client = await this.connect();
    } catch (err) { throw classifyImapError(err); }
    try {
      const folders = await this.resolveFolders(client);
      const path = scope === 'inbox' ? folders.inbox : folders.sent;
      if (!path) throw new ConnectorError('permission', scope === 'sent' ? 'Gesendet-Ordner nicht gefunden.' : 'Posteingang nicht gefunden.');
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        const box = client.mailbox;
        if (!box) throw new ConnectorError('protocol', 'Ordner konnte nicht geöffnet werden.');
        const uidValidity = String(box.uidValidity);
        const resetDetected = !!cursor && cursor.uidValidity !== uidValidity;
        const lastUid = cursor && !resetDetected ? cursor.lastUid : 0;
        const query = lastUid === 0 ? { since: opts.since } : { uid: `${lastUid + 1}:*` };
        const found = ((await client.search(query, { uid: true })) || []).filter((u) => u > lastUid).sort((a, b) => a - b);
        const batch = found.slice(0, opts.limit);
        const more = found.length > batch.length;
        const messages: IncomingMessage[] = [];
        if (batch.length) {
          const fetched = await client.fetchAll(batch.join(','), { uid: true, source: true, internalDate: true }, { uid: true });
          fetched.sort((a, b) => a.uid - b.uid);
          for (const msg of fetched) {
            if (!msg.source) continue;
            const parsed = await simpleParser(msg.source);
            const internal = msg.internalDate ? new Date(msg.internalDate) : undefined;
            messages.push(toIncoming(parsed, scope === 'sent' ? 'outbound' : 'inbound', `imap-${uidValidity}-${msg.uid}@${this.s.account}`, internal));
          }
        }
        const highest = batch.length ? batch[batch.length - 1]! : lastUid;
        // Beim Erstimport ohne weitere Treffer: Ältere Mails (vor `since`) gelten als gesichtet.
        const nextUid = more ? highest : Math.max(highest, (box.uidNext ?? 1) - 1);
        return { messages, cursor: { uidValidity, lastUid: nextUid }, resetDetected, more };
      } finally {
        lock.release();
      }
    } catch (err) {
      throw classifyImapError(err);
    }
  }

  async close(): Promise<void> {
    try { await this.client?.logout(); } catch { /* Verbindung ggf. schon weg */ }
    this.client = null;
  }
}
