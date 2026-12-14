import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export type Sandbox = {
  worktree: string;
  home: string;
  runnerTemp: string;
  env(extra: Record<string, string>): Record<string, string>;
};

export class BypassError extends Error {}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

const TOOLS = ["git", "jq", "bash", "node", "npm", "bun", "python3", "docker", "rg", "gh"];
let cachedPath: string | undefined;
/** The host PATH with version-manager shim dirs (mise, asdf…) replaced by the real install dirs of the
 *  tools the engine and harnesses need: shims resolve versions from $HOME config, which the sandbox
 *  HOME does not have. */
export function sandboxPath(): string {
  if (cachedPath) return cachedPath;
  const host = (process.env.PATH ?? "/usr/bin:/bin").split(":");
  const real: string[] = [];
  for (const t of TOOLS) {
    const w = spawnSync("bash", ["-lc", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    if (!w) continue;
    let p = w;
    if (w.includes("/shims/")) p = spawnSync("mise", ["which", t], { encoding: "utf8" }).stdout.trim() || "";
    if (p && !p.includes("/shims/")) real.push(p.slice(0, p.lastIndexOf("/")));
  }
  cachedPath = [...new Set([...real, ...host.filter((d) => !d.includes("/shims"))])].join(":");
  return cachedPath;
}

/** A fresh repo holding only the case's base and head history (no other refs, so `git log --all`
 *  cannot reveal other runs or earlier bot fixes), checked out detached at head, with origin/main at
 *  base so the production PR range `origin/main...HEAD` resolves as it did in CI. */
export async function makeSandbox(opts: { sourceRepo: string; baseSha: string; headSha: string; runDir: string }):
  Promise<Sandbox> {
  const worktree = join(opts.runDir, "work");
  const home = join(opts.runDir, "home");
  const runnerTemp = join(opts.runDir, "tmp");
  for (const d of [worktree, home, runnerTemp]) mkdirSync(d, { recursive: true });

  spawnSync("git", ["config", "uploadpack.allowAnySHA1InWant", "true"], { cwd: opts.sourceRepo });
  git(worktree, "init", "-q", "-b", "bench");
  git(worktree, "fetch", "-q", "--no-tags", opts.sourceRepo, opts.headSha, opts.baseSha);
  git(worktree, "update-ref", "refs/remotes/origin/main", opts.baseSha);
  git(worktree, "checkout", "-q", "--detach", opts.headSha);
  git(worktree, "config", "user.email", "bench@localhost");
  git(worktree, "config", "user.name", "bench");

  return {
    worktree, home, runnerTemp,
    env(extra) {
      return {
        PATH: sandboxPath(),
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CODEX_HOME: join(home, ".codex"),
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        RUNNER_TEMP: runnerTemp,
        TZ: "UTC",
        LANG: "C.UTF-8",
        ...extra,
      };
    },
  };
}

/** An OpenRouter-routed run that never touched the proxy went somewhere else (e.g. a logged-in
 *  subscription). Its cost and its model are unknown, so the run is invalid. */
export function assertNotBypassed(proxyLog: string): void {
  const n = existsSync(proxyLog) ? readFileSync(proxyLog, "utf8").split("\n").filter(Boolean).length : 0;
  if (n === 0) throw new BypassError(`no requests reached the proxy (${proxyLog}): harness bypassed it`);
}
