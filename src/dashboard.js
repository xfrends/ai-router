import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { newTotpSecret, SESSION_DAYS, TOTP_SECRET } from './account.js';
import { readJson } from './body.js';
import { ApiError } from './errors.js';
import { renderSVG } from './vendor/uqr.js';

const COOKIE = 'router_session';
const MAX_BODY = 1024 * 1024;
const FILES = {
  '/app.js': 'text/javascript; charset=utf-8',
  '/style.css': 'text/css; charset=utf-8',
  '/icon.svg': 'image/svg+xml',
  '/fonts/400.woff2': 'font/woff2',
  '/fonts/500.woff2': 'font/woff2',
  '/fonts/inter-400.woff2': 'font/woff2',
  '/fonts/inter-500.woff2': 'font/woff2',
  '/fonts/inter-600.woff2': 'font/woff2',
};
const SECURITY = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const asset = (name) => readFile(new URL(`../public${name}`, import.meta.url));

/* Fields of a request body: each returns the value to use or throws. */
const text = (max, label) => (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ApiError(422, `${label} is required, at most ${max} characters`);
  return value.trim();
};
const secret = (label) => (value) => {
  if (typeof value !== 'string' || !value || value.length > 200) throw new ApiError(422, `${label} is required`);
  return value;
};
const newPassword = (value) => {
  if (secret('Password')(value).length < 12) throw new ApiError(422, 'Password must have at least 12 characters');
  return value;
};
const email = (value) => {
  const address = text(200, 'Email')(value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new ApiError(422, 'Invalid email');
  return address;
};
const totpSecret = (value) => {
  if (typeof value !== 'string' || !TOTP_SECRET.test(value)) throw new ApiError(422, 'Invalid TOTP secret');
  return value;
};
const optional = (field) => (value) => (value === undefined || value === null ? undefined : field(value));

/** Only JSON, so another site cannot post a plain form here. */
async function parse(request, fields) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new ApiError(415, 'Body must be JSON');
  const body = await readJson(request, MAX_BODY);
  if (typeof body !== 'object' || body === null) throw new ApiError(422, 'Body must be a JSON object');
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field(body[name])]));
}

const cookieOf = (request) =>
  request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

/** Traefik reports http behind a Cloudflare tunnel; Cloudflare's own header has the real scheme. */
const isHttps = (request) => request.headers['cf-visitor']?.includes('"https"') || request.headers['x-forwarded-proto'] === 'https';

/** Who is asking, for the attempt limit. Cloudflare sets its header itself; without it this is the socket. */
function clientOf(request) {
  const address = request.headers['cf-connecting-ip']?.trim() || request.socket.remoteAddress || 'unknown';
  // One IPv6 customer has a whole /64.
  return address.includes(':') && !address.includes('.') ? address.split(':').slice(0, 4).join(':') : address.slice(0, 64);
}

