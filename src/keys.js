import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ApiError } from './errors.js';

const MAX_KEYS = 50;
const PREFIX = 'sk-router-';

export const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');
export const newApiKey = () => `${PREFIX}${randomBytes(24).toString('base64url')}`;
const hint = (key) => `${key.startsWith(PREFIX) ? PREFIX : ''}…${key.slice(-4)}`;

/** The API keys of the router. They are random enough for a plain hash. */
export class Keys {
  constructor(database) {
    this.database = database;
  }

  /** `apiKey` is the one from config.json. */
  syncFirst(apiKey) {
    this.database.syncFirstKey({ name: 'First token', hint: hint(apiKey), keyHash: sha256(apiKey) });
  }

  list() {
    return this.database.apiKeys();
  }

  /** The answer is the only place where the key itself is ever shown. */
  create(name) {
    const keys = this.list();
    if (keys.length >= MAX_KEYS) throw new ApiError(422, `Limit of ${MAX_KEYS} tokens reached, revoke unused ones first`);
    if (keys.some((item) => item.name.toLowerCase() === name.toLowerCase())) throw new ApiError(409, `A token named "${name}" already exists`);
    const key = newApiKey();
    const item = { id: randomUUID(), name, hint: hint(key), created_at: new Date().toISOString(), last_used_at: null, first: false };
    this.database.addApiKey(item, sha256(key));
    return { ...item, key };
  }

  valid(key) {
    return Boolean(key) && this.database.useApiKey(sha256(key));
  }

  remove(id) {
    return this.database.removeApiKey(id);
  }
}
