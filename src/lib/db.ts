import type { PasskeyRow, UserRow } from '../types';

export async function getOwnerUser(db: D1Database): Promise<UserRow | null> {
  return db
    .prepare('SELECT id, email, currency, timezone, onboarded_at, created_at FROM users ORDER BY created_at ASC LIMIT 1')
    .first<UserRow>();
}

export async function getUserById(db: D1Database, userId: string): Promise<UserRow | null> {
  return db
    .prepare('SELECT id, email, currency, timezone, onboarded_at, created_at FROM users WHERE id = ?')
    .bind(userId)
    .first<UserRow>();
}

export async function getOrCreateUserByEmail(db: D1Database, email: string): Promise<UserRow> {
  const normalized = email.trim().toLowerCase();
  const existing = await db
    .prepare('SELECT id, email, currency, timezone, onboarded_at, created_at FROM users WHERE email = ?')
    .bind(normalized)
    .first<UserRow>();

  if (existing) {
    return existing;
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await db
    .prepare('INSERT INTO users (id, email, currency, timezone, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, normalized, 'USD', 'UTC', now)
    .run();

  return { id, email: normalized, currency: 'USD', timezone: 'UTC', onboarded_at: null, created_at: now };
}

export async function createOwnerUser(db: D1Database): Promise<UserRow> {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await db
    .prepare('INSERT INTO users (id, email, currency, timezone, created_at) VALUES (?, NULL, ?, ?, ?)')
    .bind(id, 'USD', 'UTC', now)
    .run();

  return { id, email: null, currency: 'USD', timezone: 'UTC', onboarded_at: null, created_at: now };
}

export async function countPasskeys(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS count FROM passkeys').first<{ count: number }>();
  return row?.count ?? 0;
}

export async function listPasskeysForUser(db: D1Database, userId: string): Promise<PasskeyRow[]> {
  const result = await db
    .prepare('SELECT * FROM passkeys WHERE user_id = ?')
    .bind(userId)
    .all<PasskeyRow>();
  return result.results;
}

export async function findPasskeyByCredentialId(db: D1Database, credentialId: string): Promise<PasskeyRow | null> {
  return db
    .prepare('SELECT * FROM passkeys WHERE credential_id = ?')
    .bind(credentialId)
    .first<PasskeyRow>();
}

export async function savePasskey(
  db: D1Database,
  input: {
    userId: string;
    credentialId: string;
    publicKey: string;
    counter: number;
    deviceType: string | null;
    backedUp: boolean;
    transports: string[];
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO passkeys
        (id, user_id, credential_id, public_key, counter, device_type, backed_up, transports_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      input.userId,
      input.credentialId,
      input.publicKey,
      input.counter,
      input.deviceType,
      input.backedUp ? 1 : 0,
      JSON.stringify(input.transports),
      new Date().toISOString()
    )
    .run();
}

export async function updatePasskeyCounter(db: D1Database, id: string, counter: number): Promise<void> {
  await db.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').bind(counter, id).run();
}

export async function saveAuthChallenge(db: D1Database, challenge: string, purpose: 'register' | 'login'): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();

  await db.batch([
    db.prepare('DELETE FROM auth_challenges WHERE expires_at <= ?').bind(now.toISOString()),
    db
      .prepare('INSERT INTO auth_challenges (id, challenge, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, challenge, purpose, expiresAt, now.toISOString())
  ]);

  return id;
}

export async function consumeAuthChallenge(
  db: D1Database,
  id: string,
  purpose: 'register' | 'login'
): Promise<string | null> {
  const row = await db
    .prepare('DELETE FROM auth_challenges WHERE id = ? AND purpose = ? AND expires_at > ? RETURNING challenge')
    .bind(id, purpose, new Date().toISOString())
    .first<{ challenge: string }>();

  return row?.challenge ?? null;
}

export async function createSession(db: D1Database, userId: string, tokenHash: string): Promise<Date> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now.toISOString()),
    db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .bind(tokenHash, userId, expiresAt.toISOString(), now.toISOString())
  ]);

  return expiresAt;
}

export async function deleteSessionByHash(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}
