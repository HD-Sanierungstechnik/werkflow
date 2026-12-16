/**
 * CSV/Excel-Export einlesen (Rückfallebene für jede Fachsoftware ohne geprüfte Schnittstelle).
 * Deutsches Excel speichert mit Semikolon und oft mit BOM; beides wird erkannt.
 */
import { parseGermanAmountToCents } from './documentFields.js';

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const norm = (h: string) => h.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z]/g, '');

const CUSTOMER_COLUMNS: Record<string, string[]> = {
  customerNumber: ['kundennummer', 'kundennr', 'kdnr', 'debitorennummer', 'debitor', 'kunde nr'],
  name: ['name', 'kundenname', 'firma', 'kunde', 'nachname vorname', 'anzeigename'],
  email: ['email', 'mail', 'emailadresse'],
  phone: ['telefon', 'tel', 'telefonnummer', 'mobil', 'handy'],
  postalCode: ['plz', 'postleitzahl'],
  street: ['strasse', 'str', 'strasseundhausnummer', 'adresse'],
};
const QUOTE_COLUMNS: Record<string, string[]> = {
  quoteNumber: ['angebotsnummer', 'angebotsnr', 'belegnummer', 'nummer', 'angebot'],
  customerNumber: CUSTOMER_COLUMNS.customerNumber!,
  customerName: ['kundenname', 'kunde', 'name', 'firma'],
  email: CUSTOMER_COLUMNS.email!,
  title: ['titel', 'betreff', 'bezeichnung', 'projekt', 'leistung'],
  date: ['datum', 'angebotsdatum', 'belegdatum', 'erstellt'],
  amountNet: ['betragnetto', 'nettobetrag', 'netto', 'summenetto', 'nettosumme'],
  amountGross: ['betragbrutto', 'bruttobetrag', 'brutto', 'summebrutto'],
  validUntil: ['gueltigbis', 'bindefrist', 'gueltigkeit'],
  status: ['status', 'zustand'],
};

function mapHeader(header: string[], spec: Record<string, string[]>): Record<string, number> {
  const map: Record<string, number> = {};
  header.forEach((h, i) => {
    const n = norm(h);
    for (const [field, aliases] of Object.entries(spec)) {
      if (map[field] === undefined && aliases.map(norm).includes(n)) { map[field] = i; break; }
    }
  });
  return map;
}

export function parseGermanDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const s = raw.trim();
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/.exec(s);
  if (m) {
    const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1]), 12));
    return d.getUTCDate() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 ? d : null;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
    return d.getUTCDate() === Number(m[3]) ? d : null;
  }
  return null;
}

export interface CustomerRow {
  line: number;
  customerNumber: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  postalCode: string | null;
  street: string | null;
}
export interface QuoteRow {
  line: number;
  quoteNumber: string;
  customerNumber: string | null;
  customerName: string | null;
  email: string | null;
  title: string;
  date: Date;
  amountNetCents: number | null;
  validUntil: Date | null;
  status: 'open' | 'accepted' | 'declined' | null;
  gaps: string[];
}
export interface RejectedRow { line: number; reason: string }
export interface ParsedImport<T> { rows: T[]; rejected: RejectedRow[]; missingColumns: string[] }

const cell = (r: string[], i: number | undefined) => (i === undefined ? null : (r[i] ?? '').trim() || null);

export function readCustomerCsv(text: string): ParsedImport<CustomerRow> {
  const [header, ...data] = parseCsv(text);
  if (!header) return { rows: [], rejected: [], missingColumns: ['Kopfzeile'] };
  const map = mapHeader(header, CUSTOMER_COLUMNS);
  const missingColumns = map.name === undefined ? ['Name'] : [];
  const rows: CustomerRow[] = [];
  const rejected: RejectedRow[] = [];
  data.forEach((r, idx) => {
    const line = idx + 2;
    const row: CustomerRow = {
      line, customerNumber: cell(r, map.customerNumber), name: cell(r, map.name), email: cell(r, map.email),
      phone: cell(r, map.phone), postalCode: cell(r, map.postalCode), street: cell(r, map.street),
    };
    if (row.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email)) { rejected.push({ line, reason: `Ungültige E-Mail-Adresse „${row.email}“.` }); return; }
    if (!row.name && !row.email && !row.customerNumber) { rejected.push({ line, reason: 'Weder Name, E-Mail noch Kundennummer.' }); return; }
    rows.push(row);
  });
  return { rows, rejected, missingColumns };
}

const STATUS: Record<string, QuoteRow['status']> = {
  offen: 'open', open: 'open', versendet: 'open', angenommen: 'accepted', beauftragt: 'accepted', auftrag: 'accepted',
  gewonnen: 'accepted', abgelehnt: 'declined', verloren: 'declined',
};

export function readQuoteCsv(text: string): ParsedImport<QuoteRow> {
  const [header, ...data] = parseCsv(text);
  if (!header) return { rows: [], rejected: [], missingColumns: ['Kopfzeile'] };
  const map = mapHeader(header, QUOTE_COLUMNS);
  const missingColumns = (['quoteNumber', 'date'] as const).filter((f) => map[f] === undefined)
    .map((f) => ({ quoteNumber: 'Angebotsnummer', date: 'Datum' })[f]);
  if (missingColumns.length) return { rows: [], rejected: [], missingColumns };
  const rows: QuoteRow[] = [];
  const rejected: RejectedRow[] = [];
  data.forEach((r, idx) => {
    const line = idx + 2;
    const quoteNumber = cell(r, map.quoteNumber);
    const date = parseGermanDate(cell(r, map.date) ?? undefined);
    if (!quoteNumber) { rejected.push({ line, reason: 'Angebotsnummer fehlt.' }); return; }
    if (!date) { rejected.push({ line, reason: `Datum fehlt oder ist unlesbar (Angebot ${quoteNumber}).` }); return; }
    const customerNumber = cell(r, map.customerNumber);
    const email = cell(r, map.email);
    const customerName = cell(r, map.customerName);
    if (!customerNumber && !email && !customerName) { rejected.push({ line, reason: `Kein Kunde angegeben (Angebot ${quoteNumber}).` }); return; }
    const gaps: string[] = [];
    const netRaw = cell(r, map.amountNet);
    const amountNetCents = netRaw ? parseGermanAmountToCents(netRaw.replace(/\s*(€|eur)\s*/gi, '')) : null;
    if (amountNetCents === null) gaps.push(cell(r, map.amountGross) ? 'amount_net_only_gross' : 'amount_net');
    const validRaw = cell(r, map.validUntil);
    const validUntil = parseGermanDate(validRaw ?? undefined);
    if (!validUntil) gaps.push('valid_until');
    const statusRaw = cell(r, map.status)?.toLowerCase() ?? null;
    rows.push({
      line, quoteNumber, customerNumber, customerName, email, title: cell(r, map.title) ?? `Angebot ${quoteNumber}`, date,
      amountNetCents, validUntil, status: statusRaw ? (STATUS[statusRaw] ?? null) : null, gaps,
    });
  });
  return { rows, rejected, missingColumns };
}
