import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { safeEqual } from './auth.js';
import { ApiError } from './errors.js';
import { sha256 } from './keys.js';

const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }; // 32 MB a hash
const derive = (password, salt) =>
  new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key)));
  });

async function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('base64url')}:${(await derive(password, salt)).toString('base64url')}`;
}

async function checkPassword(password, hash) {
  const [, salt, key] = hash.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64url')), Buffer.from(key, 'base64url'));
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_SECRET = /^[A-Z2-7]{32}$/;
export const newTotpSecret = () => Array.from(randomBytes(32), (byte) => ALPHABET[byte & 31]).join(''); // 160 bits

function base32(secret) {
  const bits = Array.from(secret, (letter) => ALPHABET.indexOf(letter).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

const STEP_MS = 30_000;

/** RFC 6238 with what every authenticator app supports: SHA-1, 6 digits, 30 seconds. */
export function totp(secret, step = Math.floor(Date.now() / STEP_MS)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32(secret)).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step a code belongs to, or null. One step either way is allowed for clocks that differ. */
function totpStep(secret, code) {
  const current = Math.floor(Date.now() / STEP_MS);
  return [current, current - 1, current + 1].find((step) => safeEqual(totp(secret, step), code.replace(/\s/g, ''))) ?? null;
}

const ATTEMPTS = 5;
const WINDOW_MS = 15 * 60_000;
const QUEUE = 10;
const CLOSED = 'Registration is closed, an account already exists';
export const SESSION_DAYS = 7;

/** The one dashboard account: email, password and optionally TOTP. */
export class Account {
  #attempts = new Map();
  #queue = Promise.resolve();
  #waiting = 0;

  constructor(database) {
    this.database = database;
  }

  get registered() {
    return this.database.account() !== null;
  }

  get(token) {
    const { email, totpSecret } = this.database.account();
    return { email, totp: totpSecret !== null, other_sessions: this.database.countOtherSessions(sha256(token)) };
  }

  /** One hash at a time: many at once would use up the container's memory. */
  async #inTurn(work) {
    if (this.#waiting >= QUEUE) throw new ApiError(429, 'Server is busy, try again shortly');
    this.#waiting += 1;
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result.finally(() => {
      this.#waiting -= 1;
    });
  }

  /** Counted before the check, so parallel guesses do not slip through. */
  #count(client) {
    const now = Date.now();
    if (this.#attempts.size >= 10_000) {
      for (const [key, { until }] of this.#attempts) if (until <= now) this.#attempts.delete(key);
    }
    const entry = this.#attempts.get(client);
    if (!entry || entry.until <= now) {
      this.#attempts.set(client, { count: 1, until: now + WINDOW_MS });
      return;
    }
    if (entry.count >= ATTEMPTS) {
      throw new ApiError(429, `Too many attempts. Try again in ${Math.ceil((entry.until - now) / 60_000)} min`);
    }
    entry.count += 1;
  }

  #startSession(account) {
    const token = randomBytes(32).toString('base64url');
    this.database.addSession(sha256(token), account.id, Date.now() + SESSION_DAYS * 86_400_000);
    return token;
  }

  /** Creates the account and signs in. The first visitor registers; after that registration is closed. */
  register({ email, password }) {
    return this.#inTurn(async () => {
      if (this.registered) throw new ApiError(409, CLOSED);
      const account = { id: randomUUID(), email: email.toLowerCase(), passwordHash: await hashPassword(password) };
      if (!this.database.createAccount(account)) throw new ApiError(409, CLOSED);
      return this.#startSession(account);
    });
  }

  /** A session token, or null when email and password are right and the TOTP code is still needed. */
  async login({ email, password, code }, client) {
    this.#count(client);
    const token = await this.#inTurn(async () => {
      const account = this.database.account();
      if (!account) throw new ApiError(409, 'No account yet, reload the page to register');
      const right = await checkPassword(password, account.passwordHash);
      if (!safeEqual(email.toLowerCase(), account.email) || !right) throw new ApiError(401, 'Incorrect email or password');
      if (account.totpSecret) {
        if (!code) return null;
        const step = totpStep(account.totpSecret, code);
        // A code works once.
        if (step === null || !this.database.useTotpStep(account.id, step)) throw new ApiError(401, 'Code is incorrect or already used');
      }
      return this.#startSession(account);
    });
    if (token) this.#attempts.delete(client);
    return token;
  }

  /** Runs `change` for the account once the current password is right. */
  async #confirmed(password, change) {
    this.#count('settings');
    await this.#inTurn(async () => {
      const account = this.database.account();
      if (!account || !(await checkPassword(password, account.passwordHash))) throw new ApiError(422, 'Current password is incorrect');
      await change(account);
    });
    this.#attempts.delete('settings');
  }

  /** Changes the email, the password or both. A new password ends the other sessions. */
  change({ password, email, new_password: newPassword }, token) {
    return this.#confirmed(password, async (account) => {
      const passwordHash = newPassword ? await hashPassword(newPassword) : account.passwordHash;
      this.database.updateAccount(account.id, email?.toLowerCase() ?? account.email, passwordHash);
      if (newPassword) this.database.removeOtherSessions(sha256(token));
    });
  }

  /** Turns TOTP on or replaces the app, with a code that proves it has the secret, or off without one. Ends the other sessions. */
  setTotp({ password, totp_secret: secret, code }, token) {
    return this.#confirmed(password, (account) => {
      if (!account.totpSecret && !secret) throw new ApiError(409, 'TOTP is already disabled');
      const step = secret ? totpStep(secret, code) : 0;
      if (step === null) throw new ApiError(422, 'Code does not match. Check that your phone clock is correct, then try the latest code');
      this.database.setTotp(account.id, secret ?? null, step);
      this.database.removeOtherSessions(sha256(token));
    });
  }

  signedIn(token) {
    return Boolean(token) && this.database.hasSession(sha256(token));
  }

  endOtherSessions(token) {
    this.database.removeOtherSessions(sha256(token));
  }

  logout(token) {
    if (token) this.database.removeSession(sha256(token));
  }
}
