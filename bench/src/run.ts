/** Budgeted matrix runner.
 *  bun src/run.ts --stage <G1|G2|A|B|C> [--dry-run] [--seed N] [--concurrency 2] */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger";
import { assertPrivate, benchHome, publicRoot } from "./paths";
import { makeSandbox, assertNotBypassed, BypassError } from "./sandbox";
import { startProxy, reconcile } from "./proxy";
import { runAudit, type ScopeManifest } from "./audit";
import { adapters, loadModels, type ModelCfg } from "./adapters";
import { hashDeps, requireGates, stamp } from "./gates";
import type { RunResult } from "./types";

export type Entry = { caseId: string; harness: string; model: string; trial: number };
export type RunOneResult = { costUsd: number | "outstanding"; executionFailed: boolean };

/** Deterministic Fisher–Yates (mulberry32), so a stage's order is reproducible from its seed. */
export function shuffle<T>(xs: T[], seed: number): T[] {
  let a = seed >>> 0;
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/** Pool of `concurrency` workers. Each run reserves its estimate first; a refused reservation stops
 *  scheduling (budget), and 3 consecutive execution failures abort the stage (a broken adapter). */
export async function runMatrix(entries: Entry[], o: {
  ledger: Ledger; concurrency: number; estimateUsd: (e: Entry) => number;
  runOne: (e: Entry, runId: string) => Promise<RunOneResult>;
}): Promise<{ done: number; stoppedBy: "budget" | "failures" | null }> {
  let next = 0, done = 0, consecutive = 0;
  let stoppedBy: "budget" | "failures" | null = null;
  const worker = async () => {
    while (!stoppedBy && next < entries.length) {
      const e = entries[next++];
      const runId = `${e.caseId}__${e.harness}__${e.model}__t${e.trial}__${Math.random().toString(36).slice(2, 8)}`;
      if (!o.ledger.reserve(runId, o.estimateUsd(e))) { stoppedBy ??= "budget"; return; }
      let r: RunOneResult;
      try { r = await o.runOne(e, runId); }
      catch (err) { console.error(`[run] ${runId}: ${(err as Error).message}`); r = { costUsd: "outstanding", executionFailed: true }; }
      o.ledger.settle(runId, r.costUsd);
      done++;
      consecutive = r.executionFailed ? consecutive + 1 : 0;
      if (consecutive >= 3) stoppedBy ??= "failures";
    }
  };
  await Promise.all(Array.from({ length: o.concurrency }, worker));
  return { done, stoppedBy };
}

// ───────────────────────────── real runs ─────────────────────────────

type Case = { caseId: string; sourceRepo: string; baseSha: string; headSha: string; scope: ScopeManifest; policy: string };

function loadCase(caseId: string): Case {
  const dir = join(benchHome(), "corpus", caseId);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  return { caseId, sourceRepo: meta.sourceRepo ?? join(benchHome(), "source-repo"), baseSha: meta.baseSha,
    headSha: meta.headSha, scope: JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")),
    policy: readFileSync(join(dir, "policy.md"), "utf8") };
}

function renderPrompt(c: Case, preamble: string): string {
  const skel = readFileSync(join(publicRoot(), "engine", "prompt-skeleton.md"), "utf8");
  return preamble + (skel + c.policy).replaceAll("{{COMMIT_BODY_LINE_LENGTH}}", String(c.scope.commitBodyLineLength));
}

/** Codex subscription runs are not billed per token: compute list-price cost from its own usage. */
function codexComputedCost(outDir: string, m: ModelCfg) {
  let input = 0, cached = 0, output = 0, reasoning = 0, turns = 0;
  for (const f of readdirSync(outDir).filter((f) => /^raw-codex-\d+\.jsonl$/.test(f))) {
    for (const l of readFileSync(join(outDir, f), "utf8").split("\n")) {
      if (!l.includes("turn.completed")) continue;
      try { const u = JSON.parse(l).usage ?? {}; turns++;
        input += u.input_tokens ?? 0; cached += u.cached_input_tokens ?? 0;
        output += u.output_tokens ?? 0; reasoning += u.reasoning_output_tokens ?? 0; } catch { /* skip */ }
    }
  }
  const p = m.priceUsdPerM;
  const cost = ((input - cached) * p.in + cached * p.cacheRead + output * p.out) / 1e6;
  return { cost: Math.round(cost * 1e6) / 1e6, tokens: { prompt: input, completion: output, cached, reasoning }, turns };
}

const harnessVersion = (h: string) =>
  (JSON.parse(readFileSync(join(import.meta.dir, "..", "config", "harnesses.json"), "utf8"))[h === "codex-sub" ? "codex" : h]?.version) ?? "?";

async function runOneReal(stage: string, e: Entry, runId: string, apiKey: string): Promise<RunOneResult> {
  const c = loadCase(e.caseId);
  const m = loadModels()[e.model];
  const runDir = join(benchHome(), "runs", stage, runId);
  assertPrivate(runDir);
  mkdirSync(runDir, { recursive: true });
  const outDir = join(runDir, "out");
  const sb = await makeSandbox({ sourceRepo: c.sourceRepo, baseSha: c.baseSha, headSha: c.headSha, runDir: join(runDir, "sb") });
  const viaProxy = m.route === "openrouter";
  const proxyLog = join(runDir, "proxy.jsonl");
  const proxy = viaProxy ? await startProxy({ upstream: "https://openrouter.ai", apiKey, logFile: proxyLog, maxRunUsd: 2 }) : null;
  try {
    const prep = await adapters[e.harness].prepare(sb, m, proxy ? { url: `http://127.0.0.1:${proxy.port}`, token: proxy.token } : null);
    const promptPath = join(runDir, "prompt.md");
    writeFileSync(promptPath, renderPrompt(c, prep.preamble));
    const o = await runAudit({ sandbox: sb, promptPath, auditorBin: prep.auditorBin, harnessEnv: prep.env, scope: c.scope,
      headSha: c.headSha, outDir });
    await proxy?.stop();

    let bypassed = false;
    let costUsd: number | "outstanding", costSource: RunResult["costSource"], tokens, requests: number;
    let calls: RunResult["calls"] = [];
    if (viaProxy) {
      try { assertNotBypassed(proxyLog); } catch (err) { if (err instanceof BypassError) bypassed = true; else throw err; }
      const rec = await reconcile(proxyLog, apiKey);
      calls = rec.calls; costUsd = rec.costUsd; costSource = "openrouter"; requests = rec.calls.length;
      tokens = rec.calls.reduce((a, x) => ({ prompt: a.prompt + x.tokensPrompt, completion: a.completion + x.tokensCompletion,
        cached: a.cached + x.tokensCached, reasoning: a.reasoning + x.tokensReasoning }), { prompt: 0, completion: 0, cached: 0, reasoning: 0 });
    } else {
      const cc = codexComputedCost(outDir, m);
      costUsd = cc.cost; costSource = "computed"; tokens = cc.tokens; requests = cc.turns;
    }
    const result: RunResult = {
      runId, stage, caseId: e.caseId, harness: e.harness, model: e.model, slug: m.slug, trial: e.trial, route: m.route,
      effort: m.effort[e.harness === "codex-sub" ? "codex" : e.harness] ?? "", harnessVersion: harnessVersion(e.harness),
      costUsd, costSource, tokens, requests,
      servedModels: [...new Set(calls.map((x) => x.model))], providers: [...new Set(calls.map((x) => x.provider))],
      degraded: bypassed ? "execution" : o.degraded, degradedReason: bypassed ? "bypassed the proxy" : o.degradedReason,
      attempts: o.attempts, wallMs: o.wallMs, guardrailPassed: o.guardrail.passed, committedEdits: o.committedEdits,
      attemptedFiles: o.attempted.files, retainedFiles: o.retained.files, bypassed, calls,
    };
    writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2));
    console.log(`[run] ${runId}: $${costUsd} ${result.degraded || "ok"} attempts=${o.attempts} retained=${o.retained.files.length}`);
    return { costUsd, executionFailed: result.degraded === "execution" };
  } finally {
    await proxy?.stop();
    rmSync(join(sb.home, ".codex", "auth.json"), { force: true }); // never leave ChatGPT credentials behind
    rmSync(sb.worktree, { recursive: true, force: true });
  }
}

