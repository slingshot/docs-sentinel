import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProxy, reconcile } from "../src/proxy";

const SSE = 'data: {"type":"message_start"}\n\ndata: {"type":"delta","text":"hi"}\n\ndata: {"usage":{"prompt_tokens":10,"cost":2.5}}\n\ndata: [DONE]\n\n';
let stops: (() => unknown)[] = [];
afterEach(async () => { for (const s of stops) await s(); stops = []; });

function fakeUpstream(opts: { genStatus?: () => number } = {}) {
  const seen: { auth: string | null; path: string }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push({ auth: req.headers.get("authorization"), path: url.pathname + url.search });
      if (url.pathname === "/api/v1/generation") {
        const s = opts.genStatus ? opts.genStatus() : 200;
        if (s !== 200) return new Response("not yet", { status: s });
        return Response.json({ data: { id: url.searchParams.get("id"), model: "m", provider_name: "p",
          native_tokens_prompt: 10, native_tokens_completion: 5, native_tokens_cached: 2,
          native_tokens_reasoning: 1, total_cost: 0.75 } });
      }
      return new Response(SSE, { headers: { "content-type": "text/event-stream", "x-generation-id": "gen-abc" } });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

const logFile = () => join(mkdtempSync(join(tmpdir(), "proxy-")), "proxy.jsonl");

test("streams the body byte-identical, swaps auth, logs the generation id and inline cost", async () => {
  const up = fakeUpstream();
  const log = logFile();
  const p = await startProxy({ upstream: up.url, apiKey: "real-key", logFile: log, maxRunUsd: 100 });
  stops.push(p.stop);
  const res = await fetch(`http://127.0.0.1:${p.port}/api/v1/messages`, {
    method: "POST", headers: { authorization: `Bearer ${p.token}`, "x-api-key": "dummy" }, body: "{}" });
  expect(await res.text()).toBe(SSE);
  expect(up.seen[0]).toEqual({ auth: "Bearer real-key", path: "/api/v1/messages" });
  await Bun.sleep(20);
  const line = JSON.parse(readFileSync(log, "utf8").trim());
  expect(line.generationId).toBe("gen-abc");
  expect(line.inlineCostUsd).toBe(2.5);
  expect(line.status).toBe(200);
});

test("binds loopback only and rejects requests without the per-run token", async () => {
  const up = fakeUpstream();
  const p = await startProxy({ upstream: up.url, apiKey: "k", logFile: logFile(), maxRunUsd: 100 });
  stops.push(p.stop);
  expect(p.hostname).toBe("127.0.0.1");
  const res = await fetch(`http://127.0.0.1:${p.port}/api/v1/messages`, { method: "POST", body: "{}",
    headers: { authorization: "Bearer wrong" } });
  expect(res.status).toBe(401);
  expect(up.seen.length).toBe(0);
});

test("refuses new requests with 402 once observed spend passes the per-run cap", async () => {
  const up = fakeUpstream();
  const p = await startProxy({ upstream: up.url, apiKey: "k", logFile: logFile(), maxRunUsd: 2 });
  stops.push(p.stop);
  const url = `http://127.0.0.1:${p.port}/api/v1/messages`;
  const h = { authorization: `Bearer ${p.token}` };
  await (await fetch(url, { method: "POST", body: "{}", headers: h })).text();
  await Bun.sleep(20);
  const second = await fetch(url, { method: "POST", body: "{}", headers: h });
  expect(second.status).toBe(402);
  expect((await second.json()).error).toBe("bench per-run cap");
});

test("reconcile sums total_cost from /generation, retrying 404s", async () => {
  let n = 0;
  const up = fakeUpstream({ genStatus: () => (++n <= 2 ? 404 : 200) });
  const log = logFile();
  const p = await startProxy({ upstream: up.url, apiKey: "k", logFile: log, maxRunUsd: 100 });
  stops.push(p.stop);
  await (await fetch(`http://127.0.0.1:${p.port}/api/v1/messages`, { method: "POST", body: "{}", headers: { "x-api-key": p.token } })).text();
  await Bun.sleep(20);
  const r = await reconcile(log, "k", { upstream: up.url, maxWaitMs: 5000, backoffMs: 10 });
  expect(r.costUsd).toBe(0.75);
  expect(r.calls[0]).toMatchObject({ id: "gen-abc", provider: "p", tokensCached: 2, totalCost: 0.75 });
});

test("reconcile marks the cost outstanding when /generation never resolves", async () => {
  const up = fakeUpstream({ genStatus: () => 404 });
  const log = logFile();
  const p = await startProxy({ upstream: up.url, apiKey: "k", logFile: log, maxRunUsd: 100 });
  stops.push(p.stop);
  await (await fetch(`http://127.0.0.1:${p.port}/api/v1/messages`, { method: "POST", body: "{}", headers: { "x-api-key": p.token } })).text();
  await Bun.sleep(20);
  const r = await reconcile(log, "k", { upstream: up.url, maxWaitMs: 50, backoffMs: 10 });
  expect(r.costUsd).toBe("outstanding");
});

test("reconcile ignores failed (non-2xx) responses: they carry no billable generation", async () => {
  const up = fakeUpstream();
  const log = logFile();
  require("node:fs").writeFileSync(log, JSON.stringify({ ts: "", path: "/x", status: 404, generationId: "gen-nope", inlineCostUsd: null }) + "\n");
  const r = await reconcile(log, "k", { upstream: up.url, maxWaitMs: 50, backoffMs: 10 });
  expect(r.costUsd).toBe(0);
  expect(up.seen.length).toBe(0);
});

test("relays only POSTs to the completion endpoints; anything else never reaches upstream with the real key", async () => {
  const up = fakeUpstream();
  const p = await startProxy({ upstream: up.url, apiKey: "real-key", logFile: logFile(), maxRunUsd: 100 });
  stops.push(p.stop);
  const h = { authorization: `Bearer ${p.token}` };
  const base = `http://127.0.0.1:${p.port}`;
  for (const [method, path] of [["GET", "/api/v1/credits"], ["GET", "/api/v1/keys"], ["POST", "/api/v1/keys"],
    ["GET", "/api/v1/messages"], ["POST", "/api/v1/chat/completions/../../keys"]] as const) {
    const res = await fetch(base + path, { method, headers: h, body: method === "POST" ? "{}" : undefined });
    expect(res.status).toBe(403);
  }
  expect(up.seen.length).toBe(0);
  for (const path of ["/api/v1/chat/completions", "/api/v1/messages", "/api/v1/messages/count_tokens", "/api/v1/responses"]) {
    const res = await fetch(base + path, { method: "POST", headers: h, body: "{}" });
    expect(res.status).toBe(200); await res.text();
  }
  expect(up.seen.length).toBe(4);
});
