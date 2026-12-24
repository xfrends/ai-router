/** An error that is sent to the client in the OpenAI error format. */
export class ApiError extends Error {
  constructor(status, message, { code = null, param = null, type, headers = {} } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
    this.type = type ?? (status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'api_error');
    this.headers = headers;
  }

  toJSON() {
    return { error: { message: this.message, type: this.type, param: this.param, code: this.code } };
  }
}

const HINTS = {
  subscription_sharing_usage_limit_exceeded:
    'ChatGPT plan usage limit reached. Check https://chatgpt.com/settings/usage',
  subscription_sharing_user_not_eligible:
    'This ChatGPT account or workspace cannot use its plan in other apps.',
};

const STATUS = {
  subscription_sharing_usage_limit_exceeded: 429,
  rate_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  server_is_overloaded: 503,
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_unsupported_capability: 400,
  context_length_exceeded: 400,
  invalid_prompt: 400,
};

/** Builds an ApiError from an upstream error object, for failures reported inside a stream. */
export function fromUpstream(error, status) {
  const code = error?.code ?? null;
  const message = HINTS[code] ?? error?.message ?? 'The upstream request failed';
  return new ApiError(status ?? STATUS[code] ?? 502, message, { code, param: error?.param ?? null });
}
