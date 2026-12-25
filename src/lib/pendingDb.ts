export interface PendingActionRecord {
  id: string;
  user_id: string;
  action: string;
  payload_json: string;
  expires_at: string;
  created_at: string;
}

export async function createPendingAction(
  db: D1Database,
  userId: string,
  action: string,
  payload: unknown,
  ttlMinutes = 5
): Promise<PendingActionRecord> {
  const id = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  const payloadJson = JSON.stringify(payload);

  await db.batch([
    db.prepare('DELETE FROM pending_actions WHERE user_id = ? AND expires_at <= ?').bind(userId, now.toISOString()),
    db
      .prepare(
        `INSERT INTO pending_actions (id, user_id, action, payload_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(id, userId, action, payloadJson, expiresAt, now.toISOString())
  ]);

  return {
    id,
    user_id: userId,
    action,
    payload_json: payloadJson,
    expires_at: expiresAt,
    created_at: now.toISOString()
  };
}

export async function consumePendingAction(
  db: D1Database,
  userId: string,
  id: string
): Promise<PendingActionRecord | null> {
  return db
    .prepare(
      `DELETE FROM pending_actions
       WHERE id = ? AND user_id = ? AND expires_at > ?
       RETURNING *`
    )
    .bind(id, userId, new Date().toISOString())
    .first<PendingActionRecord>();
}

export async function cancelPendingAction(db: D1Database, userId: string, id: string): Promise<boolean> {
  const row = await db
    .prepare('DELETE FROM pending_actions WHERE id = ? AND user_id = ? RETURNING id')
    .bind(id, userId)
    .first<{ id: string }>();
  return Boolean(row);
}
