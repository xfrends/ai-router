import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Account, totp } from '../src/account.js';
import { Auth } from '../src/auth.js';
import { createDashboard } from '../src/dashboard.js';
import { Database } from '../src/database.js';
import { Keys } from '../src/keys.js';
import { createServer } from '../src/server.js';
import { Store, defaultDir } from '../src/store.js';
import { Upstream } from '../src/upstream.js';
import { FakeOpenAI, textEvents, toolEvents } from './fake-openai.js';

let dir, store, openai, auth, database, keys, server, base, apiKey, logs;

const login = (extra, options = {}) => (options.auth ?? auth).login({ open: async (url) => void fetch(openai.approve(url, extra)).catch(() => {}) });

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'ai-router-'));
  store = new Store(path.join(dir, 'state'));
  openai = new FakeOpenAI();
  auth = new Auth(store, { fetch: openai.fetch });
  logs = [];
  ({ apiKey } = await store.config());
  database = new Database(store.dir);
  keys = new Keys(database);
  keys.syncFirst(apiKey);
  const upstream = new Upstream(auth, { fetch: openai.fetch });
  const dashboard = createDashboard({ account: new Account(database), keys, upstream, credentials: () => store.credentials() });
  server = createServer({ upstream, keys, dashboard, log: (entry) => logs.push(entry) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  server.close();
  database.close();
  await rm(dir, { recursive: true, force: true });
});

const post = (route, body, key = apiKey) =>
  fetch(`${base}${route}`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const chat = (body) => post('/v1/chat/completions', { model: 'gpt-a', messages: [{ role: 'user', content: 'hi' }], ...body });
const chunksOf = async (response) =>
  (await response.text()).split('\n\n').filter(Boolean).map((part) => part.replace(/^data: /, '')).map((data) => (data === '[DONE]' ? data : JSON.parse(data)));
const tools = ['search', 'time'].map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));

describe('sign-in', () => {
  it('registers, validates the ID token and stores owner-only credentials', async () => {
    const credentials = await login();
    assert.equal(openai.authorize.client_id, 'dynamic_agent_client');
    assert.equal(openai.authorize.agent_name_hint, 'AI Router');
    assert.match(openai.authorize.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    assert.match(openai.authorize.ext_agent_host_id, /^urn:uuid:/);
    assert.equal(credentials.client_id, 'oaiapp_1');
    const file = path.join(store.dir, 'credentials.json');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).email, 'a@example.com');
  });

  it('reuses the client and host IDs, and refuses another account', async () => {
    await login();
    const host = openai.authorize.ext_agent_host_id;
    await login();
    assert.equal(openai.authorize.client_id, 'oaiapp_1');
    assert.equal(openai.authorize.agent_name_hint, undefined);
    assert.equal(openai.authorize.ext_agent_host_id, host);
    openai.subject = 'user-2';
    await assert.rejects(login(), /different ChatGPT account/);
    await auth.logout({ forget: true });
    assert.equal((await login()).subject, 'user-2');
  });

  it('rejects a wrong nonce, audience, expiry, signature, denial and missing plan scope', async () => {
    for (const [claims, message] of [
      [{ nonce: 'x' }, /nonce/],
      [{ aud: 'other' }, /another client/],
      [{ exp: 1 }, /expired/],
      [{ iss: 'https://evil.example' }, /issuer/],
    ]) {
      openai.claims = claims;
      await assert.rejects(login(), message);
    }
    openai.claims = {};
    const original = openai.idToken;
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    openai.idToken = (claims) => original.call(openai, claims, other);
    await assert.rejects(login(), /signature/);
    openai.idToken = original;
    await assert.rejects(login({ error: 'access_denied' }), /access_denied/);
    openai.scope = 'openid email';
    await assert.rejects(login(), /not granted/);
    assert.equal(await store.credentials(), null);
  });

  it('signs in on a server by pasting the final address', async () => {
    let url;
    const open = (value) => void (url = value);
    const credentials = await auth.login({ open, paste: () => `  ${openai.approve(url)}\n` });
    assert.equal(credentials.subject, 'user-1');
    await assert.rejects(auth.login({ open, paste: () => 'hello' }), /not a web address/);
    await assert.rejects(auth.login({ open, paste: () => openai.approve(url, { state: 'old' }) }), /does not belong/);
  });

  it('ignores callbacks with a wrong state', async () => {
    const credentials = await auth.login({
      open: async (url) => {
        const good = openai.approve(url);
        assert.equal((await fetch(good.replace(/state=[^&]+/, 'state=wrong'))).status, 404);
        fetch(good).catch(() => {});
      },
    });
    assert.equal(credentials.subject, 'user-1');
  });
});

