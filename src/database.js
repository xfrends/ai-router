import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const FIRST = 'first';

/** API keys, the dashboard account and its sessions. Shared by the server and the command line; only hashes of secrets are stored. */
export class Database {
  #db;

  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'dashboard.db');
    closeSync(openSync(file, 'a', 0o600)); // SQLite gives its other files the same mode
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS account (
        only INTEGER PRIMARY KEY CHECK (only = 1), id TEXT NOT NULL UNIQUE, email TEXT NOT NULL, password_hash TEXT NOT NULL,
        totp_secret TEXT, totp_step INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, hint TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_at TEXT, last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS first_key (only INTEGER PRIMARY KEY CHECK (only = 1), key_hash TEXT NOT NULL);
      UPDATE api_keys SET name = 'First token' WHERE id = '${FIRST}' AND name = 'Token pertama';`); // its name in earlier releases
  }

  /**
   * Lists the key from config.json as the first one. Once revoked it stays revoked, until `key --rotate` makes a new one.
   */
  syncFirstKey({ name, hint, keyHash }) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const known = this.#db.prepare('SELECT key_hash FROM first_key').get()?.key_hash;
      if (known !== keyHash) {
        this.#db.prepare('INSERT INTO first_key (only, key_hash) VALUES (1, ?) ON CONFLICT (only) DO UPDATE SET key_hash = excluded.key_hash').run(keyHash);
        this.#db.prepare(`INSERT INTO api_keys (id, name, hint, key_hash) VALUES (?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET hint = excluded.hint, key_hash = excluded.key_hash, last_used_at = NULL`).run(FIRST, name, hint, keyHash);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The first key on top, then the newest. */
  apiKeys() {
    return this.#db
      .prepare(`SELECT id, name, hint, created_at, last_used_at FROM api_keys ORDER BY id = '${FIRST}' DESC, created_at DESC, rowid DESC`)
      .all()
      .map(({ id, ...key }) => ({ id, ...key, first: id === FIRST }));
  }

  addApiKey({ id, name, hint, created_at }, keyHash) {
    this.#db.prepare('INSERT INTO api_keys (id, name, hint, key_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, name, hint, keyHash, created_at);
  }

  removeApiKey(id) {
    return this.#db.prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes === 1;
  }

  /** Whether the key exists. Its last use is written at most once a minute. */
  useApiKey(keyHash) {
    const row = this.#db.prepare('SELECT id, last_used_at FROM api_keys WHERE key_hash = ?').get(keyHash);
    if (!row) return false;
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
      this.#db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    }
    return true;
  }

  account() {
    return this.#db.prepare('SELECT id, email, password_hash AS passwordHash, totp_secret AS totpSecret FROM account').get() ?? null;
  }

  /** False when there is an account already. */
  createAccount({ id, email, passwordHash }) {
    return this.#db.prepare('INSERT OR IGNORE INTO account (only, id, email, password_hash) VALUES (1, ?, ?, ?)').run(id, email, passwordHash).changes === 1;
  }

  /** Its sessions go with it; the API keys stay. */
  removeAccount() {
    return this.#db.prepare('DELETE FROM account').run().changes === 1;
  }

  updateAccount(id, email, passwordHash) {
    this.#db.prepare('UPDATE account SET email = ?, password_hash = ? WHERE id = ?').run(email, passwordHash, id);
  }

  /** `step` is the one of the code just used, so it does not work again. */
  setTotp(id, secret, step) {
    this.#db.prepare('UPDATE account SET totp_secret = ?, totp_step = ? WHERE id = ?').run(secret, step, id);
  }

  /** False when this step, or a later one, was used before. */
  useTotpStep(id, step) {
    return this.#db.prepare('UPDATE account SET totp_step = ? WHERE id = ? AND totp_step < ?').run(step, id, step).changes === 1;
  }

  addSession(tokenHash, accountId, expiresAt) {
    this.#db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
    this.#db.prepare('INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)').run(tokenHash, accountId, expiresAt);
  }

  hasSession(tokenHash) {
    return this.#db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, Date.now()) !== undefined;
  }

  removeSession(tokenHash) {
    this.#db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  countOtherSessions(tokenHash) {
    return this.#db.prepare('SELECT count(*) AS count FROM sessions WHERE token_hash <> ? AND expires_at > ?').get(tokenHash, Date.now()).count;
  }

  removeOtherSessions(tokenHash) {
    this.#db.prepare('DELETE FROM sessions WHERE token_hash <> ?').run(tokenHash);
  }

  close() {
    this.#db.close();
  }
}
