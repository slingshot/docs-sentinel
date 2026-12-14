import { chmodSync, cpSync, mkdtempSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import type { Sandbox } from "./sandbox";
import { publicRoot } from "./paths";

export type ScopeManifest = {
  allowlist: string; denylist: string; fileBudget: number; lineBudget: number;
  diffExclude: string; commitBodyLineLength: number;
};
export type Capture = { patch: string; files: string[]; untracked: string[] };
export type AuditOutcome = {
  degraded: "" | "hygiene" | "execution"; degradedReason: string; attempts: number; wallMs: number;
  attempted: Capture; retained: Capture; guardrail: { passed: boolean; log: string };
  committedEdits: boolean; summary: string;
};

const RANGE = "origin/main...HEAD";
const CONTEXT_FILE = ".docs-sentinel-context.md";
const WALL_CAP_MS = 20 * 60 * 1000; // production step timeout, covering both attempts

const engineDir = () => join(publicRoot(), "engine");

/** Git hardening for every git call made after the agent ran (ours and the engine's guardrail). Those
 *  calls also run against a pristine snapshot of .git (see runAudit), never the agent-writable one;
 *  these overrides additionally neutralise global/system config and attribute sources. */
export const GIT_HARDEN: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  // diff.external is deliberately absent: an empty override makes git try to exec "" and die. Our own
  // diffs pass --no-ext-diff, and the guardrail reads only the pristine GIT_DIR's config.
  GIT_CONFIG_COUNT: "4",
  GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath", GIT_CONFIG_VALUE_1: "/dev/null",
  GIT_CONFIG_KEY_2: "core.pager", GIT_CONFIG_VALUE_2: "cat",
  GIT_CONFIG_KEY_3: "core.attributesFile", GIT_CONFIG_VALUE_3: "/dev/null",
};

type Env = Record<string, string>;
function sh(cwd: string, cmd: string[], env: Env) {
  return spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}
const gitOut = (cwd: string, env: Env, ...a: string[]) =>
  sh(cwd, ["git", "--no-pager", ...a.flatMap((x, i) => (i === 0 && x === "diff" ? ["diff", "--no-ext-diff", "--no-textconv"] : [x]))], env).stdout ?? "";
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

/** Everything the agent changed relative to the audited head: tracked diffs, commits it made, and
 *  untracked files (minus the engine's own context file). */
function capture(wt: string, env: Env, headSha: string): Capture {
  const untracked = lines(gitOut(wt, env, "ls-files", "--others", "--exclude-standard")).filter((f) => f !== CONTEXT_FILE);
  // Intent-to-add makes untracked files show up in the patch without staging their content.
  if (untracked.length) sh(wt, ["git", "add", "-N", "--", ...untracked], env);
  const patch = gitOut(wt, env, "diff", headSha);
  const files = lines(gitOut(wt, env, "diff", "--name-only", headSha));
  if (untracked.length) sh(wt, ["git", "reset", "-q", "--", ...untracked], env);
  return { patch, files, untracked };
}

function readOutputs(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const l of readFileSync(file, "utf8").split("\n")) {
    const i = l.indexOf("=");
    if (i > 0) out[l.slice(0, i)] = l.slice(i + 1); // last write wins, like GITHUB_OUTPUT
  }
  return out;
}

