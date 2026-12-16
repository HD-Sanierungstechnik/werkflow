/**
 * Kundenabgleich über Quellen hinweg und Zusammenführen nach menschlicher Entscheidung.
 *
 * Automatisch verknüpft wird nur über harte Kennungen (E-Mail, Kundennummer derselben Quelle).
 * Alles andere wird als möglicher Treffer vorgelegt. Zusammengeführt wird erst nach Bestätigung.
 */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { compareCustomers, type CustomerFacts } from '../domain/entityResolution.js';
import { normalizeEmail } from '../domain/text.js';
import { audit, loadUserRole, raiseAttention, resolveAttentionByKey } from './records.js';

export interface IncomingCustomer {
  customerNumber?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  postalCode?: string | null;
  street?: string | null;
}

export interface ResolveResult {
  customerId: string;
  how: 'customer_number' | 'email' | 'created';
  reviewCandidates: number;
}

interface KnownCustomer { id: string; facts: CustomerFacts }

/** Bestand für den Abgleich einmal je Import laden (kleine Betriebe: wenige tausend Kunden). */
export async function loadMatchPool(db: Db): Promise<KnownCustomer[]> {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.email, c.phone, c.postal_code, c.street,
            coalesce(array_agg(i.value) FILTER (WHERE i.kind = 'email'), '{}') AS emails,
            coalesce(json_agg(json_build_object('source', i.connection_id, 'value', i.value)) FILTER (WHERE i.kind = 'customer_number'), '[]') AS numbers
       FROM customers c LEFT JOIN customer_identities i ON i.customer_id = c.id
      GROUP BY c.id`,
  );
  return rows.map((r) => ({
    id: r.id,
    facts: {
      name: r.name, phone: r.phone, postalCode: r.postal_code, street: r.street,
      emails: [...(r.email ? [r.email] : []), ...r.emails],
      customerNumbers: (r.numbers as { source: string; value: string }[]).map((n) => ({ source: String(n.source), value: n.value })),
    },
  }));
}

/** Füllt nur leere Felder. Vorhandene Angaben werden nie überschrieben. */
async function fillMissing(db: Db, customerId: string, c: IncomingCustomer) {
  await db.query(
    `UPDATE customers SET name = coalesce(name, $2), phone = coalesce(phone, $3), postal_code = coalesce(postal_code, $4),
            street = coalesce(street, $5) WHERE id = $1`,
    [customerId, c.name ?? null, c.phone ?? null, c.postalCode ?? null, c.street ?? null],
  );
}

async function addIdentity(db: Db, tenantId: string, customerId: string, connectionId: string | null, kind: 'email' | 'customer_number', value: string) {
  await db.query(
    `INSERT INTO customer_identities (tenant_id, customer_id, connection_id, kind, value) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [tenantId, customerId, connectionId, kind, value],
  );
}