describe('sessions', () => {
  const expire = async () => store.saveCredentials({ ...(await store.credentials()), expires_at: Date.now() - 1 });

  it('refreshes once for parallel requests, even across processes', async () => {
    await login();
    await expire();
    const second = new Auth(new Store(store.dir), { fetch: openai.fetch });
    const tokens = await Promise.all([auth, auth, second, second].map((instance) => instance.accessToken()));
    assert.equal(openai.refreshes, 1);
    assert.equal(new Set(tokens).size, 1);
  });

  it('replaces a token that OpenAI rejects, then retries only once', async () => {
    await login();
    openai.valid.clear();
    openai.events = textEvents('ok');
    assert.equal((await chat()).status, 200);
    assert.equal(openai.refreshes, 1);
  });

  it('keeps credentials after a temporary failure and clears them after a final one', async () => {
    await login();
    await expire();
    openai.refreshFailure = { status: 500, body: {} };
    assert.equal((await chat()).status, 503);
    assert.ok((await store.credentials()).refresh_token);
    openai.refreshFailure = { status: 400, body: { error: 'invalid_grant' } };
    const response = await chat();
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'login_required');
    const left = await store.credentials();
    assert.equal(left.refresh_token, undefined);
    assert.equal(left.client_id, 'oaiapp_1');
  });

  it('revokes the session on logout', async () => {
    const { refresh_token } = await login();
    assert.equal(await auth.logout(), true);
    assert.equal(openai.revoked, refresh_token);
    await assert.rejects(auth.accessToken(), /Not signed in/);
  });
});

