import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import http from 'node:http';
import { ApiError } from './errors.js';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const CALLBACK_PATH = '/auth/callback';
// Nothing needs to listen here: the browser only has to show the address.
const PASTE_PORT = 14100;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const REFRESH_EARLY_MS = 5 * 60_000;
const UNUSABLE_REFRESH = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

const random = () => randomBytes(32).toString('base64url');
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export function safeEqual(a, b) {
  const digest = (value) => createHash('sha256').update(String(value)).digest();
  return timingSafeEqual(digest(a), digest(b));
}

const loginRequired = (message) =>
  new ApiError(401, `${message} Run "n8n-ai-router login".`, { code: 'login_required', type: 'authentication_error' });

/** Checks the signature and claims of an OpenAI ID token and returns the claims. */
export async function verifyIdToken(token, { clientId, nonce, fetch = globalThis.fetch }) {
  const [header, payload, signature] = String(token).split('.');
  if (!signature) throw new Error('The ID token is malformed');
  const { alg, kid } = decode(header);
  if (alg !== 'RS256') throw new Error(`Unexpected ID token algorithm: ${alg}`);

  const response = await fetch(`${ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Cannot load OpenAI signing keys (HTTP ${response.status})`);
  const jwk = (await response.json()).keys.find((key) => key.kid === kid && key.kty === 'RSA');
  if (!jwk) throw new Error('The ID token was signed with an unknown key');
  const valid = verify(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(signature, 'base64url'),
  );
  if (!valid) throw new Error('The ID token signature is invalid');

  const claims = decode(payload);
  if (claims.iss !== ISSUER) throw new Error('The ID token has the wrong issuer');
  if (![claims.aud].flat().includes(clientId)) throw new Error('The ID token is for another client');
  if (!(claims.exp * 1000 > Date.now() - 60_000)) throw new Error('The ID token has expired');
  if (claims.nonce !== nonce) throw new Error('The ID token nonce does not match');
  if (!claims.sub) throw new Error('The ID token has no subject');
  return claims;
}

