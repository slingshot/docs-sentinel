/** Aggregate scored runs into results/report.{md,json}.  bun src/report.ts [--stages A,B] */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertPrivate, benchHome } from "./paths";
import { runsOf } from "./judge";
import { score, type Expected, type Verdict } from "./score";
import type { RunResult } from "./types";

type Row = RunResult & { quality: number | null; recall: number | null; precision: number | null; stratum: string };

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const p90 = (xs: number[]) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(0.9 * s.length))]; };
const f = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : "—");

function load(stages: string[]): Row[] {
  const jdir = join(benchHome(), "judge");
  const map: Record<string, string> = existsSync(join(jdir, "_map.json")) ? JSON.parse(readFileSync(join(jdir, "_map.json"), "utf8")) : {};
  const byDir = new Map(Object.entries(map).map(([id, dir]) => [dir, id]));
  const rows: Row[] = [];
  for (const st of stages) for (const { dir, result } of runsOf(st)) {
    const corpus = join(benchHome(), "corpus", result.caseId);
    const exp: Expected | null = existsSync(join(corpus, "expected.json")) ? JSON.parse(readFileSync(join(corpus, "expected.json"), "utf8")) : null;
    const id = byDir.get(dir);
    const vf = id ? join(jdir, `${id}.verdict.json`) : "";
    const v: Verdict | null = vf && existsSync(vf) ? JSON.parse(readFileSync(vf, "utf8")) : null;
    const s = exp && v ? score(exp, v, { executionDegraded: result.degraded === "execution" }) : null;
    const stratum = JSON.parse(readFileSync(join(corpus, "meta.json"), "utf8")).stratum;
    rows.push({ ...result, quality: s?.quality ?? null, recall: s?.recall ?? null, precision: s?.precision ?? null, stratum });
  }
  return rows;
}

export function pareto(points: { key: string; cost: number; quality: number }[]): string[] {
  return points.filter((p) => !points.some((q) => q !== p && q.cost <= p.cost && q.quality >= p.quality
    && (q.cost < p.cost || q.quality > p.quality))).map((p) => p.key);
}

function main() {
  const a = process.argv.slice(2);
  const stages = (a.includes("--stages") ? a[a.indexOf("--stages") + 1] : "A,B").split(",");
  const rows = load(stages);
  const out = join(benchHome(), "results");
  assertPrivate(out);
  mkdirSync(out, { recursive: true });
  const key = (r: Row) => `${r.model} × ${r.harness}`;
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(key(r), [...(groups.get(key(r)) ?? []), r]);

  // Production mix (post-fix): share of audits whose case class is no-drift vs fix, from the harvest.
  const cands: any[] = existsSync(join(benchHome(), "candidates.json")) ? JSON.parse(readFileSync(join(benchHome(), "candidates.json"), "utf8")) : [];
  const days = cands.length ? (Date.parse(cands[0].createdAt) - Date.parse(cands.at(-1).createdAt)) / 864e5 || 1 : 1;
  const perMonth = cands.length / days * 30;
  const fixShare = cands.length ? cands.filter((c) => c.originalOutcome === "fixed").length / cands.length : 0.06;

  const table = [...groups].map(([k, rs]) => {
    const costs = rs.map((r) => r.costUsd).filter((c): c is number => typeof c === "number");
    const q = rs.map((r) => r.quality).filter((x): x is number => x !== null);
    const costFor = (strata: string[]) => mean(rs.filter((r) => strata.includes(r.stratum)).map((r) => r.costUsd).filter((c): c is number => typeof c === "number"));
    const noDrift = costFor(["no-drift", "trap"]), fix = costFor(["fix", "seeded"]);
    const weighted = (Number.isFinite(noDrift) ? noDrift : mean(costs)) * (1 - fixShare) + (Number.isFinite(fix) ? fix : mean(costs)) * fixShare;
    return { key: k, runs: rs.length, meanCost: mean(costs), p90Cost: p90(costs), quality: mean(q),
      recall: mean(rs.map((r) => r.recall).filter((x): x is number => x !== null)),
      precision: mean(rs.map((r) => r.precision).filter((x): x is number => x !== null)),
      tokens: { prompt: mean(rs.map((r) => r.tokens.prompt)), cached: mean(rs.map((r) => r.tokens.cached)),
        completion: mean(rs.map((r) => r.tokens.completion)), reasoning: mean(rs.map((r) => r.tokens.reasoning)) },
      requests: mean(rs.map((r) => r.requests)), wallMin: mean(rs.map((r) => r.wallMs)) / 6e4,
      degradedExec: rs.filter((r) => r.degraded === "execution").length / rs.length,
      degradedHygiene: rs.filter((r) => r.degraded === "hygiene").length / rs.length,
      guardrailFail: rs.filter((r) => !r.guardrailPassed).length / rs.length,
      outstanding: rs.filter((r) => r.costUsd === "outstanding").length,
      computed: rs.some((r) => r.costSource === "computed"),
      monthlyUsd: weighted * perMonth };
  }).sort((x, y) => y.quality - x.quality);

  const front = new Set(pareto(table.filter((t) => Number.isFinite(t.meanCost) && Number.isFinite(t.quality))
    .map((t) => ({ key: t.key, cost: t.meanCost, quality: t.quality }))));

  // Per-case win/loss against the production default; a tie is under one case's worth (1/n).
  const base = "glm-5.3-flash × claude-code";
  const cases = [...new Set(rows.map((r) => r.caseId))].sort();
  const caseQ = (k: string, c: string) => mean(rows.filter((r) => key(r) === k && r.caseId === c && r.quality !== null).map((r) => r.quality!));
  const tie = cases.length ? 1 / cases.length : 0.07;
  const winloss = table.filter((t) => t.key !== base).map((t) => {
    let w = 0, l = 0, ti = 0;
    for (const c of cases) { const d = caseQ(t.key, c) - caseQ(base, c); if (!Number.isFinite(d)) continue;
      if (Math.abs(d) < tie) ti++; else if (d > 0) w++; else l++; }
    return { key: t.key, wins: w, losses: l, ties: ti };
  });

  writeFileSync(join(out, "report.json"), JSON.stringify({ table, pareto: [...front], winloss, perMonth, fixShare, rows }, null, 2));
  const md = [`# docs-sentinel model × harness benchmark`, ``,
    `${rows.length} runs over ${cases.length} cases. Production rate ≈ ${perMonth.toFixed(0)} audits/month; ${(fixShare * 100).toFixed(0)}% needed fixes.`, ``,
    `| config | runs | quality | recall | precision | $/audit (mean) | p90 | est. $/month | exec-degraded | hygiene | pareto |`,
    `|---|---|---|---|---|---|---|---|---|---|---|`,
    ...table.map((t) => `| ${t.key}${t.computed ? " (computed $)" : ""} | ${t.runs} | ${f(t.quality)} | ${f(t.recall)} | ${f(t.precision)} | ${f(t.meanCost, 4)} | ${f(t.p90Cost, 4)} | ${f(t.monthlyUsd, 2)} | ${f(t.degradedExec * 100, 0)}% | ${f(t.degradedHygiene * 100, 0)}% | ${front.has(t.key) ? "★" : ""} |`),
    ``, `## Win/loss vs ${base} (tie = |Δquality| < ${f(tie, 2)})`, ``,
    `| config | wins | losses | ties |`, `|---|---|---|---|`,
    ...winloss.map((w) => `| ${w.key} | ${w.wins} | ${w.losses} | ${w.ties} |`)].join("\n");
  writeFileSync(join(out, "report.md"), md + "\n");
  console.log(md);
}

if (import.meta.main) main();