type StageSpec = { cases: string[]; harnesses: string[]; models: string[]; trials: number }[];

/** Placeholders in the public stages.json resolve from the PRIVATE BENCH_HOME/selection.json:
 *  { "G2_CASE": "fix-01", "A_CASES": [...], "B_CASES": [...], "SECOND_HARNESS": "opencode" } */
export function expand(spec: StageSpec, sel: Record<string, string | string[]> = {}): Entry[] {
  const sub = (xs: string[]) => xs.flatMap((x) => {
    const m = /^__([A-Z0-9_]+)__$/.exec(x);
    if (!m) return [x];
    const v = sel[m[1]];
    if (v === undefined) throw new Error(`selection.json is missing ${m[1]}`);
    return Array.isArray(v) ? v : [v];
  });
  const out: Entry[] = [];
  for (const b of spec) for (const caseId of sub(b.cases)) for (const harness of sub(b.harnesses))
    for (const model of b.models) for (let t = 1; t <= b.trials; t++) out.push({ caseId, harness, model, trial: t });
  return out;
}

const REQUIRED: Record<string, string[]> = { G1: ["G0"], G2: ["G0", "G1"], A: ["G0", "G1", "G2", "G3"], B: ["G0", "G1", "G2", "G3"], C: ["G0", "G1", "G2", "G3"],
  // P: production parity. The shipped harness and model, through the production engine path, on the B cases.
  P: ["G0"] };

