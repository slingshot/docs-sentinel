// Minimal model endpoint for tests/opencode-live.bats: lets the REAL pinned OpenCode run end to end
// with no network and no key. It speaks both wire protocols the auditor can use, chosen by path:
//   .../chat/completions   OpenRouter (OpenAI-compatible chat completions, SSE)
//   .../language-model     Vercel AI Gateway (AI SDK v3 stream parts, SSE), as @ai-sdk/gateway sends
// Every request is appended to $LOG as one JSON line: {path, headers (ai-* and authorization), body}.
//
//   MODE=text      a fenced "no updates" answer, finish reason "stop"
//   MODE=length    a half-written answer, finish reason "length" (output-limit truncation)
//   MODE=error400  HTTP 400 (what an unknown model slug gets)
//   MODE=tools     first turn: the tool calls in $TOOL_CALLS (JSON [{name, args}]); after the tool
//                  results come back, the "text" answer
//   PORT_FILE      the chosen port is written here once listening
import { appendFileSync, writeFileSync } from "node:fs";

const MODE = process.env.MODE ?? "text";
const LOG = process.env.LOG!;
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const stream = (parts: string[]) => new Response(parts.join(""), { headers: { "content-type": "text/event-stream" } });
const toolCalls = (): { name: string; args: unknown }[] => JSON.parse(process.env.TOOL_CALLS ?? "[]");
const answer = () => MODE === "length"
  ? "<docs-sentinel-summary>\nSubject: docs: sync"
  : "<docs-sentinel-summary>\nNo documentation updates needed — fake endpoint.\n</docs-sentinel-summary>";

// OpenRouter / OpenAI chat completions.
const base = { id: "fake", object: "chat.completion.chunk", created: 0, model: "fake" };
const chatUsage = { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 };
function chat(body: any): Response {
  const msgs = body?.messages ?? [];
  if (MODE === "tools" && msgs.at(-1)?.role !== "tool") {
    const tool_calls = toolCalls().map((c, index) => ({ index, id: `call_${index}`, type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.args) } }));
    return stream([
      sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls } }] }),
      sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: chatUsage }),
      "data: [DONE]\n\n",
    ]);
  }
  return stream([
    sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: answer() } }] }),
    sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: MODE === "length" ? "length" : "stop" }], usage: chatUsage }),
    "data: [DONE]\n\n",
  ]);
}

// Vercel AI Gateway: the body is the AI SDK call (prompt, tools, providerOptions); the response is a
// stream of LanguageModelV3 stream parts.
const usage = { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 50, text: 50, reasoning: 0 } };
const finish = (unified: string) => sse({ type: "finish", finishReason: { unified, raw: unified }, usage });
function gateway(body: any): Response {
  const prompt = body?.prompt ?? [];
  if (MODE === "tools" && prompt.at(-1)?.role !== "tool") {
    return stream([
      sse({ type: "stream-start", warnings: [] }),
      ...toolCalls().map((c, i) => sse({ type: "tool-call", toolCallId: `call_${i}`, toolName: c.name, input: JSON.stringify(c.args) })),
      finish("tool-calls"),
    ]);
  }
  return stream([
    sse({ type: "stream-start", warnings: [] }),
    sse({ type: "text-start", id: "t0" }),
    sse({ type: "text-delta", id: "t0", delta: answer() }),
    sse({ type: "text-end", id: "t0" }),
    finish(MODE === "length" ? "length" : "stop"),
  ]);
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const raw = await req.text();
    const body = raw ? JSON.parse(raw) : null;
    const headers = Object.fromEntries([...req.headers].filter(([k]) => k.startsWith("ai-") || k === "authorization"));
    appendFileSync(LOG, JSON.stringify({ path, headers, body }) + "\n");
    if (MODE === "error400") {
      return Response.json({ error: { message: "does-not-exist is not a valid model ID", type: "invalid_request_error", code: 400 } }, { status: 400 });
    }
    if (path.endsWith("/language-model")) return gateway(body);
    if (path.endsWith("/chat/completions")) return chat(body);
    return new Response("not found", { status: 404 });
  },
});
writeFileSync(process.env.PORT_FILE!, String(server.port));
