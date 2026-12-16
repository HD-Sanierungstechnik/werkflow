/**
 * Mitarbeiter-Oberfläche (server-gerendert, ohne JavaScript im Browser):
 *   GET  /                         → /heute oder /anmelden
 *   GET  /anmelden, POST /anmelden Anmeldung
 *   POST /abmelden
 *   GET  /einladung?token=…, POST /einladung   Passwort setzen über Einladungslink
 *   GET  /heute                    Briefing: was heute entschieden werden muss
 *   GET  /chancen                  Anfragen & Chancen: Notfälle, Entscheidungen, beste Chancen, Freigaben
 *   GET  /anfragen/:id             Auftragskarte mit Bewertung, Quellen, Entwürfen, Verlauf
 *   GET  /konto                    Passwort ändern, Personen einladen (Inhaber/Admin)
 *   POST /anfragen/:id/entscheidung | /anfragen/:id/status | /antworten/:id/freigeben | /antworten/:id/verwerfen
 *   POST /vorschlaege/:id/bestaetigen | /eingang/erneut | /konto/passwort | /konto/einladen
 *
 * Sicherheit: Sitzung nur im httpOnly-Cookie, jede ändernde Anfrage braucht das CSRF-Token der Sitzung und
 * (falls gesendet) einen passenden Origin. Rechte prüfen die Services selbst; die Oberfläche blendet nur aus.
 * Jede Datenbankarbeit läuft über withTenant mit dem Mandanten der Sitzung (RLS).
 */
import type http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../db/pool.js';
import { can, PermissionDenied } from '../domain/access.js';
import { AUTONOMY_LABELS } from '../domain/autonomy.js';
import { findCommitments } from '../domain/intake/questions.js';
import { FLAG_LABELS, NEXT_STEP_LABELS } from '../domain/opportunity/qualify.js';
import type { Role } from '../domain/types.js';
import {
  acceptInvite, AuthError, changePassword, createInvite, describeInvite, login, logout, resolveSession, SESSION_DAYS, type SessionContext,
} from '../services/auth.js';
import { getAutonomy } from '../services/autonomy.js';
import { getBriefing } from '../services/briefing.js';
import { approveIntakeReply, cancelIntakeReply, getCase, retryFailedIntake, setCaseStatus, type FrontDeskDeps } from '../services/frontDesk.js';
import { confirmOpportunityProposal, getOpportunityDashboard, recordOutcome, type OpportunityCard } from '../services/opportunity.js';
import type { Opportunity } from '../services/radar.js';
import { CSS, fmtDateTime, html, layout, priorityBadge, relative, type Html } from './ui.js';

export interface StaffOptions {
  pool: pg.Pool;
  deps?: FrontDeskDeps;
  /** Cookie nur über HTTPS (in Produktion Pflicht). */
  secureCookies?: boolean;
  /** Öffentliche Adresse für Einladungslinks, z. B. https://app.werkflow.de */
  publicBaseUrl?: string;
  now?: () => Date;
  log?: (msg: string) => void;
}

const COOKIE = 'wf_session';
const FLASH = 'wf_flash';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

class PageError extends Error { constructor(readonly status: number, message: string) { super(message); } }

