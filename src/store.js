import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { newApiKey } from './keys.js';

const LOCK_STALE_MS = 60_000;

/** Where the session and keys live. Installs from before the rename (n8n-ai-router) keep their folder. */
export function defaultDir(env = process.env, home = os.homedir()) {
  if (env.AI_ROUTER_HOME ?? env.N8N_AI_ROUTER_HOME) return env.AI_ROUTER_HOME ?? env.N8N_AI_ROUTER_HOME;
  const [dir, old] = ['ai-router', 'n8n-ai-router'].map((name) => path.join(home, '.config', name));
  return !existsSync(dir) && existsSync(old) ? old : dir;
}

/** Keeps all state in one owner-only folder. The host ID is separate so credentials can move to a server. */
export class Store {
  constructor(dir = defaultDir()) {
    this.dir = dir;
  }

  async #read(name) {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`Cannot read ${path.join(this.dir, name)}: ${error.message}`);
    }
  }

  async #write(name, value) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = path.join(this.dir, name);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flush: true });
    await fs.rename(temporary, target);
  }

  credentials() {
    return this.#read('credentials.json');
  }

  saveCredentials(credentials) {
    return this.#write('credentials.json', credentials);
  }

  async config() {
    const saved = await this.#read('config.json');
    if (saved?.hostId && saved?.apiKey) return saved;
    const config = {
      hostId: `urn:uuid:${randomUUID()}`,
      apiKey: newApiKey(),
      ...saved,
    };
    await this.#write('config.json', config);
    return config;
  }

  async rotateApiKey() {
    const config = await this.config();
    config.apiKey = newApiKey();
    await this.#write('config.json', config);
    return config.apiKey;
  }

  /** Runs `task` while no other process does, because refresh tokens can be used only once. */
  async withLock(task) {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lock = path.join(this.dir, 'refresh.lock');
    const deadline = Date.now() + LOCK_STALE_MS + 5000;
    for (;;) {
      try {
        await (await fs.open(lock, 'wx', 0o600)).close();
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const age = await fs.stat(lock).then((stat) => Date.now() - stat.mtimeMs, () => 0);
        if (age > LOCK_STALE_MS) await fs.rm(lock, { force: true });
        else if (Date.now() > deadline) throw new Error('Timed out waiting for another token refresh');
        else await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      return await task();
    } finally {
      await fs.rm(lock, { force: true });
    }
  }
}
