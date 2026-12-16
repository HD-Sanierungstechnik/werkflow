/** Aufgaben und Erinnerungen – vom Inhaber, aus dem Radar oder (später) per Sprache. */
import type { Db } from '../db/pool.js';
import { assertCan } from '../domain/access.js';
import { audit, loadUserRole } from './records.js';

export interface NewTask {
  title: string;
  dueAt?: Date | null;
  customerId?: string | null;
  quoteId?: string | null;
  source: 'owner' | 'radar' | 'voice' | 'system';
  sourceKey?: string | null;
}

export async function createTask(db: Db, tenantId: string, userId: string, t: NewTask): Promise<string> {
  const user = await loadUserRole(db, userId);
  assertCan(user.role, 'dashboard.read');
  if (user.role === 'viewer') throw new Error('Betrachter können keine Aufgaben anlegen.');
  const { rows } = await db.query(
    `INSERT INTO tasks (tenant_id, customer_id, quote_id, title, due_at, source, source_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (tenant_id, source_key) DO UPDATE SET title = tasks.title
     RETURNING id`,
    [tenantId, t.customerId ?? null, t.quoteId ?? null, t.title.trim(), t.dueAt ?? null, t.source, t.sourceKey ?? null, userId],
  );
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'task.created', entityType: 'task', entityId: rows[0].id, details: { source: t.source } });
  return rows[0].id;
}

export async function completeTask(db: Db, tenantId: string, userId: string, taskId: string, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  if (user.role === 'viewer') throw new Error('Betrachter können keine Aufgaben erledigen.');
  const { rowCount } = await db.query(`UPDATE tasks SET status = 'done', done_at = $2 WHERE id = $1 AND status = 'open'`, [taskId, now]);
  if (!rowCount) throw new Error('Aufgabe nicht gefunden oder bereits erledigt.');
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'task.done', entityType: 'task', entityId: taskId });
}

export async function resolveAttention(db: Db, tenantId: string, userId: string, itemId: string, now = new Date()): Promise<void> {
  const user = await loadUserRole(db, userId);
  if (user.role === 'viewer') throw new Error('Betrachter können keine Punkte erledigen.');
  const { rowCount } = await db.query(`UPDATE attention_items SET status = 'resolved', resolved_at = $2 WHERE id = $1 AND status = 'open'`, [itemId, now]);
  if (!rowCount) throw new Error('Punkt nicht gefunden oder bereits erledigt.');
  await audit(db, tenantId, { actorType: 'user', actorId: userId, action: 'attention.resolved', entityType: 'attention_item', entityId: itemId });
}
