// Minimal OpenAI-compatible endpoint for tests/opencode-live.bats: lets the REAL pinned OpenCode run
// end to end with no network and no key. Every request body is appended to $LOG as one JSON line.
//
//   MODE=text      a fenced "no updates" answer, finish_reason "stop"
//   MODE=length    a half-written answer, finish_reason "length" (output-limit truncation)
//   MODE=error400  HTTP 400 (what an unknown model slug gets from OpenRouter)
//   MODE=tools     first turn: the tool calls in $TOOL_CALLS (JSON [{name, args}]); after the tool
//                  results come back, the "text" answer
//   PORT_FILE      the chosen port is written here once listening
import { appendFileSync, writeFileSync } from "node:fs";

const MODE = process.env.MODE ?? "text";
const LOG = process.env.LOG!;
const base = { id: "fake", object: "chat.completion.chunk", created: 0, model: "fake" };
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const raw = await req.text();
    appendFileSync(LOG, JSON.stringify({ path: new URL(req.url).pathname, body: raw ? JSON.parse(raw) : null }) + "\n");
    if (MODE === "error400") {
      return Response.json({ error: { message: "z-ai/does-not-exist is not a valid model ID", code: 400 } }, { status: 400 });
    }
    const msgs = raw ? JSON.parse(raw).messages ?? [] : [];
    if (MODE === "tools" && msgs.at(-1)?.role !== "tool") {
      const calls: { name: string; args: unknown }[] = JSON.parse(process.env.TOOL_CALLS ?? "[]");
      const tool_calls = calls.map((c, index) => ({ index, id: `call_${index}`, type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      return new Response([
        sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls } }] }),
        sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } }),
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
    const text = MODE === "length"
      ? "<docs-sentinel-summary>\nSubject: docs: sync"
      : "<docs-sentinel-summary>\nNo documentation updates needed — fake endpoint.\n</docs-sentinel-summary>";
    const body = [
      sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text } }] }),
      sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: MODE === "length" ? "length" : "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } }),
      "data: [DONE]\n\n",
    ].join("");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  },
});
writeFileSync(process.env.PORT_FILE!, String(server.port));
