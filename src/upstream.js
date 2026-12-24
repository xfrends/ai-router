import { ApiError, fromUpstream } from './errors.js';

const MODELS_TTL_MS = 5 * 60_000;

/** Calls the public OpenAI API with the signed-in ChatGPT account. */
export class Upstream {
  #models = null;

  constructor(auth, { fetch = globalThis.fetch, baseUrl = 'https://api.openai.com/v1' } = {}) {
    this.auth = auth;
    this.fetch = fetch;
    this.baseUrl = baseUrl;
  }

  async #request(path, init, retry = true) {
    const token = await this.auth.accessToken(init.rejected);
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method: init.method,
        body: init.body,
        signal: init.signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new ApiError(502, `Cannot reach OpenAI: ${error.cause?.code ?? error.message}`, { code: 'upstream_unreachable' });
    }
    if (response.ok) return response;
    if (response.status === 401 && retry) {
      await response.body?.cancel();
      return this.#request(path, { ...init, rejected: token }, false);
    }

    const text = await response.text();
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {}
    const detail = typeof body.detail === 'string' ? body.detail : undefined;
    const error = fromUpstream(body.error ?? { message: detail ?? `OpenAI answered with HTTP ${response.status}` }, response.status);
    for (const name of ['retry-after', 'x-request-id']) {
      if (response.headers.get(name)) error.headers[name] = response.headers.get(name);
    }
    throw error;
  }

  async respond(request, signal) {
    return (await this.#request('/responses', { method: 'POST', body: JSON.stringify(request), signal })).body;
  }

  /** Model IDs meant for display, in the order OpenAI returns them. */
  async models() {
    if (this.#models && Date.now() - this.#models.at < MODELS_TTL_MS) return this.#models.ids;
    const response = await this.#request('/models', { method: 'GET', signal: AbortSignal.timeout(30_000) });
    const { models = [] } = await response.json();
    const ids = models.filter((model) => model.visibility === 'list').map((model) => model.slug);
    this.#models = { ids, at: Date.now() };
    return ids;
  }
}
