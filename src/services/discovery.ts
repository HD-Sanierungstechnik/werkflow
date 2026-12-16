/**
 * Onboarding und „Was WERKFLOW gefunden hat“: Exception Center, Entdeckungsbericht, Betriebsprofil.
 *
 * Jede Angabe trägt ihre Erkenntnisart:
 *  - imported:   so aus der Quelle übernommen (Mail, Datei)
 *  - derived:    aus importierten Daten gezählt oder berechnet
 *  - hypothesis: vermutet; wird erst nach Bestätigung zum Wissen
 *  - confirmed:  vom Inhaber bestätigt
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { remember } from './memory.js';
import { loadUserRole } from './records.js';

export const EXCEPTION_KINDS: Record<string, { title: string; action: string }> = {
  CONNECTION_AUTH_FAILED: { title: 'Anmeldung am Postfach fehlgeschlagen', action: 'Passwort neu eingeben' },
  CONNECTION_UNREACHABLE: { title: 'Postfach nicht erreichbar', action: 'Servereinstellungen prüfen' },
  CONNECTION_PERMISSION: { title: 'Ordner nicht lesbar', action: 'Ordner im Postfach prüfen' },
  CONNECTION_PROTOCOL: { title: 'Unerwartete Antwort des Mailservers', action: 'Einstellungen prüfen' },
  MATCH_REVIEW: { title: 'Möglicherweise doppelter Kunde', action: 'Zusammenführen oder getrennt lassen' },
  DOCUMENT_INCOMPLETE: { title: 'Angebot unvollständig gelesen', action: 'Fehlende Angaben ergänzen' },
  IMPORT_INCOMPLETE: { title: 'Importierte Angebote unvollständig', action: 'Angaben ergänzen oder Export prüfen' },
  IMPORT_ROWS_REJECTED: { title: 'Zeilen beim Import übersprungen', action: 'Datei prüfen und erneut importieren' },
  SYNC_CONFLICT: { title: 'Widersprüchliche Änderung', action: 'Gültigen Wert wählen' },
  INTAKE_PROCESSING_FAILED: { title: 'Anfrage nicht verarbeitet (gesichert)', action: 'Erneut verarbeiten oder Vorgang von Hand anlegen' },
  INTAKE_REPLY_FAILED: { title: 'Antwort an Kunden nicht gesendet', action: 'Versandweg prüfen oder Kunden anrufen' },
  NOTIFICATION_FAILED: { title: 'Benachrichtigung nicht zugestellt', action: 'Benachrichtigungsweg prüfen' },
  INTAKE_POSSIBLE_DUPLICATE: { title: 'Mögliche Doppelanfrage', action: 'Prüfen, ob es dieselbe Anfrage ist' },
  QUOTE_CASE_AMBIGUOUS: { title: 'Angebot passt zu mehreren Anfragen', action: 'Angebot der richtigen Anfrage zuordnen' },
};

export async function listExceptions(db: Db, userId: string) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const { rows } = await db.query(
    `SELECT id, kind, priority, explanation, quote_id, customer_id, created_at FROM attention_items
      WHERE status = 'open' AND kind = ANY($1) ORDER BY (priority = 'urgent') DESC, created_at`,
    [Object.keys(EXCEPTION_KINDS)],
  );
  return rows.map((r) => ({ ...r, title: EXCEPTION_KINDS[r.kind]!.title, action: EXCEPTION_KINDS[r.kind]!.action }));
}

// SHK-Leistungen, an Angebotstiteln erkennbar. Bewusst kurz: lieber nichts vermuten als Falsches.
const SERVICE_PATTERNS: Array<[RegExp, string]> = [
  [/badsanierung|badumbau|badmodernisierung|neues bad/i, 'Badsanierung'],
  [/heizung(stausch|serneuerung|smodernisierung)?|heizungsanlage|kessel|therme/i, 'Heizungsbau'],
  [/w(ä|ae)rmepumpe/i, 'Wärmepumpen'],
  [/wartung/i, 'Wartung'],
  [/solar|photovoltaik|pv-anlage/i, 'Solarthermie/PV'],
  [/trinkwasser|leitung|rohr/i, 'Sanitärinstallation'],
];

export interface DiscoveryItem<T> { value: T; kind: 'imported' | 'derived' | 'hypothesis' | 'confirmed'; basis: string }

export interface DiscoveryReport {
  connections: { total: number; healthy: number };
  customers: DiscoveryItem<number>;
  conversations: DiscoveryItem<number>;
  openQuotes: DiscoveryItem<number>;
  quotesNeedingReview: DiscoveryItem<number>;
  quotesWithoutAmount: DiscoveryItem<number>;
  possibleDuplicates: DiscoveryItem<number>;
  services: DiscoveryItem<string[]>;
  exceptions: number;
  nextStep: string;
}

/**
 * Entdeckungsbericht nach dem ersten Abgleich. Vermutete Leistungen werden als Vorschlag ins
 * Gedächtnis geschrieben (Status „vorgeschlagen“), nie als Tatsache.
 */
