/**
 * Hilfen für Tests gegen einen ECHTEN IMAP-Server (Dovecot, gestartet mit scripts/test-imap-server.sh).
 * Hier wird nur der Testserver befüllt; WERKFLOW selbst greift ausschließlich lesend zu.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { ImapFlow } from 'imapflow';
import { PDFDocument, StandardFonts } from 'pdf-lib';

export const IMAP_HOST = process.env.TEST_IMAP_HOST ?? '127.0.0.1';
export const IMAP_PORT = Number(process.env.TEST_IMAP_PORT ?? 1143);
export const USERS_FILE = process.env.TEST_IMAP_USERS_FILE ?? '/tmp/werkflow-imap/users';

export const ACCOUNTS = {
  huber: { user: 'huber@test.local', password: 'test-passwort-huber' },
  meier: { user: 'meier@test.local', password: 'test-passwort-meier' },
} as const;

export function imapInput(acc: { user: string; password: string }, account = acc.user) {
  return { host: IMAP_HOST, port: IMAP_PORT, secure: false, user: acc.user, password: acc.password, account };
}

async function admin(acc: { user: string; password: string }) {
  const c = new ImapFlow({ host: IMAP_HOST, port: IMAP_PORT, secure: false, auth: { user: acc.user, pass: acc.password }, logger: false });
  c.on('error', () => undefined);
  await c.connect();
  return c;
}

export async function resetMailbox(acc: { user: string; password: string }) {
  const c = await admin(acc);
  try {
    for (const box of ['INBOX', 'Sent']) {
      const mb = await c.mailboxOpen(box);
      if (mb.exists > 0) await c.messageDelete('1:*');
    }
  } finally { await c.logout(); }
}

export async function deliver(acc: { user: string; password: string }, folder: 'INBOX' | 'Sent', raw: string, date: Date) {
  const c = await admin(acc);
  try { await c.append(folder, raw, ['\\Seen'], date); } finally { await c.logout(); }
}

/** Passwort auf dem Testserver ändern (simuliert: Inhaber hat das Postfach-Passwort geändert). */
export async function setServerPassword(user: string, password: string) {
  const lines = (await readFile(USERS_FILE, 'utf8')).split('\n').filter((l) => l && !l.startsWith(`${user}:`));
  lines.push(`${user}:{PLAIN}${password}`);
  await writeFile(USERS_FILE, lines.join('\n') + '\n');
  // Dovecot liest die Datei bei Änderung neu ein; warten, bis das neue Passwort gilt.
  for (let i = 0; i < 40; i++) {
    try { const c = await admin({ user, password }); await c.logout(); return; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  throw new Error(`Testserver übernimmt neues Passwort für ${user} nicht.`);
}

export async function makePdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  if (lines.length) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    lines.forEach((l, i) => page.drawText(l, { x: 50, y: 750 - i * 18, size: 11, font }));
  }
  return doc.save();
}

export function rawMail(m: {
  from: string; fromName?: string; to: string; toName?: string; subject: string; body: string; messageId: string; date: Date;
  inReplyTo?: string; pdf?: { filename: string; bytes: Uint8Array }; headers?: Record<string, string>;
}): string {
  const enc = (s: string) => `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;
  const head = [
    `From: ${m.fromName ? `${enc(m.fromName)} ` : ''}<${m.from}>`,
    `To: ${m.toName ? `${enc(m.toName)} ` : ''}<${m.to}>`,
    `Subject: ${enc(m.subject)}`,
    `Message-ID: <${m.messageId}>`,
    `Date: ${m.date.toUTCString()}`,
    'MIME-Version: 1.0',
    ...(m.inReplyTo ? [`In-Reply-To: <${m.inReplyTo}>`, `References: <${m.inReplyTo}>`] : []),
    ...Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
  ];
  const text = Buffer.from(m.body).toString('base64');
  if (!m.pdf) return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', text, ''].join('\r\n');
  const b = 'wf-boundary-42';
  const pdf = Buffer.from(m.pdf.bytes).toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    ...head, `Content-Type: multipart/mixed; boundary="${b}"`, '',
    `--${b}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', text,
    `--${b}`, `Content-Type: application/pdf; name="${m.pdf.filename}"`, `Content-Disposition: attachment; filename="${m.pdf.filename}"`,
    'Content-Transfer-Encoding: base64', '', pdf, `--${b}--`, '',
  ].join('\r\n');
}
