/** Freeze harvested runs (or constructed changes) into private corpus cases.
 *  bun src/corpus.ts freeze <runId> --id <caseId> --stratum fix|no-drift
 *  bun src/corpus.ts construct --id <caseId> --base <sha> --patch <file> --stratum seeded|trap */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { assertPrivate, benchHome, publicRoot } from "./paths";
import { makeSandbox } from "./sandbox";
import type { ScopeManifest } from "./audit";
import type { Candidate } from "./harvest";

// docs-sentinel audit.yml input defaults (v1).
const DEFAULTS: ScopeManifest = {
  allowlist: "^(AGENTS\\.md|CLAUDE\\.md|README\\.md|docs/.*|.*/CLAUDE\\.md|.*/AGENTS\\.md|.*/README\\.md|\\.claude/skills/.*)$",
  denylist: "(^|/)CHANGELOG\\.md$", fileBudget: 15, lineBudget: 800,
  diffExclude: "bun.lock package-lock.json yarn.lock pnpm-lock.yaml Cargo.lock poetry.lock uv.lock go.sum Gemfile.lock",
  commitBodyLineLength: 100,
};

export type CaseMeta = {
  caseId: string; stratum: string; source: { runId: number | null; prNumber: number | null; event: string | null };
  baseSha: string; headSha: string; originalOutcome: string | null; contextBytes: number;
};

const clone = () => join(benchHome(), "source-repo");
function git(...a: string[]): string {
  const r = Bun.spawnSync(["git", ...a], { cwd: clone(), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}
const show = (sha: string, path: string) => { try { return git("show", `${sha}:${path}`); } catch { return null; } };

/** Caller-workflow inputs at `sha`, over the reusable workflow's defaults. */
export function scopeAt(sha: string): ScopeManifest {
  const wf = show(sha, ".github/workflows/docs-sentinel.yml");
  const w = wf ? (Bun.YAML.parse(wf) as any)?.jobs?.["docs-sentinel"]?.with ?? {} : {};
  return {
    allowlist: w["allowlist-regex"] ?? DEFAULTS.allowlist, denylist: w["denylist-regex"] ?? DEFAULTS.denylist,
    fileBudget: Number(w["file-budget"] ?? DEFAULTS.fileBudget), lineBudget: Number(w["line-budget"] ?? DEFAULTS.lineBudget),
    diffExclude: w["diff-exclude"] ?? DEFAULTS.diffExclude,
    commitBodyLineLength: Number(w["commit-body-line-length"] ?? DEFAULTS.commitBodyLineLength),
  };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

async function freezeCase(caseId: string, stratum: string, baseSha: string, headSha: string, src: CaseMeta["source"],
  originalOutcome: string | null) {
  const dir = join(benchHome(), "corpus", caseId);
  assertPrivate(dir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });
  const scope = scopeAt(headSha);
  const policy = show(headSha, ".github/docs-sentinel/policy.md");
  if (!policy) throw new Error(`${caseId}: no policy.md at ${headSha}`);

  // context.md exactly as the CURRENT engine builds it, on an isolated sandbox.
  const sb = await makeSandbox({ sourceRepo: clone(), baseSha, headSha, runDir: mkdtempSync(join(tmpdir(), "freeze-")) });
  const r = Bun.spawnSync(["bash", join(publicRoot(), "engine", "build-context.sh")], { cwd: sb.worktree,
    env: sb.env({ RANGE: "origin/main...HEAD", DIFF_EXCLUDE: scope.diffExclude }), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${caseId}: build-context failed: ${r.stderr}`);
  const context = readFileSync(join(sb.worktree, ".docs-sentinel-context.md"));
  rmSync(dirname(sb.worktree), { recursive: true, force: true });

  // Evidence for the judge: every in-scope doc at head.
  const allow = new RegExp(scope.allowlist), deny = new RegExp(scope.denylist);
  for (const f of git("ls-tree", "-r", "--name-only", headSha).split("\n").filter(Boolean)) {
    if (!allow.test(f) || deny.test(f)) continue;
    const body = show(headSha, f);
    if (body === null) continue;
    mkdirSync(dirname(join(dir, "evidence", f)), { recursive: true });
    writeFileSync(join(dir, "evidence", f), body);
  }
  const meta: CaseMeta = { caseId, stratum, source: src, baseSha, headSha, originalOutcome, contextBytes: context.length };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  writeFileSync(join(dir, "scope.json"), JSON.stringify(scope, null, 2));
  writeFileSync(join(dir, "policy.md"), policy);
  writeFileSync(join(dir, "context.md"), context);
  console.log(`${caseId}: frozen (${context.length} B context)`);
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const opt = (k: string) => (a.includes(k) ? a[a.indexOf(k) + 1] : undefined);
  const caseId = opt("--id")!, stratum = opt("--stratum") ?? "unknown";
  if (cmd === "freeze") {
    const runId = Number(a[0]);
    const c: Candidate | undefined = JSON.parse(readFileSync(join(benchHome(), "candidates.json"), "utf8"))
      .find((x: Candidate) => x.runId === runId);
    if (!c) throw new Error(`run ${runId} not in candidates.json`);
    if (c.event !== "pull_request") throw new Error("only pull_request runs are frozen (push uses the fixed range)");
    const exclude = (why: string) => {
      appendFileSync(join(benchHome(), "excluded.json"), JSON.stringify({ runId, caseId, why }) + "\n");
      console.error(`${caseId}: EXCLUDED: ${why}`); process.exit(3);
    };
    try { git("cat-file", "-e", `${c.headSha}^{commit}`); } catch { exclude("head commit unrecoverable"); }
    const baseTip = git("rev-list", "-1", "--first-parent", `--before=${c.createdAt}`, `origin/${c.baseRef ?? "main"}`).trim();
    const baseSha = git("merge-base", baseTip, c.headSha).trim();
    const files = git("diff", "--name-only", "--diff-filter=ACMR", `${baseSha}...${c.headSha}`).split("\n").filter(Boolean);
    if (!sameSet(files, c.changedFiles)) exclude(`changed files differ from the gate log (${files.length} vs ${c.changedFiles.length})`);
    await freezeCase(caseId, stratum, baseSha, c.headSha,
      { runId, prNumber: c.prNumber, event: c.event }, c.originalOutcome);
  } else if (cmd === "construct") {
    const base = opt("--base")!, patch = opt("--patch")!;
    const branch = `bench/${caseId}`;
    git("worktree", "add", "-q", "-f", "-B", branch, join(tmpdir(), `construct-${caseId}`), base);
    const wt = join(tmpdir(), `construct-${caseId}`);
    const run = (...c: string[]) => {
      const r = Bun.spawnSync(c, { cwd: wt, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`${c.join(" ")}: ${r.stderr}`);
    };
    run("git", "apply", patch);
    run("git", "-c", "user.email=bench@localhost", "-c", "user.name=bench", "commit", "-qam", `bench: ${caseId}`);
    const head = git("rev-parse", branch).trim();
    git("worktree", "remove", "--force", wt);
    await freezeCase(caseId, stratum, base, head, { runId: null, prNumber: null, event: null }, null);
  } else {
    console.error("usage: corpus.ts freeze <runId> --id <id> --stratum <s> | construct --id <id> --base <sha> --patch <f> --stratum <s>");
    process.exit(2);
  }
}

if (import.meta.main) await main();
