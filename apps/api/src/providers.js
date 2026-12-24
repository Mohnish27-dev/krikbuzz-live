// The two AI providers behind one shape:
// { name, model, dailyLimit, accountStatuses,
//   call({ system, input, schema, schemaName, maxOutputTokens, signal }) }
// call returns { text, inputTokens, outputTokens } or throws AiError.

const GEMINI_URL = 'https://generativelanguage.googleapis.com';
const GEMINI_BLOCKS = ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'];
const HARM_CATEGORIES = ['HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT', 'HARASSMENT'];

// USD per million tokens. An estimate for the admin page, not a bill.
const PRICES = new Map([
  ['gemini-3.1-flash-lite', { input: 0.25, output: 1.5 }],
  ['gemini-3.5-flash-lite', { input: 0.3, output: 2.5 }],
]);

export function estimateCostUsd(model, inputTokens, outputTokens) {
  const price = PRICES.get(model);
  if (!price) return null;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

// The message never holds a response body, an input or a key, so it is safe to log. There is
// no `status` property: the Express error handler would pass a 4xx on to the fan.
export class AiError extends Error {
  constructor(
    provider,
    code,
    { httpStatus, retryAfterMs, inputTokens = 0, outputTokens = 0 } = {},
  ) {
    super(`${provider} ${code}${httpStatus ? ` (HTTP ${httpStatus})` : ''}`);
    this.name = 'AiError';
    this.provider = provider;
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
    // A refused or unusable answer is still billed.
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
  }
}

// Retry-After is a number of seconds or a date.
function parseRetryAfter(header) {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const ms = Date.parse(header) - Date.now();
  return ms > 0 ? ms : undefined;
}

// HTTP answers that mean a wrong key, an unpaid account or an unknown model, so every request
// would fail. Other 4xx answers are about the one request. A gateway may answer 403 for one
// flagged input, so only Gemini's 403 is about the account.
const GEMINI_ACCOUNT_STATUSES = [401, 402, 403, 404];
const GATEWAY_ACCOUNT_STATUSES = [401, 402, 404];

// Some gateways refuse a filtered prompt with HTTP 400 or 403 instead of a finish_reason.
const FILTER_CODES = ['content_filter', 'content_policy_violation', 'ResponsibleAIPolicyViolation'];

function isFilterError(status, text) {
  let error;
  try {
    error = JSON.parse(text)?.error;
  } catch {
    return false;
  }
  // OpenRouter's 403 for flagged input.
  if (status === 403) {
    return Boolean(error?.metadata?.reasons?.length || error?.metadata?.flagged_input);
  }
  return [error?.code, error?.type, error?.innererror?.code].some((code) =>
    FILTER_CODES.includes(code),
  );
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// isRefusal(status, text) reads the body of an HTTP 400 or 403. It is never logged or kept.
async function postJson(name, url, headers, body, signal, isRefusal) {
  let response;
  let text;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      // A redirect could carry the key header to another host.
      redirect: 'error',
      signal,
    });
    // The signal also stops a body that stalls after the headers.
    const mayRefuse = isRefusal && [400, 403].includes(response.status);
    if (response.ok || mayRefuse) text = await response.text();
    else await response.body?.cancel();
  } catch {
    // fetch's own error is dropped: it can name the URL or a header.
    throw new AiError(name, signal?.aborted ? 'timeout' : 'network');
  }
  const httpStatus = response.status;
  if (httpStatus === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    throw new AiError(name, 'rate-limited', { httpStatus, retryAfterMs });
  }
  if (text !== undefined && !response.ok && isRefusal(httpStatus, text)) {
    throw new AiError(name, 'blocked', { httpStatus });
  }
  if (!response.ok) {
    throw new AiError(name, httpStatus >= 500 ? 'server' : 'rejected', { httpStatus });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AiError(name, 'bad-output', { httpStatus });
  }
}

export function createGeminiProvider({ apiKey, model, dailyLimit = null, baseUrl = GEMINI_URL }) {
  const name = 'gemini';
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  async function call({ system, input, schema, maxOutputTokens, signal }) {
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: input }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: schema,
        maxOutputTokens,
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      },
      // We ask the model to classify abuse, so it must not refuse to read it.
      safetySettings: HARM_CATEGORIES.map((category) => ({
        category: `HARM_CATEGORY_${category}`,
        threshold: 'OFF',
      })),
    };
    // The key goes in a header, never the query string: URLs get logged.
    const data = await postJson(name, url, { 'x-goog-api-key': apiKey }, body, signal);

    const usage = data?.usageMetadata;
    const tokens = {
      inputTokens: tokenCount(usage?.promptTokenCount),
      // Thinking is billed as output.
      outputTokens: tokenCount(usage?.candidatesTokenCount) + tokenCount(usage?.thoughtsTokenCount),
    };
    const candidate = data?.candidates?.[0];
    if (data?.promptFeedback?.blockReason || GEMINI_BLOCKS.includes(candidate?.finishReason)) {
      throw new AiError(name, 'blocked', tokens);
    }
    const parts = candidate?.content?.parts;
    if (candidate?.finishReason !== 'STOP' || !Array.isArray(parts)) {
      throw new AiError(name, 'bad-output', tokens);
    }
    const text = parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    return { text, ...tokens };
  }

  return { name, model, dailyLimit, accountStatuses: GEMINI_ACCOUNT_STATUSES, call };
}

export function createGatewayProvider({ url, apiKey, model, dailyLimit = null }) {
  const name = 'gateway';

  async function call({ system, input, schema, schemaName, maxOutputTokens, signal }) {
    const body = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: input },
      ],
      max_tokens: maxOutputTokens,
      response_format: {
        type: 'json_schema',
        json_schema: { name: schemaName, strict: true, schema },
      },
    };
    const headers = { Authorization: `Bearer ${apiKey}` };
    const endpoint = `${url}/chat/completions`;
    const data = await postJson(name, endpoint, headers, body, signal, isFilterError);

    const tokens = {
      inputTokens: tokenCount(data?.usage?.prompt_tokens),
      outputTokens: tokenCount(data?.usage?.completion_tokens),
    };
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === 'content_filter') throw new AiError(name, 'blocked', tokens);
    const text = choice?.message?.content;
    if (typeof text !== 'string') throw new AiError(name, 'bad-output', tokens);
    return { text, ...tokens };
  }

  return { name, model, dailyLimit, accountStatuses: GATEWAY_ACCOUNT_STATUSES, call };
}

// The configured providers, in the order they are tried. Takes validateEnv().ai.
export function createProviders({ gemini, gateway }) {
  const providers = [];
  if (gemini) providers.push(createGeminiProvider(gemini));
  if (gateway) providers.push(createGatewayProvider(gateway));
  return providers;
}
