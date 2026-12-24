import { randomUUID } from 'node:crypto';
import { ApiError, fromUpstream } from './errors.js';

/** Plan usage accepts functions only inside a namespace, so plain ones are wrapped in this one. */
const NAMESPACE = 'client';

// https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
const UNSUPPORTED = [
  'background', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent',
  'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user',
];
const IGNORED_CHAT = [
  ...UNSUPPORTED, 'frequency_penalty', 'logit_bias', 'logprobs', 'max_completion_tokens', 'max_tokens',
  'presence_penalty', 'seed', 'stop',
];

const bad = (message, param) => new ApiError(400, message, { param });
const present = (body, names) => names.filter((name) => body[name] !== undefined && body[name] !== null);

function inputPart(part) {
  switch (part?.type) {
    case 'text':
      return { type: 'input_text', text: part.text ?? '' };
    case 'image_url': {
      const image = typeof part.image_url === 'string' ? { url: part.image_url } : (part.image_url ?? {});
      return { type: 'input_image', image_url: image.url, detail: image.detail ?? 'auto' };
    }
    case 'file':
      return { type: 'input_file', filename: part.file?.filename, file_data: part.file?.file_data };
    default:
      throw bad(`Unsupported content type: ${part?.type}`, 'messages');
  }
}

const inputContent = (content) =>
  Array.isArray(content) ? content.map(inputPart) : [{ type: 'input_text', text: content ?? '' }];

const plainText = (content) =>
  Array.isArray(content) ? content.map((part) => part.text ?? part.refusal ?? '').join('') : (content ?? '');

function convertMessage(message) {
  switch (message?.role) {
    case 'system':
    case 'developer':
      return [{ type: 'message', role: 'developer', content: inputContent(message.content) }];
    case 'user':
      return [{ type: 'message', role: 'user', content: inputContent(message.content) }];
    case 'assistant': {
      const text = plainText(message.content) || message.refusal || '';
      return [
        ...(text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : []),
        ...(message.tool_calls ?? []).map((call) => ({
          type: 'function_call',
          call_id: call.id,
          namespace: NAMESPACE,
          name: call.function?.name,
          arguments: call.function?.arguments || '{}',
        })),
      ];
    }
    case 'tool':
      return [
        {
          type: 'function_call_output',
          call_id: message.tool_call_id,
          output: Array.isArray(message.content) ? inputContent(message.content) : String(message.content ?? ''),
        },
      ];
    default:
      throw bad(`Unsupported message role: ${message?.role}`, 'messages');
  }
}

/** Wraps plain functions and, for a forced function, offers only that one. */
function wrapTools(tools, choice) {
  const forced = choice?.type === 'function' ? (choice.function?.name ?? choice.name) : null;
  const isFunction = (tool) => tool.type === 'function' || tool.type === 'custom';
  const functions = tools.filter((tool) => isFunction(tool) && (!forced || tool.name === forced));
  if (forced && functions.length === 0) throw bad(`Unknown function in tool_choice: ${forced}`, 'tool_choice');
  const others = forced ? [] : tools.filter((tool) => !isFunction(tool));
  return {
    tools: [
      ...(functions.length
        ? [{ type: 'namespace', name: NAMESPACE, description: 'Functions provided by the application.', tools: functions }]
        : []),
      ...others,
    ],
    choice: forced ? 'required' : choice,
  };
}

function textOptions({ response_format: format, verbosity }) {
  const text = {};
  if (format?.type === 'json_schema') text.format = { type: 'json_schema', ...format.json_schema };
  else if (format?.type === 'json_object') text.format = { type: 'json_object' };
  if (verbosity) text.verbosity = verbosity;
  return Object.keys(text).length ? { text } : {};
}

