import { Database } from 'bun:sqlite';

export function addSessionForOldestAccount(
  path: string,
  storedId: string,
  expiresAt: number
): string | null {
  const db = new Database(path);
  try {
    const user = db.query('SELECT id FROM users ORDER BY created_at, id LIMIT 1').get() as {
      id: string;
    } | null;
    if (!user) return null;
    db.query('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(
      storedId,
      user.id,
      expiresAt
    );
    return user.id;
  } finally {
    db.close();
  }
}
