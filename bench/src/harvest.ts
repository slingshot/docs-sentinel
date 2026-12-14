/** Harvest past docs-sentinel runs of a consumer repo into candidate cases (private BENCH_HOME only).
 *  Usage: bun src/harvest.ts --repo owner/name [--limit 300] */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertPrivate, benchHome } from "./paths";

// GitHub log lines look like "<job>\t<step>\t<timestamp> <text>".
const TEXT = /^[^\t]*\t[^\t]*\t\S+ (.*)$/;
const strip = (l: string) => (TEXT.exec(l)?.[1] ?? l).replace(/\u001b\[[0-9;]*m/g, "");

export function parseGateLog(log: string): { range: string; changedFiles: string[] } | null {
  const lines = log.split("\n").map(strip);
  const i = lines.findIndex((l) => /^Changed files in \S+:$/.test(l));
  if (i < 0) return null;
  const range = lines[i].slice("Changed files in ".length, -1);
  const changedFiles: string[] = [];
  for (const l of lines.slice(i + 1)) {
    if (/^(Source-level changes|Only docs)/.test(l) || l.startsWith("##[")) break;
    if (l.trim()) changedFiles.push(l.trim());
  }
  return { range, changedFiles };
}

export function parseContextBytes(log: string): number | null {
  const m = /Wrote \.docs-sentinel-context\.md \((\d+) bytes\)/.exec(log);
  return m ? Number(m[1]) : null;
}

export type Outcome = "fixed" | "no-drift" | "degraded" | "unknown";
export function parseOutcome(log: string): Outcome {
  if (/Audit inconclusive|Discarding all edits/.test(log)) return "degraded";
  if (/Auditor made no documentation edits/.test(log)) return "no-drift";
  if (/Guardrail passed\./.test(log)) return "fixed";
  return "unknown";
}

export type Candidate = {
  runId: number; event: string; createdAt: string; prNumber: number | null; headBranch: string; headSha: string;
  baseRef: string | null;
  range: string; changedFiles: string[]; contextBytes: number | null; originalOutcome: Outcome;
};

function gh(args: string[]): string {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gh ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

async function main() {
  const argv = process.argv.slice(2);
  const repo = argv[argv.indexOf("--repo") + 1];
  const limit = argv.includes("--limit") ? argv[argv.indexOf("--limit") + 1] : "300";
  const home = benchHome();
  const logs = join(home, "logs");
  assertPrivate(logs);
  mkdirSync(logs, { recursive: true });
  const runs: any[] = JSON.parse(gh(["run", "list", "-R", repo, "--workflow", "docs-sentinel.yml", "--limit", limit,
    "--json", "databaseId,event,conclusion,createdAt,headSha,headBranch"]));
  const out: Candidate[] = [];
  const prCache = new Map<string, { number: number; baseRefName: string } | null>();
  for (const r of runs.filter((r) => r.conclusion === "success")) {
    const file = join(logs, `${r.databaseId}.log`);
    if (!existsSync(file)) {
      try { writeFileSync(file, gh(["run", "view", String(r.databaseId), "-R", repo, "--log"])); }
      catch { continue; } // expired logs are simply not harvestable
    }
    const log = readFileSync(file, "utf8");
    const gate = parseGateLog(log);
    const contextBytes = parseContextBytes(log);
    if (!gate || contextBytes === null) continue; // gate skipped: no audit ran
    let prNumber: number | null = null, baseRef: string | null = null;
    if (r.event === "pull_request") {
      // The run's pull_requests field is usually empty once a PR closes; resolve by branch instead.
      if (!prCache.has(r.headBranch)) {
        const prs = JSON.parse(gh(["pr", "list", "-R", repo, "--head", r.headBranch, "--state", "all", "-L", "1",
          "--json", "number,baseRefName"]));
        prCache.set(r.headBranch, prs[0] ?? null);
      }
      const pr = prCache.get(r.headBranch);
      prNumber = pr?.number ?? null; baseRef = pr?.baseRefName ?? "main";
    }
    out.push({ runId: r.databaseId, event: r.event, createdAt: r.createdAt, prNumber, headBranch: r.headBranch,
      headSha: r.headSha, baseRef,
      range: gate.range, changedFiles: gate.changedFiles, contextBytes, originalOutcome: parseOutcome(log) });
  }
  writeFileSync(join(home, "candidates.json"), JSON.stringify(out, null, 2));
  const by = (k: (c: Candidate) => string) => out.reduce<Record<string, number>>((a, c) => ((a[k(c)] = (a[k(c)] ?? 0) + 1), a), {});
  console.log(`${out.length} audited runs`, by((c) => c.event), by((c) => c.originalOutcome));
}

if (import.meta.main) await main();