/** Converts a Chat Completions body. Returns the Responses body and the names of ignored fields. */
export function fromChat(body) {
  if (typeof body?.model !== 'string' || !body.model) throw bad('model is required', 'model');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw bad('messages must be a non-empty array', 'messages');
  if ((body.n ?? 1) !== 1) throw bad('Only n=1 is supported', 'n');
  if (body.functions || body.function_call) throw bad('Use tools and tool_choice instead of functions', 'functions');

  const functions = (body.tools ?? []).map((tool) => {
    if (tool?.type !== 'function' || !tool.function?.name) throw bad('Only function tools are supported', 'tools');
    const { name, description, parameters, strict } = tool.function;
    return {
      type: 'function',
      name,
      ...(description ? { description } : {}),
      parameters: parameters ?? { type: 'object', properties: {} },
      strict: strict ?? false,
    };
  });
  const { tools, choice } = wrapTools(functions, body.tool_choice);

  return {
    ignored: present(body, IGNORED_CHAT),
    request: {
      model: body.model,
      input: body.messages.flatMap(convertMessage),
      ...(tools.length ? { tools, tool_choice: choice ?? 'auto' } : {}),
      ...(tools.length && body.parallel_tool_calls !== undefined ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
      ...(body.reasoning_effort ? { reasoning: { effort: body.reasoning_effort } } : {}),
      ...textOptions(body),
      ...(body.prompt_cache_key ? { prompt_cache_key: body.prompt_cache_key } : {}),
      store: false,
      stream: true,
    },
  };
}

/** Adapts a Responses body to what plan usage accepts. */
export function fromResponses(body) {
  if (typeof body?.model !== 'string' || !body.model) throw bad('model is required', 'model');
  for (const name of ['previous_response_id', 'conversation', 'prompt']) {
    if (body[name]) throw bad(`${name} is not supported. Send the full history in input instead.`, name);
  }
  const ignored = present(body, UNSUPPORTED);
  const request = { ...body, store: false, stream: true };
  for (const name of [...UNSUPPORTED, 'previous_response_id', 'conversation', 'prompt', 'tools', 'tool_choice']) {
    delete request[name];
  }

  const names = new Set((body.tools ?? []).filter((tool) => tool.type === 'function' || tool.type === 'custom').map((tool) => tool.name));
  const { tools, choice } = wrapTools(body.tools ?? [], body.tool_choice);
  if (tools.length) Object.assign(request, { tools, ...(choice !== undefined && choice !== null ? { tool_choice: choice } : {}) });

  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : (body.input ?? []);
  if (!Array.isArray(input)) throw bad('input must be a string or an array', 'input');
  request.input = input.map((item) => {
    if (item?.role === 'system') return { ...item, role: 'developer' };
    if (['function_call', 'custom_tool_call'].includes(item?.type) && !item.namespace && names.has(item.name)) {
      return { ...item, namespace: NAMESPACE };
    }
    return item;
  });
  return { request, ignored };
}

/** Removes the namespace this router added, so clients see the function names they sent. */
export function unwrapEvent(event) {
  const clean = (item) => {
    if (item?.namespace !== NAMESPACE) return item;
    const { namespace, ...rest } = item;
    return rest;
  };
  const result = { ...event };
  if (event.item) result.item = clean(event.item);
  if (event.namespace === NAMESPACE) delete result.namespace;
  if (event.response) {
    result.response = { ...event.response };
    if (event.response.output) result.response.output = event.response.output.map(clean);
    if (event.response.tools) {
      result.response.tools = event.response.tools.flatMap((tool) =>
        tool.type === 'namespace' && tool.name === NAMESPACE ? tool.tools : [tool],
      );
    }
  }
  return result;
}

const failureOf = (event) => {
  if (event.type === 'response.failed') return fromUpstream(event.response?.error);
  if (event.type === 'error') return fromUpstream(event.error ?? event);
  return null;
};

/** Yields events until a terminal one. Throws if the response fails or the stream is cut off. */
export async function* untilDone(events) {
  for await (const event of events) {
    const failure = failureOf(event);
    if (failure) throw failure;
    yield event;
    if (event.type === 'response.completed' || event.type === 'response.incomplete') return;
  }
  throw new ApiError(502, 'The upstream stream ended early', { code: 'stream_interrupted' });
}

/** Collects a stream into the final Response object. */
export async function collectResponse(events) {
  const items = [];
  let response;
  for await (const event of events) {
    if (event.type === 'response.output_item.done') items[event.output_index] = event.item;
    if (event.response) response = event.response;
  }
  return response.output?.length ? response : { ...response, output: items.filter(Boolean) };
}

const usageOf = (usage) =>
  usage && {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens ?? 0 },
    completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.reasoning_tokens ?? 0 },
  };

function finishReason(response, hasToolCalls) {
  if (response.status === 'incomplete') {
    return response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
  }
  return hasToolCalls ? 'tool_calls' : 'stop';
}

/** Yields Chat Completions chunks for a Responses event stream. */
export async function* toChatChunks(events, { model, includeUsage = false }) {
  const base = { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
  const chunk = (delta, finish = null) => ({
    ...base,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    ...(includeUsage ? { usage: null } : {}),
  });
  const calls = new Map();
  let started = false;
  const start = () => (started ? {} : ((started = true), { role: 'assistant' }));

  for await (const event of events) {
    switch (event.type) {
      case 'response.output_text.delta':
        yield chunk({ ...start(), content: event.delta });
        break;
      case 'response.refusal.delta':
        yield chunk({ ...start(), refusal: event.delta });
        break;
      case 'response.output_item.added':
        if (event.item?.type === 'function_call') {
          const call = { index: calls.size, sent: '' };
          calls.set(event.output_index, call);
          yield chunk({
            ...start(),
            tool_calls: [{ index: call.index, id: event.item.call_id, type: 'function', function: { name: event.item.name, arguments: '' } }],
          });
        }
        break;
      case 'response.function_call_arguments.delta': {
        const call = calls.get(event.output_index);
        if (!call) break;
        call.sent += event.delta;
        yield chunk({ tool_calls: [{ index: call.index, function: { arguments: event.delta } }] });
        break;
      }
      case 'response.output_item.done': {
        // Some responses deliver the arguments only here.
        const call = calls.get(event.output_index);
        const full = event.item?.arguments ?? '';
        if (call && full.length > call.sent.length && full.startsWith(call.sent)) {
          yield chunk({ tool_calls: [{ index: call.index, function: { arguments: full.slice(call.sent.length) } }] });
          call.sent = full;
        }
        break;
      }
      case 'response.completed':
      case 'response.incomplete':
        yield chunk(start(), finishReason(event.response, calls.size > 0));
        if (includeUsage) yield { ...base, choices: [], usage: usageOf(event.response.usage) ?? null };
        break;
    }
  }
}

/** Builds a Chat Completions response from a final Response object. */
export function toChat(response, { model }) {
  const parts = response.output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []);
  const join = (type, key) => parts.filter((part) => part.type === type).map((part) => part[key]).join('');
  const calls = response.output
    .filter((item) => item.type === 'function_call')
    .map((item) => ({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }));
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: join('output_text', 'text') || (calls.length ? null : ''),
          refusal: join('refusal', 'refusal') || null,
          ...(calls.length ? { tool_calls: calls } : {}),
        },
        logprobs: null,
        finish_reason: finishReason(response, calls.length > 0),
      },
    ],
    usage: usageOf(response.usage),
  };
}