type Flash = { kind: 'ok' | 'error'; text: string };

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readForm(req: http.IncomingMessage, max = 64 * 1024): Promise<URLSearchParams> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return Promise.reject(new PageError(415, 'Ungültige Formulardaten.'));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { reject(new PageError(413, 'Eingabe zu groß.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const clientMeta = (req: http.IncomingMessage) => ({ ip: req.socket.remoteAddress ?? undefined, userAgent: req.headers['user-agent'] ?? undefined });

const ROLE_LABELS: Record<Role, string> = { owner: 'Inhaber', admin: 'Verwaltung', staff: 'Mitarbeiter', viewer: 'Nur lesen' };
const STATUS_LABELS: Record<string, string> = {
  new: 'Neu', waiting_for_customer: 'Wartet auf Kunden', ready: 'Bereit', in_progress: 'In Bearbeitung', converted: 'Übernommen', closed: 'Geschlossen', spam: 'Spam',
};
const REPLY_KIND_LABELS: Record<string, string> = { safety: 'Sicherheitshinweis', clarification: 'Rückfrage', acknowledgement: 'Eingangsbestätigung', decline: 'Absage' };
const REPLY_STATUS_LABELS: Record<string, string> = { draft: 'Entwurf', approved: 'Freigegeben, wartet auf Versand', sending: 'Wird gesendet', sent: 'Gesendet', cancelled: 'Verworfen', failed: 'Fehlgeschlagen' };
const CHANNEL_LABELS: Record<string, string> = { email: 'E-Mail', web_form: 'Website-Formular', whatsapp: 'WhatsApp', phone_note: 'Telefonnotiz', manual: 'Kein schriftlicher Kanal' };
const FIELD_LABELS: Record<string, string> = {
  name: 'Name', email: 'E-Mail', phone: 'Telefon', street: 'Straße', postal_code: 'PLZ', city: 'Ort', service: 'Leistung', problem: 'Anliegen',
  timeframe: 'Zeitraum', heating_system: 'Heizung', size: 'Größe', location_in_building: 'Lage im Gebäude',
};
const SOURCE_LABELS: Record<string, string> = {
  form_field: 'Formularfeld', customer_stated: 'Aus dem Text des Kunden', sender_header: 'Absender', customer_record: 'Kundenkartei', staff_note: 'Von Mitarbeiter eingetragen', memory: 'Gedächtnis',
};

export function createStaffHandler(opts: StaffOptions) {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((m: string) => console.error(m));

  const cookie = (name: string, value: string, maxAge: number) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${opts.secureCookies ? '; Secure' : ''}`;

  function page(res: http.ServerResponse, status: number, body: string, extraCookies: string[] = []) {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', ...(extraCookies.length ? { 'Set-Cookie': extraCookies } : {}) });
    res.end(body);
  }

  function redirect(res: http.ServerResponse, location: string, flash?: Flash, extraCookies: string[] = []) {
    const cookies = [...extraCookies];
    if (flash) cookies.push(cookie(FLASH, Buffer.from(JSON.stringify(flash)).toString('base64url'), 60));
    res.writeHead(303, { ...SECURITY_HEADERS, Location: location, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    res.end();
  }

  function takeFlash(req: http.IncomingMessage, cookies: Record<string, string>): { flash: Flash | null; clear: string[] } {
    const v = cookies[FLASH];
    if (!v) return { flash: null, clear: [] };
    let flash: Flash | null = null;
    try {
      const o = JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
      if ((o.kind === 'ok' || o.kind === 'error') && typeof o.text === 'string') flash = { kind: o.kind, text: o.text.slice(0, 400) };
    } catch { /* ignorieren */ }
    void req;
    return { flash, clear: [cookie(FLASH, '', 0)] };
  }

  /** Ändernde Anfragen: Herkunft prüfen (falls der Browser sie sendet). */
  function checkOrigin(req: http.IncomingMessage) {
    const origin = req.headers.origin;
    if (!origin || origin === 'null') return origin !== 'null';
    let host: string;
    try { host = new URL(origin).host; } catch { return false; }
    const expected = opts.publicBaseUrl ? new URL(opts.publicBaseUrl).host : req.headers.host;
    return host === expected;
  }

  const ROUTES_GET = new Set(['/', '/anmelden', '/einladung', '/heute', '/chancen', '/konto', '/static/app.css']);
  const isStaffPath = (p: string) => ROUTES_GET.has(p) || p === '/abmelden' || /^\/(anfragen|antworten|vorschlaege)\//.test(p) || p.startsWith('/eingang/') || p.startsWith('/konto/');

  // ---------------------------------------------------------------- Seiten

  const loginPage = (email = '', flash: Flash | null = null) => layout({
    title: 'Anmelden', flash,
    body: html`<div class="auth"><div class="brand auth-brand"><span class="mark">W</span><span>WERKFLOW</span></div>
      <div class="card"><h1>Anmelden</h1><p class="sub">Ihr digitaler Mitarbeiter im Büro.</p>
      <form method="post" action="/anmelden">
        <label for="email">E-Mail-Adresse</label><input id="email" name="email" type="email" autocomplete="username" required value="${email}">
        <label for="password">Passwort</label><input id="password" name="password" type="password" autocomplete="current-password" required>
        <div class="actions"><button>Anmelden</button></div>
      </form></div>
      <p class="sub small">Noch kein Zugang? Ihr Betrieb lädt Sie per Link ein.</p></div>`,
  });

  const invitePage = (token: string, info: { email: string; tenantName: string }, flash: Flash | null = null) => layout({
    title: 'Passwort festlegen', flash,
    body: html`<div class="auth"><div class="card"><h1>Willkommen</h1>
      <p class="sub">Sie wurden zu <b>${info.tenantName}</b> eingeladen. Legen Sie Ihr Passwort fest.</p>
      <form method="post" action="/einladung">
        <input type="hidden" name="token" value="${token}">
        <label>E-Mail-Adresse</label><input type="email" value="${info.email}" disabled>
        <label for="pw">Neues Passwort (mindestens 10 Zeichen)</label><input id="pw" name="password" type="password" autocomplete="new-password" minlength="10" required>
        <label for="pw2">Passwort wiederholen</label><input id="pw2" name="password2" type="password" autocomplete="new-password" minlength="10" required>
        <div class="actions"><button>Passwort speichern und anmelden</button></div>
      </form></div></div>`,
  });

  function oppLink(o: Opportunity): Html {
    const title = o.entity.type === 'intake_case' ? html`<a href="/anfragen/${o.entity.id}">${o.title}</a>` : html`${o.title}`;
    return html`<div class="card item"><div><h3>${title}</h3>
      <div class="meta">${o.customer?.name ?? o.customer?.email ?? ''}${o.customer ? ' · ' : ''}${o.source} · ${relative(o.at, now())}</div>
      <div class="why">${o.description}</div>
      <div class="why"><b>Empfehlung:</b> ${o.recommendedAction}</div></div>
      ${o.value ? html`<div class="score" title="${o.value.label}"><b>${(o.value.amountNetCents / 100).toLocaleString('de-DE', { maximumFractionDigits: 0 })} €</b><span>netto laut Angebot</span></div>` : ''}</div>`;
  }

  function caseCard(c: OpportunityCard, hot = false): Html {
    return html`<div class="card item ${hot ? 'hot' : ''}"><div>
      <h3><a href="/anfragen/${c.caseId}">${c.title}</a></h3>
      <div class="meta">${c.reference} · ${c.customer?.name ?? 'Kunde unbekannt'} · ${c.intakeType} · eingegangen ${relative(c.receivedAt, now())}${c.assignedTo ? ` · ${c.assignedTo}` : ''}</div>
      <div>${priorityBadge(c.priority)} ${c.flags.map((f) => html`<span class="tag">${f}</span>`)}</div>
      ${c.nextStep ? html`<div class="why"><b>Nächster Schritt:</b> ${c.nextStep}${c.nextStepReason ? html` <span class="src">– ${c.nextStepReason}</span>` : ''}</div>` : ''}
      ${c.missing.length ? html`<div class="meta">Fehlt noch: ${c.missing.length} Angabe${c.missing.length === 1 ? '' : 'n'}</div>` : ''}
      </div>${scoreBox(c.score, c.maxAssessable)}</div>`;
  }

  function scoreBox(score: number | null, max: number | null): Html {
    if (score === null || !max) return html`<div class="score"><b>–</b><span>nicht bewertbar</span></div>`;
    return html`<div class="score"><b>${score}</b><span>von ${max} Punkten</span><meter min="0" max="${max}" value="${score}"></meter></div>`;
  }

  async function heute(s: SessionContext, flash: Flash | null) {
    const at = now();
    const [b, dash, autonomy] = await withTenant(opts.pool, s.tenantId, async (db) => [
      await getBriefing(db, s.userId, at), await getOpportunityDashboard(db, s.userId, at), await getAutonomy(db),
    ] as const);
    const hour = Number(at.toLocaleString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false }));
    const greet = hour < 11 ? 'Guten Morgen' : hour < 18 ? 'Guten Tag' : 'Guten Abend';
    const first = (s.displayName ?? '').split(' ')[0];
    const openDecisions = b.decideToday.length;
    const st = b.status;
    const intakeLevel = autonomy.intakeLevel ?? 'observe';
    return layout({
      title: 'Heute', active: 'heute', session: s, flash,
      body: html`
        <h1>${greet}${first ? `, ${first}` : ''}.</h1>
        <p class="sub">${at.toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'long', day: 'numeric', month: 'long' })} ·
          ${openDecisions === 0 ? 'Heute ist nichts Dringendes offen.' : `${openDecisions} ${openDecisions === 1 ? 'Sache braucht' : 'Sachen brauchen'} heute Ihre Entscheidung.`}</p>
        ${b.automation.paused ? html`<div class="flash error">Automatik pausiert${b.automation.pauseReason ? `: ${b.automation.pauseReason}` : ''}. Es wird nichts an Kunden gesendet.</div>` : ''}
        <div class="grid cols-4">
          <a class="card stat" href="/chancen#sofort"><div class="n">${dash.urgent.length}</div><div class="l">Notfälle &amp; dringende Anfragen</div></a>
          <a class="card stat" href="/chancen#entscheidungen"><div class="n">${dash.decisionsNeeded.length}</div><div class="l">Anfragen warten auf Ihre Entscheidung</div></a>
          <a class="card stat" href="/chancen#freigaben"><div class="n">${dash.repliesAwaitingApproval.length + st.draftsAwaitingApproval}</div><div class="l">Entwürfe warten auf Freigabe</div></a>
          <div class="card stat"><div class="n">${st.openQuotes}</div><div class="l">Offene Angebote${st.openQuotesKnownValueNetCents !== null ? ` · ${(st.openQuotesKnownValueNetCents / 100).toLocaleString('de-DE', { maximumFractionDigits: 0 })} € netto bekannt` : ''}${st.openQuotesWithUnknownValue ? ` · ${st.openQuotesWithUnknownValue} ohne Betrag` : ''}</div></div>
        </div>
        <h2>Heute entscheiden</h2>
        <div class="grid">${b.decideToday.length ? b.decideToday.map(oppLink) : html`<div class="empty">Nichts offen. WERKFLOW meldet sich, sobald etwas Ihre Entscheidung braucht.</div>`}</div>
        <h2>Diese Woche im Blick</h2>
        <div class="grid">${b.thisWeek.length ? b.thisWeek.slice(0, 12).map(oppLink) : html`<div class="empty">Keine weiteren Punkte.</div>`}</div>
        <div class="two mt">
          <div><h2>Was WERKFLOW seit gestern getan hat</h2>
            <div class="card">${b.sinceYesterday.automatic.length
              ? html`<table>${b.sinceYesterday.automatic.slice(0, 10).map((a) => html`<tr><td class="src nowrap">${fmtDateTime(a.at)}</td><td>${a.text}</td></tr>`)}</table>`
              : html`<div class="empty">Seit gestern keine automatischen Schritte.</div>`}</div></div>
          <div><h2>Automatik</h2>
            <div class="card"><table>
              <tr><th>Nachfassen bei Angeboten</th><td>${b.automation.levelLabel}</td></tr>
              <tr><th>Antworten auf Anfragen</th><td>${AUTONOMY_LABELS[intakeLevel]}</td></tr>
              <tr><th>Kunden warten auf Antwort</th><td>${st.customersWaitingForReply}</td></tr>
              <tr><th>Aufgaben überfällig / heute</th><td>${st.tasksOverdue} / ${st.tasksDueToday}</td></tr>
            </table></div>
            ${b.dataGaps.length ? html`<h2>Damit das Bild vollständig wird</h2><div class="note">${b.dataGaps.map((g) => html`<div>${g}</div>`)}</div>` : ''}
          </div>
        </div>`,
    });
  }

  async function chancen(s: SessionContext, flash: Flash | null) {
    const d = await withTenant(opts.pool, s.tenantId, (db) => getOpportunityDashboard(db, s.userId, now()));
    const csrf = s.csrfToken;
    const section = (id: string, title: string, hint: string, items: Html[], empty: string) => html`
      <h2 id="${id}">${title} <span class="src">${items.length || ''}</span></h2>${hint ? html`<p class="sub hint">${hint}</p>` : ''}
      <div class="grid">${items.length ? items : html`<div class="empty">${empty}</div>`}</div>`;
    return layout({
      title: 'Anfragen & Chancen', active: 'chancen', session: s, flash,
      body: html`
        <h1>Anfragen &amp; Chancen</h1>
        <p class="sub">Sortiert nach Dringlichkeit, dann nach Passung zu Ihrem Betrieb. Die Punkte zeigen, wie gut die Anfrage zu Ihren Vorgaben passt – keine Erfolgswahrscheinlichkeit.</p>
        ${d.profileGaps.length ? html`<div class="note">${d.profileGaps.map((g) => html`<div>${g}</div>`)}</div>` : ''}
        ${section('sofort', 'Sofort', 'Notfälle und dringende Anfragen', d.urgent.map((c) => caseCard(c, true)), 'Keine Notfälle.')}
        ${section('entscheidungen', 'Ihre Entscheidung', 'Annehmen oder absagen, mögliche Dubletten, Anfragen außerhalb Ihres Spektrums', d.decisionsNeeded.map((c) => caseCard(c)), 'Keine offenen Entscheidungen.')}
        ${section('freigaben', 'Antworten zur Freigabe', 'Nichts davon geht ohne Ihre Freigabe an Kunden.', d.repliesAwaitingApproval.map((r) => html`
          <div class="card item"><div><h3><a href="/anfragen/${r.caseId}#antworten">${REPLY_KIND_LABELS[r.kind] ?? r.kind}: ${r.subject}</a></h3>
            <div class="meta">${r.reference}</div>
            ${r.commitments.length ? html`<div class="why"><span class="badge p-urgent">Enthält mögliche Zusage: ${r.commitments.join(', ')}</span></div>` : ''}</div></div>`), 'Keine Entwürfe offen.')}
        ${section('beste', 'Beste Chancen', 'Passen gut zu Ihrem Betrieb und sind vollständig genug für den nächsten Schritt.', d.topOpportunities.map((c) => caseCard(c)), 'Noch keine Anfrage erfüllt alle Kriterien.')}
        ${section('wartet', 'Wartet auf den Kunden', 'Rückfrage gestellt, Antwort steht aus.', d.waitingForCustomer.map((c) => caseCard(c)), 'Keine.')}
        ${d.proposals.length ? section('vorschlaege', 'Vorschläge aus Ihren Ergebnissen', 'Werden erst wirksam, wenn Sie bestätigen.', d.proposals.map((p) => html`
          <div class="card item"><div>${p.summary}</div>
          ${can(s.role, 'settings.update') ? html`<form method="post" action="/vorschlaege/${p.id}/bestaetigen"><input type="hidden" name="_csrf" value="${csrf}"><button class="secondary">Übernehmen</button></form>` : ''}</div>`), '') : ''}
        ${d.failedIntake.length ? html`<h2 id="fehler">Nicht verarbeitete Eingänge</h2>
          <div class="card"><p>${d.failedIntake.length} Eingang/Eingänge sind gesichert, konnten aber nicht verarbeitet werden. Es geht nichts verloren.</p>
          <table>${d.failedIntake.map((f) => html`<tr><td>${CHANNEL_LABELS[f.channel] ?? f.channel}</td><td>${fmtDateTime(f.receivedAt)}</td><td class="src">${f.error ?? ''}</td><td>${f.attempts} Versuch(e)</td></tr>`)}</table>
          ${can(s.role, 'intake.manage') ? html`<form method="post" action="/eingang/erneut" class="actions"><input type="hidden" name="_csrf" value="${csrf}"><button class="secondary">Erneut verarbeiten</button></form>` : ''}</div>` : ''}
        <h2>Ihre bisherigen Ergebnisse</h2><div class="card"><div class="src">${d.outcomes}</div></div>`,
    });
  }

  async function anfrage(s: SessionContext, caseId: string, flash: Flash | null) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Zeile aus intake_cases (SELECT *)
    const c = (await withTenant(opts.pool, s.tenantId, (db) => getCase(db, s.userId, caseId).catch((e: Error) => {
      if (e.message === 'Vorgang nicht gefunden.') throw new PageError(404, e.message);
      throw e;
    }))) as Awaited<ReturnType<typeof getCase>> & Record<string, any>;
    const csrf = s.csrfToken;
    const q = c.qualification as null | { score: number; maxAssessable: number; notAssessable: string[]; factors: Array<{ label: string; points: number; max: number; assessable: boolean; explanation: string; basis: string }>; nextStepReason: string; facts: string[]; assessments: string[]; priorityExplanation: string; history: string | null; flags: string[] };
    const fields = Object.entries((c.fields ?? {}) as Record<string, { value: string; source: { kind: string }; confidence: number }>);
    const open = ['new', 'ready', 'waiting_for_customer', 'in_progress'].includes(c.status);
    const mayDecide = can(s.role, 'opportunity.decide');
    const mayManage = can(s.role, 'intake.manage');
    const mayApprove = can(s.role, 'followup.approve');
    const csrfField = html`<input type="hidden" name="_csrf" value="${csrf}">`;

    return layout({
      title: `${c.reference} ${c.title}`, active: 'chancen', session: s, flash,
      body: html`
        <p class="src"><a href="/chancen">← Anfragen &amp; Chancen</a></p>
        <h1>${c.title}</h1>
        <p class="sub">${c.reference} · ${c.labels.category ?? ''} · ${CHANNEL_LABELS[c.channel] ?? c.channel} · eingegangen ${fmtDateTime(c.first_received_at)} · Status: <b>${STATUS_LABELS[c.status] ?? c.status}</b>
          ${c.decision ? html` · Entscheidung: <b>${c.decision === 'accepted' ? 'angenommen' : 'abgelehnt'}</b>` : ''}</p>
        <div>${priorityBadge(c.labels.priority ?? 'Normal')} <span class="tag">${c.labels.intakeType ?? ''}</span>${(q?.flags ?? []).map((f) => html`<span class="tag">${FLAG_LABELS[f as keyof typeof FLAG_LABELS] ?? f}</span>`)}</div>
        <div class="two mt">
          <div>
            <h2>Anliegen</h2>
            <div class="grid">${c.messages.map((m: { channel: string; direction: string; from_address: string | null; subject: string | null; body_text: string | null; sent_at: Date }) => html`
              <div class="card"><div class="meta">${m.direction === 'inbound' ? 'Vom Kunden' : 'An den Kunden'} · ${CHANNEL_LABELS[m.channel] ?? m.channel} · ${fmtDateTime(m.sent_at)}</div>
              ${m.subject ? html`<h3>${m.subject}</h3>` : ''}<pre class="msg">${m.body_text ?? ''}</pre></div>`)}
              ${c.messages.length ? '' : html`<div class="empty">Keine Nachricht verknüpft.</div>`}</div>
            <h2>Angaben</h2>
            <div class="card"><table><tr><th>Angabe</th><th>Wert</th><th>Quelle</th></tr>
              ${fields.map(([k, v]) => html`<tr><td>${FIELD_LABELS[k] ?? k}</td><td>${v.value}</td><td class="src">${SOURCE_LABELS[v.source?.kind] ?? v.source?.kind ?? ''}${v.confidence < 1 ? ` · ${Math.round(v.confidence * 100)} % sicher` : ''}</td></tr>`)}
            </table>
            ${c.missingLabels.length ? html`<p><b>Fehlt noch:</b> ${c.missingLabels.join(', ')}</p>` : ''}
            ${c.files.length ? html`<p><b>Dateien:</b> ${c.files.map((f: { filename: string }) => f.filename).join(', ')}</p>` : ''}</div>
            <h2 id="antworten">Antworten an den Kunden</h2>
            <div class="grid">${c.replies.length ? c.replies.map((r: { id: string; kind: string; channel: string; status: string; subject: string | null; body_text: string; auto_approved: boolean; sent_at: Date | null; cancel_reason: string | null; last_error: string | null }) => {
              const commitments = findCommitments(r.body_text);
              return html`<div class="card"><div class="meta">${REPLY_KIND_LABELS[r.kind] ?? r.kind} · ${CHANNEL_LABELS[r.channel] ?? r.channel} · <b>${REPLY_STATUS_LABELS[r.status] ?? r.status}</b>${r.sent_at ? ` · ${fmtDateTime(r.sent_at)}` : ''}${r.cancel_reason ? ` · ${r.cancel_reason}` : ''}${r.last_error ? ` · Fehler: ${r.last_error}` : ''}</div>
                ${r.status === 'draft' && mayApprove ? html`
                  <form method="post" action="/antworten/${r.id}/freigeben">${csrfField}
                    ${r.subject ? html`<h3>${r.subject}</h3>` : ''}
                    <textarea name="body" aria-label="Text der Antwort">${r.body_text}</textarea>
                    ${commitments.length ? html`<label class="note"><input type="checkbox" name="confirm" value="1"> Der Text enthält eine mögliche Zusage (${commitments.join(', ')}). Ich sage das bewusst zu.</label>` : ''}
                    <div class="actions"><button>Freigeben</button></div>
                  </form>
                  <form method="post" action="/antworten/${r.id}/verwerfen" class="actions">${csrfField}<button class="danger">Verwerfen</button></form>`
                : html`${r.subject ? html`<h3>${r.subject}</h3>` : ''}<pre class="msg">${r.body_text}</pre>`}</div>`;
            }) : html`<div class="empty">Keine Antworten vorbereitet.</div>`}</div>
          </div>
          <div>
            <h2>Bewertung</h2>
            <div class="card">
              ${q ? html`<div class="item"><div><b>Passung zu Ihrem Betrieb</b><div class="meta">${q.priorityExplanation}</div></div>${scoreBox(q.score, q.maxAssessable)}</div>
                <table class="mt">${q.factors.map((f) => html`<tr><td>${f.label}<div class="src">${f.explanation}${f.basis === 'rule' ? ' (Regel)' : ''}</div></td><td class="num nowrap">${f.assessable ? `${f.points} / ${f.max}` : 'nicht bewertbar'}</td></tr>`)}</table>
                ${q.notAssessable.length ? html`<p class="src">Nicht bewertet: ${q.notAssessable.join(', ')}</p>` : ''}
                ${q.history ? html`<p class="src">${q.history}</p>` : ''}`
              : html`<div class="empty">Noch nicht bewertet.</div>`}
            </div>
            ${c.next_step ? html`<h2>Nächster Schritt</h2><div class="card"><b>${NEXT_STEP_LABELS[c.next_step as keyof typeof NEXT_STEP_LABELS] ?? c.next_step}</b>${q?.nextStepReason ? html`<div class="meta">${q.nextStepReason}</div>` : ''}</div>` : ''}
            ${q && (q.facts.length || q.assessments.length) ? html`<h2>Grundlage</h2><div class="card">
              ${q.facts.length ? html`<b>Belegt</b><ul>${q.facts.map((f) => html`<li>${f}</li>`)}</ul>` : ''}
              ${q.assessments.length ? html`<b>Einschätzung nach Regel</b><ul>${q.assessments.map((f) => html`<li>${f}</li>`)}</ul>` : ''}</div>` : ''}
            ${open && mayDecide ? html`<h2>Entscheidung</h2><div class="card">
              <form method="post" action="/anfragen/${c.id}/entscheidung">${csrfField}
                <label for="note">Notiz (optional)</label><input id="note" type="text" name="note" maxlength="300">
                <div class="actions"><button name="outcome" value="accepted">Annehmen</button><button name="outcome" value="rejected" class="secondary">Ablehnen</button></div>
              </form><p class="src">Ablehnen schließt den Vorgang. Eine Absage an den Kunden wird nur als Entwurf vorbereitet, wenn Sie das im Profil erlaubt haben.</p></div>` : ''}
            ${open && mayManage ? html`<h2>Vorgang</h2><div class="card"><form method="post" action="/anfragen/${c.id}/status" class="actions">${csrfField}
              ${c.status !== 'in_progress' ? html`<button name="status" value="in_progress" class="secondary">In Bearbeitung</button>` : ''}
              <button name="status" value="closed" class="secondary">Schließen</button><button name="status" value="spam" class="danger">Spam</button></form></div>` : ''}
            <h2>Verlauf</h2><div class="card"><table>${c.history.map((h: { at: Date; explanation: string | null; action: string; actor_type: string }) => html`<tr><td class="src nowrap">${fmtDateTime(h.at)}</td><td>${h.explanation ?? h.action}${h.actor_type !== 'user' ? html` <span class="tag">automatisch</span>` : ''}</td></tr>`)}</table></div>
          </div>
        </div>`,
    });
  }

  function konto(s: SessionContext, flash: Flash | null, invite?: { link: string; email: string; expiresAt: Date }) {
    const csrfField = html`<input type="hidden" name="_csrf" value="${s.csrfToken}">`;
    const roles: Role[] = s.role === 'owner' ? ['staff', 'admin', 'viewer', 'owner'] : ['staff', 'admin', 'viewer'];
    return layout({
      title: 'Konto', active: 'konto', session: s, flash,
      body: html`<h1>Konto</h1><p class="sub">${s.email} · ${ROLE_LABELS[s.role]} · ${s.tenantName}</p>
        <div class="two">
          <div class="card"><h3>Passwort ändern</h3>
            <form method="post" action="/konto/passwort">${csrfField}
              <label for="cur">Aktuelles Passwort</label><input id="cur" name="current" type="password" autocomplete="current-password" required>
              <label for="new">Neues Passwort (mindestens 10 Zeichen)</label><input id="new" name="next" type="password" autocomplete="new-password" minlength="10" required>
              <div class="actions"><button>Ändern</button></div><p class="src">Andere angemeldete Geräte werden dabei abgemeldet.</p>
            </form></div>
          ${can(s.role, 'settings.update') ? html`<div class="card"><h3>Person einladen</h3>
            ${invite ? html`<div class="note"><b>Einladungslink für ${invite.email}</b> (gültig bis ${fmtDateTime(invite.expiresAt)}, nur einmal verwendbar).
              Bitte selbst weitergeben; WERKFLOW verschickt ihn nicht.<pre class="msg">${invite.link}</pre></div>` : ''}
            <form method="post" action="/konto/einladen">${csrfField}
              <label for="ie">E-Mail-Adresse</label><input id="ie" name="email" type="email" required>
              <label for="ir">Rolle</label><select id="ir" name="role">${roles.map((r) => html`<option value="${r}">${ROLE_LABELS[r]}</option>`)}</select>
              <div class="actions"><button class="secondary">Einladungslink erzeugen</button></div>
            </form></div>` : ''}
        </div>`,
    });
  }

  // ---------------------------------------------------------------- Aktionen

  async function action(s: SessionContext, path: string, form: URLSearchParams): Promise<{ to: string; flash: Flash; render?: string }> {
    const at = now();
    let m: RegExpExecArray | null;
    if ((m = /^\/anfragen\/([^/]+)\/entscheidung$/.exec(path))) {
      const id = uuid(m[1]!);
      const outcome = form.get('outcome');
      if (outcome !== 'accepted' && outcome !== 'rejected') throw new PageError(400, 'Ungültige Entscheidung.');
      const note = form.get('note')?.trim().slice(0, 300) || null;
      await withTenant(opts.pool, s.tenantId, (db) => recordOutcome(db, s.tenantId, s.userId, id, outcome, { note }, at));
      return { to: `/anfragen/${id}`, flash: { kind: 'ok', text: outcome === 'accepted' ? 'Anfrage angenommen.' : 'Anfrage abgelehnt und geschlossen.' } };
    }
    if ((m = /^\/anfragen\/([^/]+)\/status$/.exec(path))) {
      const id = uuid(m[1]!);
      const status = form.get('status');
      if (status !== 'in_progress' && status !== 'closed' && status !== 'spam') throw new PageError(400, 'Ungültiger Status.');
      await withTenant(opts.pool, s.tenantId, (db) => setCaseStatus(db, s.tenantId, s.userId, id, status, form.get('reason')?.slice(0, 300) || null, at));
      return { to: status === 'in_progress' ? `/anfragen/${id}` : '/chancen', flash: { kind: 'ok', text: `Vorgang ${STATUS_LABELS[status]!.toLowerCase()}.` } };
    }
    if ((m = /^\/antworten\/([^/]+)\/freigeben$/.exec(path))) {
      const id = uuid(m[1]!);
      const caseId = await withTenant(opts.pool, s.tenantId, async (db) => {
        await approveIntakeReply(db, s.tenantId, s.userId, id, { bodyText: form.get('body')?.slice(0, 10_000) ?? undefined, confirmCommitments: form.get('confirm') === '1' }, at);
        return (await db.query('SELECT case_id FROM intake_replies WHERE id = $1', [id])).rows[0]?.case_id as string;
      });
      return { to: `/anfragen/${caseId}#antworten`, flash: { kind: 'ok', text: 'Freigegeben. Die Antwort wird beim nächsten Versandlauf gesendet und vorher noch einmal geprüft.' } };
    }
    if ((m = /^\/antworten\/([^/]+)\/verwerfen$/.exec(path))) {
      const id = uuid(m[1]!);
      const caseId = await withTenant(opts.pool, s.tenantId, async (db) => {
        await cancelIntakeReply(db, s.tenantId, s.userId, id, 'Von Hand verworfen');
        return (await db.query('SELECT case_id FROM intake_replies WHERE id = $1', [id])).rows[0]?.case_id as string | undefined;
      });
      return { to: caseId ? `/anfragen/${caseId}#antworten` : '/chancen', flash: { kind: 'ok', text: 'Entwurf verworfen.' } };
    }
    if ((m = /^\/vorschlaege\/([^/]+)\/bestaetigen$/.exec(path))) {
      const id = uuid(m[1]!);
      await withTenant(opts.pool, s.tenantId, (db) => confirmOpportunityProposal(db, s.tenantId, s.userId, id, at));
      return { to: '/chancen', flash: { kind: 'ok', text: 'Vorschlag übernommen. Die Bewertung nutzt ab jetzt die neue Vorgabe.' } };
    }
    if (path === '/eingang/erneut') {
      const results = await withTenant(opts.pool, s.tenantId, (db) => retryFailedIntake(db, s.tenantId, s.userId, opts.deps ?? {}, at));
      const failed = results.filter((r) => r.status === 'failed').length;
      return { to: '/chancen', flash: failed ? { kind: 'error', text: `${results.length - failed} verarbeitet, ${failed} weiterhin fehlerhaft.` } : { kind: 'ok', text: `${results.length} Eingang/Eingänge verarbeitet.` } };
    }
    if (path === '/konto/passwort') {
      await changePassword(opts.pool, s, form.get('current') ?? '', form.get('next') ?? '');
      return { to: '/konto', flash: { kind: 'ok', text: 'Passwort geändert. Andere Geräte wurden abgemeldet.' } };
    }
    if (path === '/konto/einladen') {
      const role = form.get('role') as Role;
      if (!['owner', 'admin', 'staff', 'viewer'].includes(role)) throw new PageError(400, 'Ungültige Rolle.');
      if (role === 'owner' && s.role !== 'owner') throw new PermissionDenied(s.role, 'settings.update');
      const email = form.get('email') ?? '';
      const inv = await withTenant(opts.pool, s.tenantId, (db) => createInvite(db, s.tenantId, s.userId, email, role, at));
      const base = opts.publicBaseUrl ?? `http://localhost`;
      const link = `${base.replace(/\/$/, '')}/einladung?token=${inv.token}`;
      return { to: '/konto', flash: { kind: 'ok', text: 'Einladungslink erzeugt.' }, render: konto(s, { kind: 'ok', text: 'Einladungslink erzeugt.' }, { link, email: email.trim().toLowerCase(), expiresAt: inv.expiresAt }) };
    }
    throw new PageError(404, 'Seite nicht gefunden.');
  }

  function uuid(v: string) {
    if (!UUID.test(v)) throw new PageError(404, 'Seite nicht gefunden.');
    return v;
  }

  function errorPage(res: http.ServerResponse, status: number, text: string, s: SessionContext | null) {
    page(res, status, layout({ title: 'Hinweis', session: s, body: html`<div class="card"><h1>${status === 403 ? 'Keine Berechtigung' : status === 404 ? 'Nicht gefunden' : 'Hinweis'}</h1><p>${text}</p><p><a href="/heute">Zur Übersicht</a></p></div>` }));
  }

  /** Gibt true zurück, wenn die Anfrage zur Oberfläche gehört und beantwortet wurde. */
  return async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (!isStaffPath(path)) return false;
    if (path === '/static/app.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600' });
      res.end(CSS);
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    let session: SessionContext | null = null;
    try {
      session = await resolveSession(opts.pool, cookies[COOKIE], now());
      const { flash, clear } = takeFlash(req, cookies);
      const sessionCookie = (token: string) => cookie(COOKIE, token, SESSION_DAYS * 86_400);

      if (req.method === 'POST' && !checkOrigin(req)) throw new PageError(403, 'Anfrage von fremder Seite abgewiesen.');

      // ---- ohne Anmeldung
      if (path === '/anmelden') {
        if (req.method === 'GET') { if (session) redirect(res, '/heute'); else page(res, 200, loginPage('', flash), clear); return true; }
        if (req.method !== 'POST') throw new PageError(405, 'Nicht erlaubt.');
        const form = await readForm(req);
        const email = form.get('email') ?? '';
        try {
          const s = await login(opts.pool, email, form.get('password') ?? '', clientMeta(req), now());
          redirect(res, '/heute', undefined, [sessionCookie(s.token)]);
        } catch (err) {
          if (!(err instanceof AuthError)) throw err;
          page(res, err.code === 'rate_limited' ? 429 : 401, loginPage(email, { kind: 'error', text: err.message }));
        }
        return true;
      }
      if (path === '/einladung') {
        const token = req.method === 'POST' ? null : url.searchParams.get('token') ?? '';
        if (req.method === 'GET') {
          const info = await describeInvite(opts.pool, token!);
          if (!info) { page(res, 410, layout({ title: 'Einladung', body: html`<div class="auth"><div class="card"><h1>Link ungültig</h1><p>Der Einladungslink ist abgelaufen oder wurde schon benutzt. Bitte lassen Sie sich einen neuen Link geben.</p></div></div>` })); return true; }
          page(res, 200, invitePage(token!, info, flash), clear);
          return true;
        }
        if (req.method !== 'POST') throw new PageError(405, 'Nicht erlaubt.');
        const form = await readForm(req);
        const t = form.get('token') ?? '';
        const pw = form.get('password') ?? '';
        const info = await describeInvite(opts.pool, t);
        if (!info) throw new PageError(410, 'Der Einladungslink ist abgelaufen oder wurde schon benutzt.');
        if (pw !== form.get('password2')) { page(res, 400, invitePage(t, info, { kind: 'error', text: 'Die Passwörter stimmen nicht überein.' })); return true; }
        try {
          const s = await acceptInvite(opts.pool, t, pw, clientMeta(req), now());
          redirect(res, '/heute', { kind: 'ok', text: 'Willkommen bei WERKFLOW. Ihr Passwort ist gespeichert.' }, [sessionCookie(s.token)]);
        } catch (err) {
          if (!(err instanceof AuthError)) throw err;
          page(res, 400, invitePage(t, info, { kind: 'error', text: err.message }));
        }
        return true;
      }

      // ---- ab hier nur angemeldet
      if (!session) {
        if (req.method === 'GET') redirect(res, '/anmelden');
        else errorPage(res, 401, 'Bitte melden Sie sich an.', null);
        return true;
      }
      const s = session;

      if (req.method === 'POST') {
        const form = await readForm(req);
        if (!sameToken(form.get('_csrf') ?? '', s.csrfToken)) throw new PageError(403, 'Sicherheitsprüfung fehlgeschlagen. Bitte die Seite neu laden und erneut versuchen.');
        if (path === '/abmelden') {
          await logout(opts.pool, s);
          redirect(res, '/anmelden', { kind: 'ok', text: 'Sie sind abgemeldet.' }, [cookie(COOKIE, '', 0)]);
          return true;
        }
        try {
          const r = await action(s, path, form);
          if (r.render) page(res, 200, r.render);
          else redirect(res, r.to, r.flash);
        } catch (err) {
          if (err instanceof PageError || err instanceof PermissionDenied) throw err;
          // Fachliche Ablehnung (z. B. Zusage nicht bestätigt): zurück mit Begründung, nichts geändert.
          const back = (req.headers.referer && safeBack(req.headers.referer, req)) || '/chancen';
          if (!(err instanceof AuthError)) log(`Aktion ${path} abgelehnt: ${(err as Error).message}`);
          redirect(res, back, { kind: 'error', text: (err as Error).message });
        }
        return true;
      }
      if (req.method !== 'GET') throw new PageError(405, 'Nicht erlaubt.');
      if (path === '/') { redirect(res, '/heute'); return true; }
      if (path === '/heute') { page(res, 200, await heute(s, flash), clear); return true; }
      if (path === '/chancen') { page(res, 200, await chancen(s, flash), clear); return true; }
      if (path === '/konto') { page(res, 200, konto(s, flash), clear); return true; }
      const m = /^\/anfragen\/([^/]+)$/.exec(path);
      if (m) { page(res, 200, await anfrage(s, uuid(m[1]!), flash), clear); return true; }
      throw new PageError(404, 'Seite nicht gefunden.');
    } catch (err) {
      if (err instanceof PageError) errorPage(res, err.status, err.message, session);
      else if (err instanceof PermissionDenied) errorPage(res, 403, 'Diese Aktion ist Ihrer Rolle nicht freigegeben.', session);
      else {
        log(`Fehler bei ${req.method} ${path}: ${(err as Error).message}`);
        errorPage(res, 500, 'Da ist etwas schiefgelaufen. Bitte erneut versuchen.', session);
      }
      return true;
    }
  };
}

/** Rücksprung nur auf eigene Pfade (kein offener Redirect). */
function safeBack(referer: string, req: http.IncomingMessage): string | null {
  try {
    const u = new URL(referer);
    if (u.host !== req.headers.host) return null;
    return /^\/[\w\-/]*$/.test(u.pathname) ? u.pathname + u.hash : null;
  } catch { return null; }
}