const page = (title, body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px/1.6 system-ui;max-width:32rem;margin:20vh auto;padding:0 1.5rem"><h1 style="font-size:1.5rem">${title}</h1><p>${body}</p>`;

export class Auth {
  #refreshing = null;

  constructor(store, { fetch = globalThis.fetch } = {}) {
    this.store = store;
    this.fetch = fetch;
  }

  async #token(params) {
    const response = await this.fetch(`${ISSUER}/api/accounts/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.access_token) return body;
    const code = body.error?.code ?? (typeof body.error === 'string' ? body.error : body.code);
    throw Object.assign(new Error(`OpenAI sign-in failed (HTTP ${response.status}${code ? `, ${code}` : ''})`), { code });
  }

  /**
   * Signs in through the browser. `open` receives the authorization URL.
   * With `paste`, no local callback server is used: it must return the address the browser ended up on.
   */
  async login({ open, paste }) {
    const { hostId } = await this.store.config();
    const attempt = {
      previous: await this.store.credentials(),
      state: random(),
      nonce: random(),
      verifier: random(),
    };
    if (paste) {
      attempt.redirectUri = `http://127.0.0.1:${PASTE_PORT}${CALLBACK_PATH}`;
      await open(this.#authorizeUrl(attempt, hostId));
      const text = String(await paste()).trim();
      if (!URL.canParse(text)) throw new Error('That is not a web address. Copy the full address from the browser.');
      const { pathname, searchParams } = new URL(text);
      if (pathname !== CALLBACK_PATH || !safeEqual(searchParams.get('state') ?? '', attempt.state)) {
        throw new Error('That address does not belong to this sign-in. Start again.');
      }
      return this.#finish(searchParams, attempt);
    }

    const server = http.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    attempt.redirectUri = `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Sign-in timed out after 10 minutes')), LOGIN_TIMEOUT_MS);
        let handled = false;
        server.on('request', async (request, response) => {
          const send = (status, title, body) =>
            response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(page(title, body));
          const { pathname, searchParams: query } = new URL(request.url, attempt.redirectUri);
          // Requests without the right state are not ours and must not end the attempt.
          if (pathname !== CALLBACK_PATH || !safeEqual(query.get('state') ?? '', attempt.state) || handled) {
            return send(404, 'Not found', 'This is not an active sign-in.');
          }
          handled = true;
          try {
            const credentials = await this.#finish(query, attempt);
            send(
              200,
              "You're using your ChatGPT plan",
              'Requests through n8n AI Router now use your ChatGPT plan. You can close this tab. <a href="https://chatgpt.com/settings/usage">Manage usage</a>',
            );
            resolve(credentials);
          } catch (error) {
            send(400, 'Sign-in failed', 'Return to the terminal for details.');
            reject(error);
          }
        });
        Promise.resolve(open(this.#authorizeUrl(attempt, hostId))).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      server.close();
    }
  }

  #authorizeUrl({ previous, state, nonce, verifier, redirectUri }, hostId) {
    const url = new URL(`${ISSUER}/api/accounts/authorize`);
    url.search = new URLSearchParams({
      client_id: previous?.client_id ?? 'dynamic_agent_client',
      ...(previous ? {} : { agent_name_hint: 'n8n AI Router' }),
      ...(previous?.email ? { login_hint: previous.email } : {}),
      ext_agent_host_id: hostId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    return url.toString();
  }

  async #finish(query, { previous, nonce, verifier, redirectUri }) {
    if (query.has('iss') && query.get('iss') !== ISSUER) throw new Error('The sign-in response has the wrong issuer');
    if (query.has('error')) throw new Error(`Sign-in was not completed: ${query.get('error')}`);
    const issued = query.get('client_id');
    if (previous && issued && issued !== previous.client_id) throw new Error('OpenAI returned a different client ID');
    const clientId = previous?.client_id ?? issued;
    if (!clientId || clientId === 'dynamic_agent_client') throw new Error('OpenAI did not return a client ID');

    const token = await this.#token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: query.get('code') ?? '',
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: RESOURCE,
    });
    const claims = await verifyIdToken(token.id_token, { clientId, nonce, fetch: this.fetch });
    if (previous && previous.subject !== claims.sub) {
      throw new Error('This is a different ChatGPT account. Run "n8n-ai-router logout --forget" first to switch.');
    }
    const credentials = {
      issuer: ISSUER,
      subject: claims.sub,
      email: claims.email ?? null,
      client_id: clientId,
      ...this.#tokenFields(token),
    };
    if (!credentials.scopes.includes(PLAN_SCOPE)) {
      throw new Error('Permission to use your ChatGPT plan was not granted. Sign in again and allow it.');
    }
    await this.store.withLock(() => this.store.saveCredentials(credentials));
    return credentials;
  }

  #tokenFields(token, previous = {}) {
    return {
      id_token: token.id_token ?? previous.id_token,
      access_token: token.access_token,
      refresh_token: token.refresh_token ?? previous.refresh_token,
      expires_at: Date.now() + (token.expires_in ?? 3600) * 1000,
      scopes: token.scope ? token.scope.split(' ') : (previous.scopes ?? []),
    };
  }

  /** Returns a valid access token. Pass the token that got a 401 as `rejected` to replace it. */
  async accessToken(rejected) {
    const credentials = await this.store.credentials();
    if (!credentials?.access_token) throw loginRequired('Not signed in to ChatGPT.');
    if (this.#usable(credentials, rejected)) return credentials.access_token;
    this.#refreshing ??= this.#refresh(rejected).finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  #usable(credentials, rejected) {
    return credentials.access_token !== rejected && credentials.expires_at - REFRESH_EARLY_MS > Date.now();
  }

  #refresh(rejected) {
    return this.store.withLock(async () => {
      // Another process may have refreshed while this one waited for the lock.
      const current = await this.store.credentials();
      if (!current?.refresh_token) throw loginRequired('Not signed in to ChatGPT.');
      if (this.#usable(current, rejected)) return current.access_token;
      try {
        const token = await this.#token({
          grant_type: 'refresh_token',
          client_id: current.client_id,
          refresh_token: current.refresh_token,
          resource: RESOURCE,
        });
        await this.store.saveCredentials({ ...current, ...this.#tokenFields(token, current) });
        return token.access_token;
      } catch (error) {
        if (UNUSABLE_REFRESH.has(error.code)) {
          await this.store.saveCredentials(this.#identity(current));
          throw loginRequired('The ChatGPT session has ended.');
        }
        // A temporary failure must not stop requests while the old token still works.
        if (current.access_token !== rejected && current.expires_at > Date.now()) return current.access_token;
        throw new ApiError(503, `Could not renew the ChatGPT session: ${error.message}`, { code: 'refresh_failed' });
      }
    });
  }

  #identity({ issuer, subject, email, client_id }) {
    return { issuer, subject, email, client_id };
  }

  /** Ends the session. Returns whether OpenAI confirmed that the token was revoked. */
  async logout({ forget = false } = {}) {
    return this.store.withLock(async () => {
      const current = await this.store.credentials();
      if (!current) return true;
      let revoked = !current.refresh_token;
      if (current.refresh_token) {
        revoked = await this.fetch(`${ISSUER}/api/accounts/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: current.refresh_token,
            token_type_hint: 'refresh_token',
            client_id: current.client_id,
          }),
          signal: AbortSignal.timeout(15_000),
        }).then((response) => response.ok, () => false);
      }
      await this.store.saveCredentials(forget ? null : this.#identity(current));
      return revoked;
    });
  }
}
