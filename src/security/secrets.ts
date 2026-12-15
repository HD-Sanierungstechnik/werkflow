/**
 * Verschlüsselung von Zugangsdaten (z. B. OAuth-Refresh-Tokens) mit AES-256-GCM.
 *
 * Der Schlüssel kommt aus der Umgebung (WERKFLOW_ENCRYPTION_KEYS), niemals aus dem Code.
 * Schlüsselrotation: Mehrere Versionen werden unterstützt; neu verschlüsselt wird
 * immer mit der höchsten Version.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface KeyRing {
  current: number;
  keys: Map<number, Buffer>;
}

/** Format: "1:<base64-32-byte>,2:<base64-32-byte>" */
export function keyRingFromEnv(value = process.env.WERKFLOW_ENCRYPTION_KEYS): KeyRing {
  if (!value) throw new Error('WERKFLOW_ENCRYPTION_KEYS ist nicht gesetzt.');
  const keys = new Map<number, Buffer>();
  for (const part of value.split(',')) {
    const [v, b64] = part.split(':');
    const key = Buffer.from(b64 ?? '', 'base64');
    if (!v || key.length !== 32) throw new Error('Ungültiger Schlüssel: erwartet 32 Byte (base64).');
    keys.set(Number(v), key);
  }
  return { current: Math.max(...keys.keys()), keys };
}

export function encryptSecret(plaintext: string, ring: KeyRing, aad: string): { ciphertext: string; keyVersion: number } {
  const key = ring.keys.get(ring.current)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext: Buffer.concat([iv, tag, enc]).toString('base64'), keyVersion: ring.current };
}

/** `aad` bindet das Geheimnis an seinen Kontext (z. B. Mandant + Anbieter): kein Umkopieren möglich. */
export function decryptSecret(ciphertext: string, keyVersion: number, ring: KeyRing, aad: string): string {
  const key = ring.keys.get(keyVersion);
  if (!key) throw new Error(`Schlüsselversion ${keyVersion} nicht verfügbar.`);
  const raw = Buffer.from(ciphertext, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