describe('API', () => {
  beforeEach(() => login());

  it('requires the key on every route except health', async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await post('/v1/chat/completions', {}, 'wrong')).status, 401);
    assert.equal(openai.requests.length, 0);
  });

  it('lists only models meant for display', async () => {
    const body = await (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${apiKey}` } })).json();
    assert.deepEqual(body.data.map((model) => model.id), ['gpt-a']);
  });

  it('answers a normal chat and reports ignored settings', async () => {
    openai.events = textEvents('Halo ', 'dunia 👋');
    const response = await chat({ messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }], temperature: 0.7, max_tokens: 9 });
    assert.equal(response.headers.get('x-router-ignored'), 'temperature,max_tokens');
    const body = await response.json();
    assert.equal(body.choices[0].message.content, 'Halo dunia 👋');
    assert.equal(body.choices[0].finish_reason, 'stop');
    assert.deepEqual([body.usage.prompt_tokens, body.usage.completion_tokens, body.usage.total_tokens], [10, 5, 15]);
    assert.equal(openai.requests[0].input[0].role, 'developer');
  });

  it('streams text with usage', async () => {
    openai.events = textEvents('Halo ', 'dunia 👋');
    const chunks = await chunksOf(await chat({ stream: true, stream_options: { include_usage: true } }));
    assert.equal(chunks.at(-1), '[DONE]');
    assert.equal(chunks.at(-2).usage.total_tokens, 15);
    assert.equal(chunks.at(-3).choices[0].finish_reason, 'stop');
    assert.equal(chunks.slice(0, -2).map((chunk) => chunk.choices[0].delta.content ?? '').join(''), 'Halo dunia 👋');
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  });

  it('streams parallel tool calls', async () => {
    openai.events = toolEvents();
    const chunks = (await chunksOf(await chat({ stream: true, tools }))).slice(0, -1);
    const calls = [];
    for (const { choices: [{ delta }] } of chunks) {
      for (const call of delta.tool_calls ?? []) {
        calls[call.index] ??= { id: call.id, name: call.function.name, args: '' };
        calls[call.index].args += call.function.arguments;
      }
    }
    assert.deepEqual(calls, [{ id: 'call_1', name: 'search', args: '{"q":"n8n"}' }, { id: 'call_2', name: 'time', args: '{}' }]);
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  });

  it('completes a tool round trip', async () => {
    openai.events = toolEvents();
    const { choices: [{ message, finish_reason }] } = await (await chat({ tools })).json();
    assert.equal(finish_reason, 'tool_calls');
    assert.equal(message.content, null);
    openai.events = textEvents('done');
    await chat({ tools, messages: [{ role: 'user', content: 'hi' }, message, { role: 'tool', tool_call_id: 'call_1', content: 'result' }] });
    const { input } = openai.requests[1];
    assert.deepEqual(input[1], { type: 'function_call', call_id: 'call_1', namespace: 'client', name: 'search', arguments: '{"q":"n8n"}' });
    assert.deepEqual(input[3], { type: 'function_call_output', call_id: 'call_1', output: 'result' });
  });

  it('converts a forced tool, images, JSON schema and effort', async () => {
    openai.events = textEvents('{}');
    await chat({
      tools,
      tool_choice: { type: 'function', function: { name: 'time' } },
      reasoning_effort: 'low',
      response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' }, strict: true } },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }],
    });
    const [request] = openai.requests;
    assert.deepEqual(request.tools[0].tools.map((tool) => tool.name), ['time']);
    assert.equal(request.tool_choice, 'required');
    assert.deepEqual(request.reasoning, { effort: 'low' });
    assert.deepEqual(request.text.format, { type: 'json_schema', name: 'x', schema: { type: 'object' }, strict: true });
    assert.deepEqual(request.input[0].content[1], { type: 'input_image', image_url: 'data:image/png;base64,AA', detail: 'auto' });
  });

  it('serves the Responses API without exposing the namespace', async () => {
    openai.events = toolEvents();
    const body = { model: 'gpt-a', input: 'hi', temperature: 1, tools: [{ type: 'function', name: 'search', parameters: {} }] };
    const json = await (await post('/v1/responses', body)).json();
    assert.deepEqual(json.output.map((item) => [item.name, item.namespace]), [['search', undefined], ['time', undefined]]);
    const text = await (await post('/v1/responses', { ...body, stream: true })).text();
    assert.match(text, /event: response\.completed\ndata: /);
    assert.doesNotMatch(text, /"namespace":"client"/);
    assert.equal((await post('/v1/responses', { ...body, previous_response_id: 'r0' })).status, 400);
  });

  it('passes on limits as 429, before and inside a stream', async () => {
    const error = { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' };
    openai.httpError = { status: 429, body: { error }, headers: { 'retry-after': '30' } };
    let response = await chat({ stream: true });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '30');
    openai.httpError = null;
    openai.events = [textEvents()[0], { type: 'response.failed', response: { status: 'failed', error } }];
    for (const stream of [true, false]) {
      response = await chat({ stream });
      assert.equal(response.status, 429);
      assert.match((await response.json()).error.message, /settings\/usage/);
    }
  });

  it('reports a stream that breaks halfway instead of pretending it finished', async () => {
    openai.events = textEvents('half').slice(0, 2);
    assert.equal((await chat()).status, 502);
    const chunks = await chunksOf(await chat({ stream: true }));
    assert.equal(chunks.at(-1).error.code, 'stream_interrupted');
  });

  it('marks truncated output as length', async () => {
    openai.events = [...textEvents('cut').slice(0, 3), { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } }];
    assert.equal((await (await chat()).json()).choices[0].finish_reason, 'length');
  });

  it('answers bad requests in the OpenAI error format', async () => {
    for (const body of ['{', { model: 'gpt-a' }, { messages: [] }, { model: 'a', messages: [{ role: 'x' }] }, 'null', { model: 'a', messages: [null] }]) {
      const response = await post('/v1/chat/completions', body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.ok((await response.json()).error.message);
    }
    assert.equal((await post('/v1/embeddings', {})).status, 404);
  });

  it('logs no prompts, answers or keys', async () => {
    openai.events = textEvents('secret answer');
    await (await chat({ messages: [{ role: 'user', content: 'secret prompt' }] })).text();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const text = JSON.stringify(logs);
    assert.match(text, /chat\/completions/);
    assert.doesNotMatch(text, /secret|sk-router|at-/);
  });
});

describe('dashboard', () => {
  const owner = { email: 'Me@Example.com', password: 'a long password' };
  let cookie;
  const call = async (method, route, body, headers = {}) => {
    const response = await fetch(`${base}/api${route}`, {
      method,
      headers: { cookie: cookie ?? '', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body),
    });
    const set = response.headers.get('set-cookie');
    return { status: response.status, set, session: set?.split(';')[0], ...(await response.json()) };
  };
  const register = async () => {
    cookie = (await call('POST', '/setup', owner)).session;
  };
  beforeEach(() => {
    cookie = undefined;
  });

  it('serves the page and its files, and keeps everything else behind a key', async () => {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    for (const [, file] of (await page.text()).matchAll(/(?:src|href)="(\/[^"#]+)"/g)) assert.equal((await fetch(base + file)).status, 200, file);
    for (const path of ['/v1/models', '/../package.json', '/index.html']) assert.equal((await fetch(base + path)).status, 401, path);
  });

  it('lets the first visitor register, once', async () => {
    assert.deepEqual((await call('GET', '/setup')).data, { needed: true });
    assert.equal((await call('POST', '/setup', { ...owner, password: 'short' })).status, 422);
    const made = await call('POST', '/setup', owner, { 'cf-visitor': '{"scheme":"https"}' });
    assert.match(made.set, /HttpOnly; SameSite=Strict; Max-Age=604800; Secure$/);
    assert.deepEqual((await call('GET', '/setup')).data, { needed: false });
    assert.equal((await call('POST', '/setup', owner)).status, 409);
  });

  it('needs a session: an API key does not open it', async () => {
    await register();
    const session = cookie;
    cookie = undefined;
    for (const [method, route] of [['GET', '/keys'], ['POST', '/keys'], ['DELETE', '/keys/first'], ['GET', '/account'], ['GET', '/models'], ['GET', '/other']]) {
      assert.equal((await call(method, route, undefined, { authorization: `Bearer ${apiKey}` })).status, 401, `${method} ${route}`);
    }
    cookie = session;
    assert.equal((await call('GET', '/other')).status, 404);
    assert.equal((await call('POST', '/keys', { name: 'x' }, { 'content-type': 'text/plain' })).status, 415);
    await call('DELETE', '/session');
    assert.equal((await call('GET', '/keys')).status, 401);
  });

  it('lists the existing key first, and makes and revokes others', async () => {
    await login();
    await register();
    const made = await call('POST', '/keys', { name: 'website' });
    assert.equal(made.status, 201);
    assert.match(made.data.key, /^sk-router-/);
    assert.equal((await call('POST', '/keys', { name: 'Website' })).status, 409);

    const { data } = await call('GET', '/keys');
    assert.deepEqual(data.map(({ name, first }) => [name, first]), [['First token', true], ['website', false]]);
    assert.equal(data[0].hint, `sk-router-…${apiKey.slice(-4)}`);
    assert.ok(!JSON.stringify(data).includes(made.data.key));
    assert.ok(!(await readFile(path.join(store.dir, 'dashboard.db'))).includes(made.data.key));
    assert.equal((await stat(path.join(store.dir, 'dashboard.db'))).mode & 0o777, 0o600);

    const status = async (key) => (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` } })).status;
    assert.equal(await status(made.data.key), 200);
    assert.equal(await status(apiKey), 200);
    assert.ok((await call('GET', '/keys')).data[1].last_used_at);
    assert.equal((await call('DELETE', `/keys/${made.data.id}`)).status, 200);
    assert.equal((await call('DELETE', `/keys/${made.data.id}`)).status, 404);
    assert.equal(await status(made.data.key), 401);
    assert.equal(await status(apiKey), 200);
  });

  it('keeps a revoked first key revoked after a restart, until it is rotated', async () => {
    keys.remove('first');
    keys.syncFirst(apiKey);
    assert.equal(keys.valid(apiKey), false);
    const rotated = await store.rotateApiKey();
    keys.syncFirst(rotated);
    assert.equal(keys.valid(rotated), true);
    keys.syncFirst(await store.rotateApiKey());
    assert.equal(keys.valid(rotated), false);
    assert.equal(keys.list().length, 1);
  });

  it('signs in with email, password and TOTP, and limits guesses', async () => {
    await register();
    const { data } = await call('POST', '/account/totp/new');
    assert.match(data.qr, /^data:image\/svg\+xml;base64,/);
    const step = Math.floor(Date.now() / 30_000);
    const enable = { password: owner.password, totp_secret: data.totp_secret };
    assert.equal((await call('PUT', '/account/totp', { ...enable, password: 'wrong', code: totp(data.totp_secret, step) })).status, 422);
    assert.deepEqual((await call('PUT', '/account/totp', { ...enable, code: totp(data.totp_secret, step) })).data, { email: 'me@example.com', totp: true, other_sessions: 0 });

    assert.deepEqual((await call('POST', '/session', owner)).data, { code_required: true });
    assert.equal((await call('POST', '/session', { ...owner, code: totp(data.totp_secret, step) })).status, 401, 'a code works once');
    const signedIn = await call('POST', '/session', { ...owner, code: totp(data.totp_secret, step + 1) });
    assert.ok(signedIn.session);
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await call('POST', '/session', { ...owner, password: 'wrong' })).status, 401);
    assert.equal((await call('POST', '/session', owner)).status, 429);
  });

  it('ends other sessions when the password changes', async () => {
    await register();
    const other = (await call('POST', '/session', owner)).session;
    assert.equal((await call('PATCH', '/account', { password: owner.password, new_password: 'another long password' })).status, 200);
    assert.equal((await call('GET', '/account')).status, 200);
    cookie = other;
    assert.equal((await call('GET', '/account')).status, 401);
    assert.equal((await call('POST', '/session', owner)).status, 401);
  });

  it('replaces the authenticator, and counts and ends other sessions', async () => {
    await register();
    const other = (await call('POST', '/session', owner)).session;
    assert.equal((await call('GET', '/account')).data.other_sessions, 1);
    assert.equal((await call('DELETE', '/account/sessions')).data.other_sessions, 0);
    const mine = cookie;
    cookie = other;
    assert.equal((await call('GET', '/account')).status, 401);
    cookie = mine;
    assert.equal((await call('DELETE', '/account/totp', { password: owner.password })).status, 409);
    for (let round = 0; round < 2; round += 1) {
      const { totp_secret } = (await call('POST', '/account/totp/new')).data;
      assert.equal((await call('PUT', '/account/totp', { password: owner.password, totp_secret, code: totp(totp_secret) })).status, 200);
      assert.equal(database.account().totpSecret, totp_secret);
    }
    assert.equal((await call('DELETE', '/account/totp', { password: owner.password })).data.totp, false);
  });

  it('shows the ChatGPT account without its tokens', async () => {
    await register();
    assert.deepEqual((await call('GET', '/chatgpt')).data, { email: null, signed_in: false });
    await login();
    assert.deepEqual((await call('GET', '/chatgpt')).data, { email: 'a@example.com', signed_in: true });
    assert.ok((await call('GET', '/models')).data.length);
  });
});

it('keeps the data folder of installs made before the rename', async () => {
  const [now, old] = ['ai-router', 'n8n-ai-router'].map((name) => path.join(dir, '.config', name));
  assert.equal(defaultDir({}, dir), now);
  await mkdir(old, { recursive: true });
  assert.equal(defaultDir({}, dir), old);
  await mkdir(now);
  assert.equal(defaultDir({}, dir), now);
  assert.equal(defaultDir({ N8N_AI_ROUTER_HOME: '/data' }, dir), '/data');
  assert.equal(defaultDir({ N8N_AI_ROUTER_HOME: '/data', AI_ROUTER_HOME: '/new' }, dir), '/new');
});
