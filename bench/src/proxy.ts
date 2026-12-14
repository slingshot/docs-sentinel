import { appendFileSync, existsSync, readFileSync } from "node:fs";

export type GenStat = {
  id: string; model: string; provider: string;
  tokensPrompt: number; tokensCompletion: number; tokensCached: number; tokensReasoning: number;
  totalCost: number;
};

type LogLine = { ts: string; path: string; status: number; generationId: string | null; inlineCostUsd: number | null };

const DROP_REQ = new Set(["host", "authorization", "x-api-key", "accept-encoding", "content-length", "connection"]);
const DROP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);
const TAIL_BYTES = 64 * 1024;

/** Last `"cost": <number>` in a response tail: OpenRouter's inline usage accounting, best effort. */
function inlineCost(tail: string): number | null {
  const all = [...tail.matchAll(/"cost"\s*:\s*(-?[0-9.]+(?:[eE][-+]?\d+)?)/g)];
  return all.length ? Number(all[all.length - 1][1]) : null;
}

/** Per-run recording proxy in front of OpenRouter. Streams responses through unchanged, swaps in the
 *  real key (harnesses only ever see a per-run token), logs each generation id, and refuses new requests
 *  once observed spend passes the per-run cap. */
/** Every path the five harnesses used across the full benchmark (proxy logs), and nothing else. */
const RELAYED = new Set(["/api/v1/chat/completions", "/api/v1/messages", "/api/v1/messages/count_tokens", "/api/v1/responses"]);

export async function startProxy(opts: { upstream: string; apiKey: string; logFile: string; maxRunUsd: number;
  hostname?: string }):
  Promise<{ port: number; hostname: string; token: string; stop(): Promise<void> }> {
  let observed = 0;
  // The harness gets this random per-run token as its "API key"; the real key never leaves the proxy,
  // and a request without the token is rejected, so the proxy is not an open relay for the real key.
  const token = `bench-${crypto.randomUUID()}`;
  const hostname = opts.hostname ?? "127.0.0.1";
  const authorized = (req: Request) =>
    req.headers.get("authorization") === `Bearer ${token}` || req.headers.get("x-api-key") === token;
  const server = Bun.serve({
    hostname,
    port: 0,
    idleTimeout: 255,
    async fetch(req) {
      if (!authorized(req)) return Response.json({ error: "bench proxy: missing per-run token" }, { status: 401 });
      if (observed > opts.maxRunUsd) return Response.json({ error: "bench per-run cap" }, { status: 402 });
      const url = new URL(req.url);
      // Only completion calls carry the real key upstream: never account, key or credit endpoints.
      if (req.method !== "POST" || !RELAYED.has(url.pathname))
        return Response.json({ error: "bench proxy: endpoint not relayed" }, { status: 403 });
      const headers = new Headers();
      req.headers.forEach((v, k) => { if (!DROP_REQ.has(k.toLowerCase())) headers.set(k, v); });
      headers.set("authorization", `Bearer ${opts.apiKey}`);
      headers.set("accept-encoding", "identity");
      const body = await req.arrayBuffer(); // only POSTs reach here
      const up = await fetch(opts.upstream + url.pathname + url.search, { method: req.method, headers, body });
      const resHeaders = new Headers();
      up.headers.forEach((v, k) => { if (!DROP_RES.has(k.toLowerCase())) resHeaders.set(k, v); });
      const generationId = up.headers.get("x-generation-id");
      const path = url.pathname;
      let tail = "";
      const dec = new TextDecoder();
      const record = () => {
        const cost = inlineCost(tail);
        if (cost !== null) observed += cost;
        const line: LogLine = { ts: new Date().toISOString(), path, status: up.status, generationId, inlineCostUsd: cost };
        appendFileSync(opts.logFile, JSON.stringify(line) + "\n");
      };
      if (!up.body) { record(); return new Response(null, { status: up.status, headers: resHeaders }); }
      const tap = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          tail = (tail + dec.decode(chunk, { stream: true })).slice(-TAIL_BYTES);
          ctl.enqueue(chunk);
        },
        flush() { record(); },
      });
      return new Response(up.body.pipeThrough(tap), { status: up.status, headers: resHeaders });
    },
  });
  return { port: server.port!, hostname, token, stop: async () => { server.stop(true); } };
}

/** Reconcile a run's proxy log against OpenRouter's authoritative per-generation accounting.
 *  Any generation that never resolves makes the run's cost "outstanding" — never zero. */
export async function reconcile(logFile: string, apiKey: string,
  opts: { maxWaitMs?: number; upstream?: string; backoffMs?: number } = {}):
  Promise<{ costUsd: number | "outstanding"; calls: GenStat[] }> {
  const upstream = opts.upstream ?? "https://openrouter.ai";
  const maxWaitMs = opts.maxWaitMs ?? 60_000;
  const lines: LogLine[] = existsSync(logFile)
    ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  // Only successful responses are billable generations; a 4xx/5xx id never resolves in /generation.
  const ids = [...new Set(lines.filter((l) => l.status >= 200 && l.status < 300)
    .map((l) => l.generationId).filter((x): x is string => !!x))];
  const calls: GenStat[] = [];
  let missing = false;
  for (const id of ids) {
    const deadline = Date.now() + maxWaitMs;
    let delay = opts.backoffMs ?? 1000;
    let stat: GenStat | null = null;
    while (!stat) {
      const r = await fetch(`${upstream}/api/v1/generation?id=${encodeURIComponent(id)}`,
        { headers: { authorization: `Bearer ${apiKey}` } });
      if (r.ok) {
        const d = (await r.json()).data;
        stat = { id, model: d.model, provider: d.provider_name,
          tokensPrompt: d.native_tokens_prompt ?? 0, tokensCompletion: d.native_tokens_completion ?? 0,
          tokensCached: d.native_tokens_cached ?? 0, tokensReasoning: d.native_tokens_reasoning ?? 0,
          totalCost: d.total_cost ?? 0 };
        break;
      }
      if (Date.now() + delay > deadline) break;
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, 10_000);
    }
    if (stat) calls.push(stat); else missing = true;
  }
  const sum = Math.round(calls.reduce((a, c) => a + c.totalCost, 0) * 1e6) / 1e6;
  return { costUsd: missing ? "outstanding" : sum, calls };
}