/** The web page and its own API under /api, which needs a sign-in there. API keys do not open it, so a leaked key cannot make more keys. */
export function createDashboard({ account, keys, upstream, credentials }) {
  const cookie = (request, value, maxAge) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(request) ? '; Secure' : ''}`;
  const signIn = (request, token) => ({ data: { ok: true }, headers: { 'set-cookie': cookie(request, token, SESSION_DAYS * 86_400) } });

  const open = {
    'GET /api/setup': () => ({ data: { needed: !account.registered } }),
    'POST /api/setup': async (request) => {
      const input = await parse(request, { email, password: newPassword });
      return signIn(request, await account.register(input));
    },
    'POST /api/session': async (request) => {
      const input = await parse(request, { email: text(200, 'Email'), password: secret('Password'), code: optional(text(20, 'Code')) });
      const token = await account.login(input, clientOf(request));
      return token ? signIn(request, token) : { data: { code_required: true } };
    },
  };

  const signedIn = {
    'DELETE /api/session': (request) => {
      account.logout(cookieOf(request));
      return { data: { ok: true }, headers: { 'set-cookie': cookie(request, '', 0) } };
    },
    'GET /api/keys': () => ({ data: keys.list() }),
    'POST /api/keys': async (request) => ({ status: 201, data: keys.create((await parse(request, { name: text(60, 'Token name') })).name) }),
    'GET /api/chatgpt': async () => {
      const saved = await credentials();
      return { data: { email: saved?.email ?? null, signed_in: Boolean(saved?.access_token) } };
    },
    'GET /api/models': async () => ({ data: await upstream.models() }),
    'GET /api/account': (request) => ({ data: account.get(cookieOf(request)) }),
    'PATCH /api/account': async (request) => {
      const input = await parse(request, { password: secret('Current password'), email: optional(email), new_password: optional(newPassword) });
      if (!input.email && !input.new_password) throw new ApiError(422, 'Provide a new email or password');
      await account.change(input, cookieOf(request));
      return { data: account.get(cookieOf(request)) };
    },
    'DELETE /api/account/sessions': (request) => {
      account.endOtherSessions(cookieOf(request));
      return { data: account.get(cookieOf(request)) };
    },
    'POST /api/account/totp/new': (request) => {
      const totp_secret = newTotpSecret();
      const issuer = encodeURIComponent('AI Router');
      const svg = renderSVG(`otpauth://totp/${issuer}:${encodeURIComponent(account.get(cookieOf(request)).email)}?secret=${totp_secret}&issuer=${issuer}`, { border: 2 });
      return { data: { totp_secret, qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` } };
    },
    'PUT /api/account/totp': async (request) => {
      await account.setTotp(await parse(request, { password: secret('Current password'), totp_secret: totpSecret, code: text(20, 'Code') }), cookieOf(request));
      return { data: account.get(cookieOf(request)) };
    },
    'DELETE /api/account/totp': async (request) => {
      await account.setTotp(await parse(request, { password: secret('Current password') }), cookieOf(request));
      return { data: account.get(cookieOf(request)) };
    },
  };

  async function answer(request, path) {
    const name = `${request.method} ${path}`;
    if (Object.hasOwn(open, name)) return open[name](request);
    if (!account.signedIn(cookieOf(request))) throw new ApiError(401, 'Sign in through the dashboard first');
    if (Object.hasOwn(signedIn, name)) return signedIn[name](request);
    const id = /^DELETE \/api\/keys\/([\w-]{1,64})$/.exec(name)?.[1];
    if (!id) throw new ApiError(404, 'Endpoint not found');
    if (!keys.remove(id)) throw new ApiError(404, 'Token not found');
    return { data: { deleted: true } };
  }

  /** The version in the URLs changes with the files, so a cache in between never mixes old and new. */
  async function page() {
    const [html, ...assets] = await Promise.all(['/index.html', '/app.js', '/style.css'].map(asset));
    const version = createHash('sha256').update(Buffer.concat(assets)).digest('hex').slice(0, 12);
    return html.toString().replace(/"\/(app\.js|style\.css)"/g, `"/$1?v=${version}"`);
  }

  /** Answers the request when it is for the dashboard, and returns whether it was. */
  return async function dashboard(request, response, path, log) {
    if (request.method === 'GET' && path === '/') {
      const html = await page();
      response.writeHead(200, { ...SECURITY, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }).end(html);
      return true;
    }
    if (request.method === 'GET' && Object.hasOwn(FILES, path)) {
      const file = await asset(path);
      const cache = path.startsWith('/fonts/') ? 'public, max-age=2592000' : 'no-cache';
      response.writeHead(200, { ...SECURITY, 'content-type': FILES[path], 'cache-control': cache }).end(file);
      return true;
    }
    if (path !== '/api' && !path.startsWith('/api/')) return false;
    let result;
    try {
      result = await answer(request, path);
    } catch (error) {
      const known = error instanceof ApiError;
      if (!known) log({ error: error.stack });
      result = { status: known ? error.status : 500, error: known ? error.message : 'Internal server error' };
    }
    const { status = 200, headers = {}, ...body } = result;
    response
      .writeHead(status, { ...SECURITY, ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      .end(JSON.stringify(body));
    return true;
  };
}
