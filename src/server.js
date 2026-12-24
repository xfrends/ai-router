import http from 'node:http';
import { safeEqual } from './auth.js';
import { collectResponse, fromChat, fromResponses, toChat, toChatChunks, untilDone, unwrapEvent } from './convert.js';
import { ApiError } from './errors.js';
import { readEvents } from './sse.js';

const MAX_BODY = 50 * 1024 * 1024;
const PREAMBLE = new Set(['response.created', 'response.in_progress', 'response.queued', 'keepalive']);

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(413, 'The request body is larger than 50 MB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'The request body is not valid JSON');
  }
}

/** Waits for the first real event, so that early failures still get a proper HTTP status. */
async function primed(events) {
  const iterator = events[Symbol.asyncIterator]();
  const held = [];
  let next;
  do {
    next = await iterator.next();
    if (!next.done) held.push(next.value);
  } while (!next.done && PREAMBLE.has(next.value.type));
  return (async function* () {
    yield* held;
    if (!next.done) yield* { [Symbol.asyncIterator]: () => iterator };
  })();
}

async function* map(events, convert) {
  for await (const event of events) yield convert(event);
}

async function streamTo(response, headers, chunks, { format, done }) {
  response.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  });
  const write = async (text) => {
    if (!response.write(text) && !response.destroyed) {
      await new Promise((resolve) => {
        const finish = () => {
          response.off('drain', finish).off('close', finish);
          resolve();
        };
        response.on('drain', finish).on('close', finish);
      });
    }
  };
  try {
    for await (const chunk of chunks) await write(format(chunk));
    if (done) await write(done);
  } catch (error) {
    if (!response.destroyed) {
      const known = error instanceof ApiError ? error : new ApiError(502, 'The upstream stream was interrupted');
      await write(format({ type: 'error', ...known.toJSON() }));
    }
  }
  response.end();
}

export function createServer({ upstream, apiKey, log = () => {} }) {
  const routes = {
    'GET /v1/models': async (_request, response) => {
      const ids = await upstream.models();
      json(response, 200, {
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' })),
      });
    },

    'POST /v1/chat/completions': async (request, response, context) => {
      const body = await readJson(request);
      context.model = body?.model;
      const { request: converted, ignored } = fromChat(body);
      const headers = ignored.length ? { 'x-router-ignored': ignored.join(',') } : {};
      const events = untilDone(readEvents(await upstream.respond(converted, context.signal)));
      if (!body.stream) return json(response, 200, toChat(await collectResponse(events), body), headers);
      const chunks = toChatChunks(await primed(events), {
        model: body.model,
        includeUsage: body.stream_options?.include_usage === true,
      });
      await streamTo(response, headers, chunks, {
        format: (chunk) => `data: ${JSON.stringify(chunk.type === 'error' ? { error: chunk.error } : chunk)}\n\n`,
        done: 'data: [DONE]\n\n',
      });
    },

    'POST /v1/responses': async (request, response, context) => {
      const body = await readJson(request);
      context.model = body?.model;
      const { request: converted, ignored } = fromResponses(body);
      const headers = ignored.length ? { 'x-router-ignored': ignored.join(',') } : {};
      const events = map(untilDone(readEvents(await upstream.respond(converted, context.signal))), unwrapEvent);
      if (!body.stream) return json(response, 200, await collectResponse(events), headers);
      await streamTo(response, headers, await primed(events), {
        format: (event) =>
          `event: ${event.type}\ndata: ${JSON.stringify(event.type === 'error' && event.error ? { type: 'error', ...event.error } : event)}\n\n`,
      });
    },
  };

  function json(response, status, body, headers = {}) {
    response.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  }

  return http.createServer(async (request, response) => {
    const started = Date.now();
    const abort = new AbortController();
    const context = { signal: abort.signal, model: undefined };
    const path = request.url.split('?')[0].replace(/\/+$/, '') || '/';
    response.on('close', () => {
      if (!response.writableFinished) abort.abort();
      log({ method: request.method, path, status: response.statusCode, ms: Date.now() - started, model: context.model });
    });

    try {
      if (request.method === 'GET' && path === '/health') return json(response, 200, { status: 'ok' });
      const given = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
      if (!safeEqual(given, apiKey)) {
        throw new ApiError(401, 'Invalid API key', { code: 'invalid_api_key', type: 'authentication_error' });
      }
      const route = routes[`${request.method} ${path}`];
      if (!route) throw new ApiError(404, `Not supported by this router: ${request.method} ${path}`);
      await route(request, response, context);
    } catch (error) {
      if (abort.signal.aborted || response.headersSent) return response.destroy();
      const known = error instanceof ApiError ? error : new ApiError(500, 'Internal router error');
      if (known !== error) log({ error: error.stack });
      json(response, known.status, known, known.headers);
    }
  });
}