export async function discover(db: Db, tenantId: string, userId: string, now = new Date()): Promise<DiscoveryReport> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const one = async (sql: string) => Number((await db.query(sql)).rows[0].n);

  const conns = (await db.query(`SELECT status FROM connections WHERE status <> 'revoked'`)).rows;
  const customers = await one(`SELECT count(*) n FROM customers`);
  const conversations = await one(`SELECT count(DISTINCT customer_id) n FROM messages WHERE customer_id IS NOT NULL`);
  const openQuotes = await one(`SELECT count(*) n FROM quotes WHERE status = 'open' AND detection_verdict <> 'needs_review'`);
  const review = await one(`SELECT count(*) n FROM quotes WHERE status = 'open' AND detection_verdict = 'needs_review' AND confirmed_by IS NULL`);
  const noAmount = await one(`SELECT count(*) n FROM quotes WHERE status = 'open' AND amount_net_cents IS NULL`);
  const dupes = await one(`SELECT count(*) n FROM match_candidates WHERE status = 'pending'`);
  const exceptions = await one(`SELECT count(*) n FROM attention_items WHERE status = 'open' AND kind IN (${Object.keys(EXCEPTION_KINDS).map((k) => `'${k}'`).join(',')})`);

  const titles = (await db.query(`SELECT title FROM quotes`)).rows.map((r) => r.title as string);
  const counts = new Map<string, number>();
  for (const t of titles) for (const [re, label] of SERVICE_PATTERNS) if (re.test(t)) counts.set(label, (counts.get(label) ?? 0) + 1);
  // Erst ab 2 Angeboten derselben Art eine Vermutung äußern.
  const services = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([s]) => s);

  const confirmed = (await db.query(
    `SELECT value FROM memory_records WHERE subject_type = 'tenant' AND key = 'company.services' AND status = 'active' AND confirmed`,
  )).rows.map((r) => r.value as string);
  for (const s of services) {
    if (confirmed.includes(s)) continue;
    await remember(db, tenantId, 'system', {
      layer: 'business', subjectType: 'tenant', subjectId: tenantId, key: 'company.services', value: s,
      summary: `Leistung vermutlich: ${s} (aus ${counts.get(s)} Angebotstiteln abgeleitet)`,
      source: { kind: 'inferred', ref: 'discovery:quote_titles', at: now.toISOString(), agent: 'system' }, epistemic: 'hypothesis',
    }, now);
  }

  const healthy = conns.filter((c) => c.status === 'connected').length;
  const nextStep = conns.length === 0 ? 'Postfach verbinden'
    : healthy < conns.length ? 'Verbindungsproblem beheben'
    : review + dupes > 0 ? 'Gefundenes prüfen'
    : 'Automatik-Stufe wählen (Start: nur beobachten)';

  return {
    connections: { total: conns.length, healthy },
    customers: { value: customers, kind: 'imported', basis: 'Aus Postfach und Datei-Importen übernommen.' },
    conversations: { value: conversations, kind: 'derived', basis: 'Kunden mit mindestens einer Mail.' },
    openQuotes: { value: openQuotes, kind: 'derived', basis: 'Sicher erkannte oder importierte offene Angebote.' },
    quotesNeedingReview: { value: review, kind: 'derived', basis: 'Erkennung unsicher, Bestätigung nötig.' },
    quotesWithoutAmount: { value: noAmount, kind: 'derived', basis: 'Kein lesbarer Nettobetrag. Bleibt leer, wird nicht geschätzt.' },
    possibleDuplicates: { value: dupes, kind: 'derived', basis: 'Ähnliche Kunden, Zusammenführung nur nach Ihrer Entscheidung.' },
    services: {
      value: [...confirmed, ...services.filter((s) => !confirmed.includes(s))],
      kind: services.some((s) => !confirmed.includes(s)) ? 'hypothesis' : 'confirmed',
      basis: 'Aus Angebotstiteln vermutet (mindestens 2 Angebote). Bitte bestätigen oder korrigieren.',
    },
    exceptions,
    nextStep,
  };
}