export async function resolveCustomer(
  db: Db,
  tenantId: string,
  connectionId: string,
  c: IncomingCustomer,
  pool?: KnownCustomer[],
): Promise<ResolveResult> {
  const email = c.email ? normalizeEmail(c.email) : null;
  const number = c.customerNumber?.trim() || null;

  if (number) {
    const hit = await db.query(
      `SELECT customer_id FROM customer_identities WHERE kind = 'customer_number' AND connection_id = $1 AND value = $2`,
      [connectionId, number],
    );
    if (hit.rows[0]) {
      const id = hit.rows[0].customer_id as string;
      await fillMissing(db, id, c);
      if (email) await linkEmail(db, tenantId, id, connectionId, email);
      return { customerId: id, how: 'customer_number', reviewCandidates: 0 };
    }
  }
  if (email) {
    const hit = await db.query(
      `SELECT id FROM customers WHERE email_normalized = $1
       UNION SELECT customer_id FROM customer_identities WHERE kind = 'email' AND value = $1 LIMIT 1`,
      [email],
    );
    if (hit.rows[0]) {
      const id = hit.rows[0].id as string;
      await fillMissing(db, id, c);
      if (number) await addIdentity(db, tenantId, id, connectionId, 'customer_number', number);
      return { customerId: id, how: 'email', reviewCandidates: 0 };
    }
  }

  const { rows } = await db.query(
    `INSERT INTO customers (tenant_id, name, email, phone, postal_code, street) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [tenantId, c.name ?? null, email, c.phone ?? null, c.postalCode ?? null, c.street ?? null],
  );
  const id = rows[0].id as string;
  if (number) await addIdentity(db, tenantId, id, connectionId, 'customer_number', number);

  const facts: CustomerFacts = {
    name: c.name, emails: email ? [email] : [], phone: c.phone, postalCode: c.postalCode, street: c.street,
    customerNumbers: number ? [{ source: connectionId, value: number }] : [],
  };
  const known = pool ?? (await loadMatchPool(db));
  let reviewCandidates = 0;
  for (const other of known) {
    if (other.id === id) continue;
    const m = compareCustomers(facts, other.facts);
    if (m.decision !== 'review') continue;
    await proposeMatch(db, tenantId, id, other.id, m.score, m.reasons, c.name ?? email ?? number ?? 'Kunde');
    reviewCandidates++;
  }
  pool?.push({ id, facts });
  return { customerId: id, how: 'created', reviewCandidates };
}

async function linkEmail(db: Db, tenantId: string, customerId: string, connectionId: string, email: string) {
  const owner = await db.query(
    `SELECT id FROM customers WHERE email_normalized = $1 UNION SELECT customer_id FROM customer_identities WHERE kind = 'email' AND value = $1`,
    [email],
  );
  if (owner.rows.some((r) => r.id === customerId)) return;
  if (owner.rows[0]) {
    // Adresse gehört bereits einem anderen Kunden: nicht still umhängen, sondern vorlegen.
    await proposeMatch(db, tenantId, customerId, owner.rows[0].id, 0.9, ['Gleiche E-Mail-Adresse, aber verschiedene Kundennummern.'], email);
    return;
  }
  const c = await db.query(`SELECT email FROM customers WHERE id = $1`, [customerId]);
  if (!c.rows[0].email) await db.query(`UPDATE customers SET email = $2 WHERE id = $1`, [customerId, email]);
  else await addIdentity(db, tenantId, customerId, connectionId, 'email', email);
}

async function proposeMatch(db: Db, tenantId: string, x: string, y: string, score: number, reasons: string[], label: string) {
  const [a, b] = x < y ? [x, y] : [y, x];
  const { rows } = await db.query(
    `INSERT INTO match_candidates (tenant_id, customer_a, customer_b, score, reasons) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, customer_a, customer_b) DO NOTHING RETURNING id`,
    [tenantId, a, b, score, reasons],
  );
  if (!rows[0]) return; // bereits vorgeschlagen oder schon abgelehnt: nicht erneut fragen
  await raiseAttention(db, tenantId, {
    customerId: x, kind: 'MATCH_REVIEW', priority: 'normal',
    explanation: `Ist „${label}“ derselbe Kunde wie ein bestehender Eintrag? ${reasons.join(' ')} WERKFLOW führt erst nach Ihrer Bestätigung zusammen.`,
    dedupeKey: `match:${rows[0].id}`,
  });
}

export async function listMatchCandidates(db: Db, userId: string) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  const { rows } = await db.query(
    `SELECT m.id, m.score::float AS score, m.reasons, m.status,
            json_build_object('id', a.id, 'name', a.name, 'email', a.email, 'phone', a.phone, 'postalCode', a.postal_code) AS a,
            json_build_object('id', b.id, 'name', b.name, 'email', b.email, 'phone', b.phone, 'postalCode', b.postal_code) AS b
       FROM match_candidates m JOIN customers a ON a.id = m.customer_a JOIN customers b ON b.id = m.customer_b
      WHERE m.status = 'pending' ORDER BY m.score DESC`,
  );
  return rows;
}

export async function rejectMatch(db: Db, tenantId: string, userId: string, candidateId: string, now = new Date()) {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'customers.merge');
  const { rowCount } = await db.query(
    `UPDATE match_candidates SET status = 'rejected', decided_by = $2, decided_at = $3 WHERE id = $1 AND status = 'pending'`,
    [candidateId, userId, now],
  );
  if (!rowCount) throw new Error('Vorschlag nicht gefunden oder bereits entschieden.');
  await resolveAttentionByKey(db, [`match:${candidateId}`], now);
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'customer.match_rejected', entityType: 'match_candidate', entityId: candidateId });
}

/**
 * Führt zwei Kunden zusammen. Behalten wird der ältere Eintrag; Verläufe, Angebote, Aufgaben, Kennungen
 * und Gedächtnis wandern mit. Die E-Mail-Adresse des aufgelösten Eintrags bleibt als weitere Kennung erhalten.
 */
export async function mergeCustomers(db: Db, tenantId: string, userId: string, candidateId: string, now = new Date()): Promise<string> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'customers.merge');
  const cand = (await db.query(`SELECT * FROM match_candidates WHERE id = $1 AND status = 'pending' FOR UPDATE`, [candidateId])).rows[0];
  if (!cand) throw new Error('Vorschlag nicht gefunden oder bereits entschieden.');
  const pair = (await db.query(`SELECT * FROM customers WHERE id = ANY($1) ORDER BY created_at, id`, [[cand.customer_a, cand.customer_b]])).rows;
  const [keep, gone] = pair as [Record<string, unknown>, Record<string, unknown>];
  const keepId = keep.id as string;
  const goneId = gone.id as string;

  for (const t of ['messages', 'quotes', 'attention_items', 'tasks']) {
    await db.query(`UPDATE ${t} SET customer_id = $1 WHERE customer_id = $2`, [keepId, goneId]);
  }
  await db.query(`UPDATE customer_identities SET customer_id = $1 WHERE customer_id = $2`, [keepId, goneId]);
  await db.query(`UPDATE memory_records SET subject_id = $1 WHERE subject_type = 'customer' AND subject_id = $2`, [keepId, goneId]);
  await db.query(`UPDATE memory_feedback_events SET subject_id = $1 WHERE subject_id = $2`, [keepId, goneId]);
  await db.query(
    `UPDATE customers SET name = coalesce(name, $2), phone = coalesce(phone, $3), postal_code = coalesce(postal_code, $4),
            street = coalesce(street, $5), do_not_contact = do_not_contact OR $6, opted_out_at = coalesce(opted_out_at, $7)
      WHERE id = $1`,
    [keepId, gone.name, gone.phone, gone.postal_code, gone.street, gone.do_not_contact, gone.opted_out_at],
  );
  await db.query(`UPDATE match_candidates SET status = 'merged', decided_by = $2, decided_at = $3 WHERE id = $1`, [candidateId, userId, now]);
  await resolveAttentionByKey(db, [`match:${candidateId}`], now);
  await db.query(`DELETE FROM customers WHERE id = $1`, [goneId]);
  const goneEmail = gone.email as string | null;
  if (goneEmail) {
    if (!keep.email) await db.query(`UPDATE customers SET email = $2 WHERE id = $1`, [keepId, goneEmail]);
    else await addIdentity(db, tenantId, keepId, null, 'email', normalizeEmail(goneEmail));
  }
  await audit(db, tenantId, {
    actorType: 'user', actorId: userId, action: 'customer.merged', entityType: 'customer', entityId: keepId,
    explanation: `Zusammengeführt nach Bestätigung: ${cand.reasons.join(' ')}`, details: { mergedCustomerId: goneId, score: Number(cand.score) },
  });
  return keepId;
}
