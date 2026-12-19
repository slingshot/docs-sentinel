// Minimal model endpoint for tests/opencode-live.bats: lets the REAL pinned OpenCode 2.6.4 run end to
// end with no network and no key. It speaks both wire protocols the auditor can use, chosen by path:
//   .../models/user         OpenRouter discovery GET (2.6.4 calls it even with models fetch disabled);
//                           answered with the test models and logged so tests can count model conversations.
//                           (2.6.4 narrows the OpenRouter catalog to the IDs returned here; an empty 200
//                           makes every model "Model unavailable", while a 404 is ignored.)
//   .../chat/completions    OpenRouter (OpenAI-compatible chat completions, SSE)
//   .../messages            Vercel AI Gateway (Anthropic Messages SSE, what @opencode/ai sends in 2.6.4)
// Every request is appended to $LOG as one JSON line: {path, headers (ai-* and authorization), body}.
//
//   MODE=text      a "no updates" answer, finish reason "stop"
//   MODE=length    a half-written answer, finish reason "length"/stop_reason "max_tokens"
//   MODE=error400  HTTP 400 (what an unknown model slug gets)
//   MODE=error500  HTTP 500 (OpenCode retries this ~10 times, ~90 s; covered by fake-opencode in unit tests)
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

// Anthropic Messages API: the Vercel AI Gateway routes zai/* and deepseek/* here in 2.6.4.
function messages(body: any): Response {
  const msgs = body?.messages ?? [];
  const last = msgs.at(-1);
  const hasToolResult = Array.isArray(last?.content) && last.content.some((c: any) => c.type === "tool_result");
  const ev = (name: string, obj: unknown) => `event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`;
  const usageIn = { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
  const head = [
    ev("message_start", { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model: body?.model ?? "fake", content: [], stop_reason: null, stop_sequence: null, usage: usageIn } }),
  ];
  if (MODE === "tools" && !hasToolResult) {
    const parts: string[] = [];
    toolCalls().forEach((c, i) => {
      parts.push(ev("content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_${i}`, name: c.name, input: {} } }));
      parts.push(ev("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.args) } }));
      parts.push(ev("content_block_stop", { type: "content_block_stop", index: i }));
    });
    return stream([...head, ...parts,
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 50 } }),
      ev("message_stop", { type: "message_stop" }),
    ]);
  }
  return stream([
    ...head,
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer() } }),
    ev("content_block_stop", { type: "content_block_stop", index: 0 }),
    ev("message_delta", { type: "message_delta", delta: { stop_reason: MODE === "length" ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } }),
    ev("message_stop", { type: "message_stop" }),
  ]);
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const raw = await req.text();
    const body = raw ? JSON.parse(raw) : null;
    const headers = Object.fromEntries([...req.headers].filter(([k]) => k.startsWith("ai-") || k === "authorization"));
    appendFileSync(LOG, JSON.stringify({ path, headers, body }) + "\n");
    if (path.endsWith("/models/user")) {
      return Response.json({ data: [{ id: "z-ai/glm-5.3-flash" }, { id: "deepseek/deepseek-v4.1-flash-1214" }] });
    }
    if (MODE === "error400" || MODE === "error500") {
      const status = MODE === "error500" ? 500 : 400;
      const message = status === 500 ? "internal server error (fake)" : "does-not-exist is not a valid model ID";
      if (path.endsWith("/messages")) {
        return Response.json({ type: "error", error: { type: status === 500 ? "api_error" : "invalid_request_error", message } }, { status });
      }
      return Response.json({ error: { message, type: status === 500 ? "server_error" : "invalid_request_error", code: status } }, { status });
    }
    if (path.endsWith("/messages")) return messages(body);
    if (path.endsWith("/chat/completions")) return chat(body);
    return new Response("not found", { status: 404 });
  },
});
writeFileSync(process.env.PORT_FILE!, String(server.port));
