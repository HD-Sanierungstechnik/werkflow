/**
 * Anmeldung und Mitarbeiter-Oberfläche gegen echte PostgreSQL und einen echten HTTP-Server.
 */
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '../../src/db/pool.js';
import { createServer } from '../../src/http/server.js';
import {
  acceptInvite, AuthError, createInvite, describeInvite, disableUser, login, logout, resolveSession,
} from '../../src/services/auth.js';
import { setIntakeLevel } from '../../src/services/autonomy.js';
import { receiveInquiry } from '../../src/services/frontDesk.js';
import { freshDb, seedTenant } from './helpers.js';

const NOW = new Date('2026-12-16T09:00:00Z');
const PW = 'sehr-sicheres-passwort';

let pool: pg.Pool;
let A: Awaited<ReturnType<typeof seedTenant>>;
let B: Awaited<ReturnType<typeof seedTenant>>;
const tx = <T>(tenantId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(pool, tenantId, fn);
const emailOf = async (userId: string) => (await pool.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0].email as string;

/** Setzt über den echten Einladungsweg ein Passwort. */
async function activate(tenantId: string, ownerId: string, userId: string) {
  const email = await emailOf(userId);
  const role = (await pool.query('SELECT role FROM users WHERE id = $1', [userId])).rows[0].role;
  const inv = await tx(tenantId, (db) => createInvite(db, tenantId, ownerId, email, role, NOW));
  await acceptInvite(pool, inv.token, PW, {}, NOW);
  return email;
}

beforeEach(async () => {
  if (pool) await pool.end();
  pool = await freshDb();
  A = await seedTenant(pool, 'Huber SHK');
  B = await seedTenant(pool, 'Meier Bad');
});
afterAll(async () => { await pool?.end(); });

describe('Anmeldung (Service)', () => {
  it('Einladung: Passwort setzen, Link nur einmal, alte Links werden ungültig; Token nur als Hash gespeichert', async () => {
    const email = await emailOf(A.staff);
    const first = await tx(A.tenantId, (db) => createInvite(db, A.tenantId, A.owner, email, 'staff', NOW));
    const second = await tx(A.tenantId, (db) => createInvite(db, A.tenantId, A.owner, email, 'staff', NOW));
    expect(await describeInvite(pool, first.token)).toBeNull(); // durch neuen Link ersetzt
    expect(await describeInvite(pool, second.token)).toEqual({ email, tenantName: 'Huber SHK' });
    await expect(acceptInvite(pool, second.token, 'kurz', {}, NOW)).rejects.toThrow(/mindestens 10/);
    const s = await acceptInvite(pool, second.token, PW, {}, NOW);
    expect((await resolveSession(pool, s.token, NOW))?.userId).toBe(A.staff);
    await expect(acceptInvite(pool, second.token, PW, {}, NOW)).rejects.toThrow(AuthError);
    const stored = await pool.query('SELECT token_hash FROM sessions UNION ALL SELECT token_hash FROM account_invites');
    expect(stored.rows.every((r) => r.token_hash !== s.token && r.token_hash !== second.token && /^[0-9a-f]{64}$/.test(r.token_hash))).toBe(true);
    const hash = (await pool.query('SELECT password_hash FROM users WHERE id = $1', [A.staff])).rows[0].password_hash;
    expect(hash).toMatch(/^scrypt\$/);
    expect(hash).not.toContain(PW);
  });

  it('Mitarbeiter dürfen nicht einladen, Verwaltung darf keinen Inhaber einladen', async () => {
    await expect(tx(A.tenantId, (db) => createInvite(db, A.tenantId, A.staff, 'neu@example.de', 'staff', NOW))).rejects.toThrow(/keine Berechtigung/);
    const admin = (await pool.query(`INSERT INTO users (tenant_id, email, role) VALUES ($1, 'admin@x.de', 'admin') RETURNING id`, [A.tenantId])).rows[0].id;
    await expect(tx(A.tenantId, (db) => createInvite(db, A.tenantId, admin, 'chef@example.de', 'owner', NOW))).rejects.toThrow(/keine Berechtigung/);
    await expect(tx(A.tenantId, (db) => createInvite(db, A.tenantId, admin, 'neu@example.de', 'staff', NOW))).resolves.toBeTruthy();
  });

  it('Anmeldung: gleiche Meldung für falsches Passwort und unbekannte Adresse; Sitzung gehört zum eigenen Betrieb', async () => {
    const email = await activate(A.tenantId, A.owner, A.owner);
    const wrong = await login(pool, email, 'falsches-passwort', { ip: '1.1.1.1' }, NOW).catch((e) => e);
    const unknown = await login(pool, 'niemand@example.de', PW, { ip: '1.1.1.1' }, NOW).catch((e) => e);
    expect(wrong).toBeInstanceOf(AuthError);
    expect(wrong.message).toBe(unknown.message);
    const s = await login(pool, email.toUpperCase(), PW, { ip: '1.1.1.1' }, NOW);
    const ctx = await resolveSession(pool, s.token, NOW);
    expect(ctx).toMatchObject({ userId: A.owner, tenantId: A.tenantId, role: 'owner', tenantName: 'Huber SHK' });
    expect(await resolveSession(pool, 'x'.repeat(43), NOW)).toBeNull();
    // Betrieb B sieht die Sitzungen von A nicht (RLS).
    expect((await tx(B.tenantId, (db) => db.query('SELECT * FROM sessions'))).rows).toHaveLength(0);
    await logout(pool, ctx!);
    expect(await resolveSession(pool, s.token, NOW)).toBeNull();
  });

  it('Begrenzung: nach 8 Versuchen je Konto ist auch das richtige Passwort gesperrt', async () => {
    const email = await activate(A.tenantId, A.owner, A.owner);
    for (let i = 0; i < 8; i++) await login(pool, email, 'falsch-falsch', { ip: `10.0.0.${i}` }, NOW).catch(() => undefined);
    await expect(login(pool, email, PW, { ip: '10.0.1.1' }, NOW)).rejects.toMatchObject({ code: 'rate_limited' });
    // Nächstes Zeitfenster: wieder möglich.
    await expect(login(pool, email, PW, { ip: '10.0.1.1' }, new Date(NOW.getTime() + 16 * 60_000))).resolves.toBeTruthy();
    const keys = (await pool.query('SELECT key FROM rate_limits')).rows.map((r) => r.key);
    expect(keys.some((k) => k.includes('@'))).toBe(false); // keine E-Mail-Adressen im Klartext
  });

  it('Abgelaufene Sitzung gilt nicht; gesperrtes Konto: Sitzungen weg, keine Anmeldung mehr', async () => {
    const email = await activate(A.tenantId, A.owner, A.staff);
    const s = await login(pool, email, PW, {}, NOW);
    await pool.query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
    expect(await resolveSession(pool, s.token, NOW)).toBeNull();
    const s2 = await login(pool, email, PW, {}, NOW);
    await tx(A.tenantId, (db) => disableUser(db, A.tenantId, A.owner, A.staff, NOW));
    expect(await resolveSession(pool, s2.token, NOW)).toBeNull();
    await expect(login(pool, email, PW, {}, NOW)).rejects.toMatchObject({ code: 'invalid_credentials' });
  });
});

// ---------------------------------------------------------------------------------------------- HTTP

class Browser {
  cookies = new Map<string, string>();
  constructor(readonly base: string) {}
  async req(path: string, init: { method?: string; form?: Record<string, string>; origin?: string } = {}) {
    const headers: Record<string, string> = { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (init.form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (init.origin) headers.origin = init.origin;
    const res = await fetch(this.base + path, { method: init.method ?? (init.form ? 'POST' : 'GET'), headers, body: init.form ? new URLSearchParams(init.form).toString() : undefined, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [k, v] = pair!.split('=');
      if (/Max-Age=0/.test(c)) this.cookies.delete(k!); else this.cookies.set(k!, v!);
    }
    return { status: res.status, location: res.headers.get('location'), headers: res.headers, text: await res.text(), setCookie: res.headers.getSetCookie() };
  }
  async page(path: string) { return this.req(path); }
  /** Folgt einer Weiterleitung (wie ein Browser). */
  async follow(r: { location: string | null }) { return this.req(r.location!); }
  csrf(html: string) { return /name="_csrf" value="([^"]+)"/.exec(html)![1]!; }
}

async function withServer<T>(fn: (base: string) => Promise<T>) {
  const server = createServer({ pool, now: () => NOW, log: () => undefined });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { await new Promise((r) => server.close(r)); }
}

async function signIn(b: Browser, email: string) {
  const r = await b.req('/anmelden', { form: { email, password: PW } });
  expect(r.status).toBe(303);
  expect(r.location).toBe('/heute');
  return r;
}

describe('Mitarbeiter-Oberfläche (HTTP)', () => {
  it('Ohne Anmeldung kein Zugriff; Anmeldung setzt sicheres Cookie; strenge Sicherheits-Header', async () => {
    const email = await activate(A.tenantId, A.owner, A.owner);
    await withServer(async (base) => {
      const b = new Browser(base);
      for (const p of ['/', '/heute', '/chancen', '/konto']) {
        const r = await b.page(p);
        expect(r.status).toBe(303);
        expect(r.location).toBe(p === '/' ? '/anmelden' : '/anmelden');
      }
      expect((await b.req('/anfragen/00000000-0000-0000-0000-000000000000/status', { form: { status: 'spam' } })).status).toBe(401);
      const loginPage = await b.page('/anmelden');
      expect(loginPage.status).toBe(200);
      expect(loginPage.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
      expect(loginPage.headers.get('x-frame-options')).toBe('DENY');

      const bad = await b.req('/anmelden', { form: { email, password: 'falsch-falsch' } });
      expect(bad.status).toBe(401);
      expect(bad.text).toContain('E-Mail-Adresse oder Passwort ist falsch.');

      const ok = await signIn(b, email);
      const sc = ok.setCookie.find((c) => c.startsWith('wf_session='))!;
      expect(sc).toMatch(/HttpOnly/);
      expect(sc).toMatch(/SameSite=Lax/);
      const heute = await b.page('/heute');
      expect(heute.status).toBe(200);
      expect(heute.text).toContain('Heute entscheiden');
      expect(heute.text).toContain('Huber SHK');
      expect(heute.text).not.toMatch(/<script/i);
      const css = await b.page('/static/app.css');
      expect(css.headers.get('content-type')).toMatch(/text\/css/);
    });
  });

  it('CSRF: ohne Token oder von fremder Seite wird nichts geändert; Abmelden beendet die Sitzung', async () => {
    const email = await activate(A.tenantId, A.owner, A.owner);
    await withServer(async (base) => {
      const b = new Browser(base);
      await signIn(b, email);
      const csrf = b.csrf((await b.page('/heute')).text);
      expect((await b.req('/abmelden', { form: {} })).status).toBe(403);
      expect((await b.req('/abmelden', { form: { _csrf: 'falsch' } })).status).toBe(403);
      expect((await b.req('/abmelden', { form: { _csrf: csrf }, origin: 'https://angreifer.example' })).status).toBe(403);
      expect((await b.page('/heute')).status).toBe(200); // noch angemeldet
      const out = await b.req('/abmelden', { form: { _csrf: csrf }, origin: base });
      expect(out.status).toBe(303);
      expect((await b.page('/heute')).location).toBe('/anmelden');
    });
  });

  it('Einladung über die Oberfläche: Inhaber erzeugt Link, neue Person setzt Passwort und ist angemeldet', async () => {
    const email = await activate(A.tenantId, A.owner, A.owner);
    await withServer(async (base) => {
      const owner = new Browser(base);
      await signIn(owner, email);
      const csrf = owner.csrf((await owner.page('/konto')).text);
      const r = await owner.req('/konto/einladen', { form: { _csrf: csrf, email: 'Monteur@Huber-SHK.de', role: 'staff' } });
      expect(r.status).toBe(200);
      const token = /einladung\?token=([\w-]+)/.exec(r.text)![1]!;

      const neu = new Browser(base);
      const form = await neu.page(`/einladung?token=${token}`);
      expect(form.text).toContain('monteur@huber-shk.de');
      expect((await neu.req('/einladung', { form: { token, password: PW, password2: 'anders-anders' } })).status).toBe(400);
      const done = await neu.req('/einladung', { form: { token, password: PW, password2: PW } });
      expect(done.location).toBe('/heute');
      expect((await neu.follow(done)).text).toContain('Ihr Passwort ist gespeichert');
      expect((await new Browser(base).page(`/einladung?token=${token}`)).status).toBe(410);
    });
  });

  it('Auftragskarte: Inhalte escaped, Mitarbeiter darf nicht entscheiden, Inhaber schon; fremder Betrieb sieht nichts', async () => {
    const ownerEmail = await activate(A.tenantId, A.owner, A.owner);
    const staffEmail = await activate(A.tenantId, A.owner, A.staff);
    const bEmail = await activate(B.tenantId, B.owner, B.owner);
    const r = await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, {
      channel: 'web_form', externalId: 'xss', receivedAt: NOW, text: 'Bad sanieren <script>alert(1)</script> bitte, ca. 8 m², im Frühjahr.',
      form: { name: '<img src=x onerror=alert(1)>', email: 'k@example.de', street: 'Weg 1', postal_code: '80331' },
    }, {}, NOW));
    const caseId = r.caseId!;
    await withServer(async (base) => {
      const staff = new Browser(base);
      await signIn(staff, staffEmail);
      const card = await staff.page(`/anfragen/${caseId}`);
      expect(card.status).toBe(200);
      expect(card.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(card.text).not.toContain('<script>');
      expect(card.text).not.toContain('<img src=x');
      expect(card.text).not.toContain('value="accepted"'); // Entscheidung nicht angeboten
      const csrf = staff.csrf(card.text);
      const denied = await staff.req(`/anfragen/${caseId}/entscheidung`, { form: { _csrf: csrf, outcome: 'accepted' } });
      expect(denied.status).toBe(403);
      expect((await pool.query('SELECT decision FROM intake_cases WHERE id = $1', [caseId])).rows[0].decision).toBeNull();

      const owner = new Browser(base);
      await signIn(owner, ownerEmail);
      const oc = await owner.page(`/anfragen/${caseId}`);
      expect(oc.text).toContain('value="accepted"');
      const done = await owner.req(`/anfragen/${caseId}/entscheidung`, { form: { _csrf: owner.csrf(oc.text), outcome: 'accepted', note: 'passt gut' } });
      expect(done.location).toBe(`/anfragen/${caseId}`);
      expect((await owner.follow(done)).text).toContain('Anfrage angenommen.');
      expect((await pool.query('SELECT decision FROM intake_cases WHERE id = $1', [caseId])).rows[0].decision).toBe('accepted');

      const other = new Browser(base);
      await signIn(other, bEmail);
      expect((await other.page(`/anfragen/${caseId}`)).status).toBe(404);
      expect((await other.page('/anfragen/keine-uuid')).status).toBe(404);
      expect((await other.page('/chancen')).text).not.toContain(r.reference!);
    });
  });

  it('Freigabe in der Oberfläche: Zusage im Text braucht das Häkchen; Chancen-Seite zeigt Entwurf und Notfall', async () => {
    const email = await activate(A.tenantId, A.owner, A.staff);
    await tx(A.tenantId, (db) => setIntakeLevel(db, A.tenantId, A.owner, 'prepare', null));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'w', receivedAt: NOW, text: 'Bitte Wartung unserer Gastherme, Vaillant.', form: { email: 'w@example.de', street: 'Weg 2', postal_code: '80331', city: 'München' } }, {}, NOW));
    await tx(A.tenantId, (db) => receiveInquiry(db, A.tenantId, { channel: 'web_form', externalId: 'n', receivedAt: NOW, text: 'Rohrbruch im Keller, Wasser läuft!', form: { email: 'n@example.de', street: 'Weg 3', postal_code: '80331' } }, {}, NOW));
    const reply = (await pool.query(`SELECT r.* FROM intake_replies r JOIN intake_cases c ON c.id = r.case_id WHERE c.priority = 'normal'`)).rows[0];
    await withServer(async (base) => {
      const b = new Browser(base);
      await signIn(b, email);
      const ch = await b.page('/chancen');
      expect(ch.text).toContain('Antworten zur Freigabe');
      expect(ch.text).toMatch(/Notfall/);
      const csrf = b.csrf(ch.text);
      const body = `${reply.body_text}\nDie Wartung kostet pauschal 149 €.`;
      const refused = await b.req(`/antworten/${reply.id}/freigeben`, { form: { _csrf: csrf, body } });
      expect(refused.status).toBe(303);
      expect((await b.follow(refused)).text).toContain('mögliche Zusage');
      expect((await pool.query('SELECT status FROM intake_replies WHERE id = $1', [reply.id])).rows[0].status).toBe('draft');
      const ok = await b.req(`/antworten/${reply.id}/freigeben`, { form: { _csrf: csrf, body, confirm: '1' } });
      expect(ok.location).toBe(`/anfragen/${reply.case_id}#antworten`);
      const row = (await pool.query('SELECT status, body_text, approved_by FROM intake_replies WHERE id = $1', [reply.id])).rows[0];
      expect(row).toMatchObject({ status: 'approved', approved_by: A.staff });
      expect(row.body_text).toContain('149 €');
    });
  });
});
