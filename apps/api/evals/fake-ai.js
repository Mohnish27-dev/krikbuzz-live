// A local stand-in for both AI providers, so no eval ever calls a real one.
import http from 'node:http';
import { once } from 'node:events';

// `reply(call)` decides each answer. It returns { json } for a normal answer, or
// { status, headers, raw } for anything else, or null to never answer.
export async function startFakeAi(t, reply) {
  const calls = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const gemini = request.url.includes(':generateContent');
    const parsed = JSON.parse(body);
    const call = {
      provider: gemini ? 'gemini' : 'gateway',
      url: request.url,
      headers: request.headers,
      body: parsed,
      system: gemini
        ? parsed.systemInstruction.parts.map((part) => part.text).join('')
        : parsed.messages.find((message) => message.role === 'system').content,
      input: gemini
        ? parsed.contents
            .at(-1)
            .parts.map((part) => part.text)
            .join('')
        : parsed.messages.at(-1).content,
    };
    calls.push(call);
    const answer = await reply(call, calls.length);
    if (!answer) return;
    const { status = 200, headers = {}, raw } = answer;
    const text = answer.text ?? JSON.stringify(answer.json);
    const normal = gemini
      ? {
          candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
        }
      : {
          choices: [{ message: { content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        };
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(JSON.stringify(raw ?? normal));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const of = (provider) => calls.filter((call) => call.provider === provider);
  return { url, calls, of };
}
