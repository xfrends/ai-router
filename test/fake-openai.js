import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FORBIDDEN = ['temperature', 'top_p', 'max_output_tokens', 'metadata', 'user', 'truncation', 'previous_response_id', 'max_tokens', 'messages'];

/** Imitates OpenAI's sign-in and Responses endpoints, including the documented plan-usage limits. */
export class FakeOpenAI {
  events = [];
  requests = [];
  refreshes = 0;
  valid = new Set();
  refreshToken = null;
  subject = 'user-1';
  scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

  idToken(claims, key = privateKey) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const text = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
    return `${text}.${sign('RSA-SHA256', Buffer.from(text), key).toString('base64url')}`;
  }

  /** Acts as the browser: "approves" the request and returns the callback URL. */
  approve(url, extra = {}) {
    this.authorize = Object.fromEntries(new URL(url).searchParams);
    const query = new URLSearchParams({ code: 'code-1', state: this.authorize.state, client_id: 'oaiapp_1', ...extra });
    return `${this.authorize.redirect_uri}?${query}`;
  }

  #tokens(extra = {}) {
    const access_token = `at-${randomUUID()}`;
    this.valid = new Set([access_token]);
    this.refreshToken = `rt-${randomUUID()}`;
    return { access_token, refresh_token: this.refreshToken, token_type: 'Bearer', expires_in: 3600, scope: this.scope, ...extra };
  }

  fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const json = (body, status = 200, headers) => new Response(JSON.stringify(body), { status, headers });

    if (pathname === '/.well-known/jwks.json') {
      return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] });
    }
    if (pathname === '/api/accounts/oauth/revoke') {
      this.revoked = init.body.get('token');
      return new Response('');
    }
    if (pathname === '/api/accounts/oauth/token') {
      const form = Object.fromEntries(init.body);
      if (form.client_id !== 'oaiapp_1' || form.resource !== 'https://api.openai.com/v1') return json({ error: 'invalid_client' }, 401);
      if (form.grant_type === 'authorization_code') {
        const challenge = createHash('sha256').update(form.code_verifier).digest('base64url');
        if (challenge !== this.authorize.code_challenge || form.redirect_uri !== this.authorize.redirect_uri) return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: 'https://auth.openai.com', aud: 'oaiapp_1', sub: this.subject, email: 'a@example.com', iat: now, exp: now + 600, nonce: this.authorize.nonce };
        return json(this.#tokens({ id_token: this.idToken({ ...claims, ...this.claims }) }));
      }
      this.refreshes += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (this.refreshFailure) return json(this.refreshFailure.body, this.refreshFailure.status);
      if (form.refresh_token !== this.refreshToken) return json({ error: { code: 'refresh_token_reused' } }, 401);
      return json(this.#tokens());
    }

    if (!this.valid.has(init.headers.authorization?.slice(7))) return json({ detail: 'Unauthorized' }, 401);
    if (pathname === '/v1/models') {
      return json({ models: [{ slug: 'gpt-a', visibility: 'list' }, { slug: 'gpt-hidden', visibility: 'hide' }] });
    }

    const body = JSON.parse(init.body);
    this.requests.push(body);
    const reject = (message, param) => json({ error: { message, code: 'subscription_sharing_unsupported_capability', param } }, 400);
    for (const name of FORBIDDEN) if (name in body) return reject(`Unsupported: ${name}`, name);
    if (body.store !== false || body.stream !== true || !Array.isArray(body.input)) return reject('Bad store, stream or input');
    if (body.input.some((item) => item.role === 'system')) return reject('System messages are not allowed', 'input');
    if (body.tools?.some((tool) => tool.type === 'function')) return reject('Use namespaces', 'tools');
    if (this.httpError) return json(this.httpError.body, this.httpError.status, this.httpError.headers);

    const text = this.events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
    const bytes = new TextEncoder().encode(text);
    // Tiny chunks split events and multi-byte characters.
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }));
  };
}

const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } };

export const textEvents = (...deltas) => [
  { type: 'response.created', response: { id: 'r1', object: 'response', status: 'in_progress', output: [] } },
  ...deltas.map((delta) => ({ type: 'response.output_text.delta', output_index: 0, delta })),
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: deltas.join('') }] } },
  { type: 'response.completed', response: { id: 'r1', object: 'response', status: 'completed', output: [], usage } },
];

export const toolEvents = () => {
  const call = (id, name, args) => ({ type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, namespace: 'client', name, arguments: args });
  return [
    { type: 'response.created', response: { id: 'r1', object: 'response', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 1, item: call(1, 'search', '') },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"n8n"}' },
    { type: 'response.output_item.done', output_index: 1, item: call(1, 'search', '{"q":"n8n"}') },
    { type: 'response.output_item.added', output_index: 2, item: call(2, 'time', '') },
    { type: 'response.output_item.done', output_index: 2, item: call(2, 'time', '{}') },
    { type: 'response.completed', response: { id: 'r1', object: 'response', status: 'completed', output: [], usage } },
  ];
};
