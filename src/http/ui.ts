/**
 * Server-gerenderte Oberfläche ohne Framework und ohne JavaScript im Browser.
 * Jede Ausgabe läuft durch `esc`. Strenge Content-Security-Policy: nur eigene Styles, keine Skripte.
 */

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Markiert bereits sicheres HTML. */
export class Html { constructor(readonly value: string) {} toString() { return this.value; } }
export const raw = (s: string) => new Html(s);

/** Tagged Template: Werte werden escaped, außer sie sind Html (oder Arrays davon). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => {
    const part = Array.isArray(v) ? v.map((x) => (x instanceof Html ? x.value : esc(x))).join('') : v instanceof Html ? v.value : v === null || v === undefined || v === false ? '' : esc(v);
    out += part + strings[i + 1]!;
  });
  return new Html(out);
}

const TZ = 'Europe/Berlin';
export const fmtDateTime = (d: Date | string | null | undefined) => d ? new Date(d).toLocaleString('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
export const fmtDate = (d: Date | string | null | undefined) => d ? new Date(d).toLocaleDateString('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }) : '–';
export const fmtEuro = (cents: number | null) => cents === null ? '–' : (cents / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });

export function relative(d: Date | string, now: Date): string {
  const mins = Math.round((now.getTime() - new Date(d).getTime()) / 60000);
  if (mins < 1) return 'gerade eben';
  if (mins < 60) return `vor ${mins} Min.`;
  const h = Math.round(mins / 60);
  if (h < 24) return `vor ${h} Std.`;
  const days = Math.round(h / 24);
  return days === 1 ? 'gestern' : `vor ${days} Tagen`;
}

const PRIORITY_CLASS: Record<string, string> = { Notfall: 'p-emergency', Dringend: 'p-urgent', Normal: 'p-normal', Unverbindlich: 'p-low' };
export const priorityBadge = (label: string) => html`<span class="badge ${PRIORITY_CLASS[label] ?? 'p-normal'}">${label}</span>`;

export interface LayoutInput {
  title: string;
  active?: 'heute' | 'chancen' | 'konto';
  session?: { tenantName: string; displayName: string | null; email: string; csrfToken: string } | null;
  flash?: { kind: 'ok' | 'error'; text: string } | null;
  body: Html;
}

export function layout(p: LayoutInput): string {
  const nav = p.session ? html`
    <header class="top">
      <div class="brand"><span class="mark">W</span><span>WERKFLOW</span><span class="tenant">${p.session.tenantName}</span></div>
      <nav>
        <a href="/heute" class="${p.active === 'heute' ? 'on' : ''}">Heute</a>
        <a href="/chancen" class="${p.active === 'chancen' ? 'on' : ''}">Anfragen &amp; Chancen</a>
      </nav>
      <form method="post" action="/abmelden" class="logout">
        <input type="hidden" name="_csrf" value="${p.session.csrfToken}">
        <span class="who">${p.session.displayName ?? p.session.email}</span>
        <button class="link">Abmelden</button>
      </form>
    </header>` : raw('');
  const flash = p.flash ? html`<div class="flash ${p.flash.kind}" role="status">${p.flash.text}</div>` : raw('');
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} · WERKFLOW</title><link rel="stylesheet" href="/static/app.css"></head>
<body>${nav}<main>${flash}${p.body}</main></body></html>`;
}

export const CSS = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1c1c1a;--muted:#6b6a65;--line:#e6e3dc;--accent:#0f5c4d;--accent-ink:#fff;
--em:#b42318;--em-bg:#fdecea;--ur:#b54708;--ur-bg:#fff4e5;--ok:#067647;--ok-bg:#e8f6ee;--low:#475467;--low-bg:#eef1f4;--radius:14px}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
main{max-width:1080px;margin:0 auto;padding:24px 20px 64px}
.top{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:24px;padding:12px 24px;background:#fff;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.06em}
.mark{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:8px;background:var(--accent);color:#fff;font-size:14px}
.tenant{font-weight:500;letter-spacing:0;color:var(--muted);padding-left:10px;border-left:1px solid var(--line)}
nav{display:flex;gap:4px;flex:1}nav a{padding:8px 12px;border-radius:10px;color:var(--ink);font-weight:500}
nav a.on{background:var(--bg)}nav a:hover{text-decoration:none;background:var(--bg)}
.logout{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:14px}
h1{font-size:26px;margin:8px 0 4px;letter-spacing:-.01em}h2{font-size:17px;margin:32px 0 12px}h3{font-size:15px;margin:0 0 6px}
.sub{color:var(--muted);margin:0 0 20px}
.grid{display:grid;gap:12px}.cols-4{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:16px 18px}
.card.hot{border-color:#f3b8b2;box-shadow:0 0 0 3px var(--em-bg)}
.stat .n{font-size:28px;font-weight:700;letter-spacing:-.02em}.stat .l{color:var(--muted);font-size:13px}
.item{display:flex;gap:14px;align-items:flex-start;justify-content:space-between}
.item .meta{color:var(--muted);font-size:13px;margin-top:2px}
.item .why{margin-top:6px;font-size:14px}
.badge{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}
.p-emergency{background:var(--em-bg);color:var(--em)}.p-urgent{background:var(--ur-bg);color:var(--ur)}
.p-normal{background:var(--low-bg);color:var(--low)}.p-low{background:#f4f3ef;color:var(--muted)}
.tag{display:inline-block;font-size:12px;padding:2px 8px;border-radius:6px;background:var(--bg);color:var(--muted);margin:4px 4px 0 0}
.score{min-width:64px;text-align:right}.score b{font-size:22px}.score span{color:var(--muted);font-size:12px;display:block}
.empty{color:var(--muted);padding:14px 0}
.flash{padding:12px 16px;border-radius:12px;margin-bottom:16px}.flash.ok{background:var(--ok-bg);color:var(--ok)}.flash.error{background:var(--em-bg);color:var(--em)}
.note{background:#fffbea;border:1px solid #f2e3a6;border-radius:12px;padding:12px 14px;font-size:14px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:13px}
.src{color:var(--muted);font-size:12px}
meter{display:block;width:100%;height:6px;margin-top:6px;border:0;border-radius:4px;background:var(--bg)}
meter::-webkit-meter-bar{background:var(--bg);border:0;border-radius:4px;height:6px}
meter::-webkit-meter-optimum-value,meter::-webkit-meter-suboptimum-value,meter::-webkit-meter-even-less-good-value{background:var(--accent);border-radius:4px}
meter::-moz-meter-bar{background:var(--accent);border-radius:4px}
.auth-brand{margin-bottom:18px}.small{font-size:13px;margin-top:14px}.hint{margin-top:-8px}.mt{margin-top:16px}.nowrap{white-space:nowrap}.num{text-align:right}
a.card{color:inherit;display:block}a.card:hover{text-decoration:none;border-color:#cfcabe}
button,.btn{font:inherit;font-weight:600;border:1px solid var(--accent);background:var(--accent);color:var(--accent-ink);padding:9px 14px;border-radius:10px;cursor:pointer}
button.secondary{background:#fff;color:var(--accent)}button.danger{background:#fff;color:var(--em);border-color:#f3b8b2}
button.link{background:none;border:0;color:var(--accent);padding:0;font-weight:500}
.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
form.inline{display:inline}
label{display:block;font-weight:500;margin:12px 0 6px}
input[type=email],input[type=password],input[type=text],textarea,select{width:100%;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#fff}
textarea{min-height:220px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
.auth{max-width:400px;margin:10vh auto}.auth .card{padding:28px}
pre.msg{white-space:pre-wrap;font:14px/1.5 inherit;margin:6px 0 0;background:var(--bg);padding:10px 12px;border-radius:10px}
.two{display:grid;grid-template-columns:1.4fr 1fr;gap:16px}@media(max-width:860px){.two{grid-template-columns:1fr}.cols-4{grid-template-columns:1fr 1fr}.top{flex-wrap:wrap}.tenant{display:none}}
`;