export function gateOpts() {
  const bench = join(import.meta.dir, "..");
  return { file: join(benchHome(), "gates.json"),
    deps: [join(bench, "src"), join(bench, "config"), join(bench, "shims"), join(bench, "docker"),
      join(publicRoot(), "engine")] };
}

async function main() {
  const a = process.argv.slice(2);
  const opt = (k: string, d?: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
  const stage = opt("--stage")!;
  const seed = Number(opt("--seed", "20261211"));
  const stages = JSON.parse(readFileSync(join(import.meta.dir, "..", "config", "stages.json"), "utf8"));
  if (!stages[stage]) throw new Error(`unknown stage ${stage}`);
  const selFile = join(benchHome(), "selection.json");
  const sel = existsSync(selFile) ? JSON.parse(readFileSync(selFile, "utf8")) : {};
  const only = opt("--only"); // e.g. "toy|claude-code": run a slice first, so a broken path fails cheaply
  const entries = shuffle(expand(stages[stage], sel), seed)
    .filter((e) => !only || `${e.caseId}|${e.harness}|${e.model}`.includes(only));
  const estFile = join(benchHome(), "estimates.json");
  const est: Record<string, number> = existsSync(estFile) ? JSON.parse(readFileSync(estFile, "utf8")) : {};
  const estimateUsd = (e: Entry) => est[`${e.model}|${e.harness}`] ?? est[e.model] ?? 1;
  const projected = entries.reduce((s, e) => s + (loadModels()[e.model].route === "openrouter" ? estimateUsd(e) : 0), 0);
  console.log(`[run] stage ${stage}: ${entries.length} runs, projected OpenRouter spend $${projected.toFixed(2)} (seed ${seed})`);
  if (a.includes("--dry-run")) return;

  requireGates(REQUIRED[stage] ?? [], gateOpts());
  const apiKey = readFileSync(join(homedir(), ".openrouter-key-120-daily"), "utf8").trim();
  const ledger = new Ledger(join(benchHome(), "ledger.json"), 90);
  const r = await runMatrix(entries, { ledger, concurrency: Number(opt("--concurrency", "2")),
    estimateUsd: (e) => (loadModels()[e.model].route === "openrouter" ? estimateUsd(e) : 0),
    runOne: (e, runId) => runOneReal(stage, e, runId, apiKey) });
  console.log(`[run] stage ${stage}: ${r.done} done, stopped by ${r.stoppedBy ?? "nothing"}; ledger`, ledger.totals());
  if (r.stoppedBy) process.exit(3);
}

if (import.meta.main) await main();
export { stamp, hashDeps };