/** Run one audit through the UNCHANGED production engine, then capture attempted → guardrail → retained. */
export async function runAudit(opts: {
  sandbox: Sandbox; promptPath: string; auditorBin: string; harnessEnv: Record<string, string>;
  scope: ScopeManifest; headSha: string; outDir: string; wallCapMs?: number;
}): Promise<AuditOutcome> {
  const { sandbox: sb, scope, headSha, outDir } = opts;
  const wt = sb.worktree;
  mkdirSync(outDir, { recursive: true });
  const ghOut = join(sb.runnerTemp, "gh_output");
  const stepSum = join(sb.runnerTemp, "step_summary");
  writeFileSync(ghOut, ""); writeFileSync(stepSum, "");

  const env = sb.env({
    ...opts.harnessEnv,
    ENGINE_DIR: engineDir(), PROMPT_PATH: opts.promptPath, RANGE, DIFF_EXCLUDE: scope.diffExclude,
    GITHUB_OUTPUT: ghOut, GITHUB_STEP_SUMMARY: stepSum, AUDITOR_BIN: opts.auditorBin,
    ...GIT_HARDEN,
  });

  const ctx = sh(wt, ["bash", join(engineDir(), "build-context.sh")], env);
  if (ctx.status !== 0) throw new Error(`build-context failed: ${ctx.stderr}${ctx.stdout}`);

  // Snapshot the whole .git before the agent runs, outside the worktree. Every post-run git call uses
  // this pristine GIT_DIR with the agent's files as GIT_WORK_TREE, so nothing the agent wrote under
  // .git (config, filters, hooks, symlinks, commondir, commits) is ever read or followed.
  // Outside the run dir; docker-run agents cannot reach it at all.
  const pristine = join(mkdtempSync(join(tmpdir(), "bench-pristine-")), "git");
  cpSync(join(wt, ".git"), pristine, { recursive: true, verbatimSymlinks: true });
  const pristineHead = readFileSync(join(pristine, "HEAD"), "utf8");

  // The engine's own git calls (rev-parse, diff, reset/clean between attempts) also use the pristine
  // GIT_DIR: a filter or diff driver the agent plants in its .git would otherwise run on the host,
  // which for a containerised agent is an escape. The harness itself still sees its own .git: the
  // wrapper drops GIT_DIR/GIT_WORK_TREE before exec, and lives outside anything an agent can reach.
  const harnessBin = join(dirname(pristine), "harness");
  writeFileSync(harnessBin, `#!/usr/bin/env bash\nexec env -u GIT_DIR -u GIT_WORK_TREE ${JSON.stringify(opts.auditorBin)} "$@"\n`);
  chmodSync(harnessBin, 0o755);
  const engineEnv: Env = { ...env, GIT_DIR: pristine, GIT_WORK_TREE: wt, AUDITOR_BIN: harnessBin };

  const t0 = Date.now();
  // Own process group, so the wall cap kills the harness and every child it spawned, not just bash.
  const proc = spawn("bash", [join(engineDir(), "run-auditor.sh")], { cwd: wt, env: engineEnv, detached: true,
    stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  proc.stdout!.on("data", (d) => { stdout += d; });
  proc.stderr!.on("data", (d) => { stderr += d; });
  const killGroup = () => { try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* already gone */ } };
  const killer = setTimeout(() => { timedOut = true; killGroup(); }, opts.wallCapMs ?? WALL_CAP_MS);
  const rc: number = await new Promise((res) => proc.on("close", (code) => res(code ?? 137)));
  clearTimeout(killer);
  killGroup(); // stragglers that outlived a normal exit
  if (timedOut) stderr += "\n[bench] wall cap reached: process group killed";
  const wallMs = Date.now() - t0;
  writeFileSync(join(outDir, "auditor.log"), stdout + "\n--- stderr ---\n" + stderr);

  const trusted: Env = sb.env({ ...GIT_HARDEN, GIT_DIR: pristine, GIT_WORK_TREE: wt });

  // Process status decides first; GITHUB_OUTPUT is agent-writable, so only known values are trusted.
  const o = readOutputs(ghOut);
  let degraded: AuditOutcome["degraded"];
  let degradedReason = o.degraded_reason ?? "";
  if (timedOut || rc !== 0) {
    degraded = "execution"; degradedReason = timedOut ? "wall cap reached" : `run-auditor exited ${rc}`;
  } else if (o.degraded === "" || o.degraded === "hygiene" || o.degraded === "execution") {
    degraded = o.degraded;
  } else {
    degraded = "execution"; degradedReason = `unrecognised degraded value '${o.degraded ?? "(missing)"}'`;
  }
  const attempts = readdirSync(sb.runnerTemp).filter((f) => /^auditor-stream-\d+\.jsonl$/.test(f)).length;
  for (const f of readdirSync(sb.runnerTemp)) {
    if (/^(auditor-(stream|stderr)|raw-[a-z-]+|opencode-events|mini-traj)-\d+\./.test(f)) writeFileSync(join(outDir, f), readFileSync(join(sb.runnerTemp, f)));
  }
  const summary = o.summary_path && existsSync(o.summary_path) ? readFileSync(o.summary_path, "utf8") : "";

  // 1. Attempted state, before the guardrail can revert anything.
  // Read as plain data, never via git: did the agent move its own HEAD (i.e. commit)? Committed edits
  // are still in the working tree, so the pristine-index diff below sees them either way.
  const agentHead = join(wt, ".git", "HEAD");
  const committedEdits = !(existsSync(agentHead) && lstatSync(agentHead).isFile()
    && readFileSync(agentHead, "utf8") === pristineHead);
  const attempted = capture(wt, trusted, headSha);

  // An incomplete run ships nothing in production (run-auditor.sh resets the tree). A killed run never
  // got that far, so enforce it here before the guardrail sees anything.
  if (degraded === "execution") {
    sh(wt, ["git", "reset", "-q", "--hard", headSha], trusted);
    sh(wt, ["git", "clean", "-qfd", "-e", CONTEXT_FILE], trusted);
  }

  // 2. Production guardrail.
  const g = sh(wt, ["bash", join(engineDir(), "guardrail.sh")], {
    ...env, ...GIT_HARDEN, GIT_DIR: pristine, GIT_WORK_TREE: wt, ALLOW: scope.allowlist, DENY: scope.denylist,
    FILE_BUDGET: String(scope.fileBudget), LINE_BUDGET: String(scope.lineBudget),
  });
  const guardrail = { passed: g.status === 0, log: (g.stdout ?? "") + (g.stderr ?? "") };

  // 3. Retained state: what production would actually ship.
  const retained = capture(wt, trusted, headSha);

  const outcome: AuditOutcome = { degraded, degradedReason, attempts, wallMs, attempted, retained, guardrail,
    committedEdits, summary };
  writeFileSync(join(outDir, "attempted.patch"), attempted.patch);
  writeFileSync(join(outDir, "retained.patch"), retained.patch);
  writeFileSync(join(outDir, "summary.md"), summary);
  writeFileSync(join(outDir, "audit.json"), JSON.stringify({ ...outcome, attempted: { ...attempted, patch: undefined },
    retained: { ...retained, patch: undefined } }, null, 2));
  return outcome;
}
