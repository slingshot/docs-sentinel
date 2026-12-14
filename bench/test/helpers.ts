import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";

export const tmp = (p = "bench-") => mkdtempSync(join(tmpdir(), p));

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export function write(root: string, rel: string, text: string) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** Synthetic repo: base commit, a sibling branch commit, and a head commit changing src/app.ts + scripts. */
export function syntheticRepo() {
  const dir = tmp("src-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@e.st"); git(dir, "config", "user.name", "T");
  write(dir, "README.md", "# demo\nRuns on port 3000.\n");
  write(dir, "src/app.ts", "export const port = 3000;\n");
  write(dir, "package.json", '{"scripts":{"dev":"run -p 3000"}}\n');
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");
  const baseSha = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-qb", "sibling");
  write(dir, "SECRET.md", "earlier bot fix\n"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "sibling");
  const siblingSha = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main"); git(dir, "checkout", "-qb", "feature");
  write(dir, "src/app.ts", "export const port = 4000;\n");
  write(dir, "package.json", '{"scripts":{"dev":"run -p 4000"}}\n');
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "change port");
  const headSha = git(dir, "rev-parse", "HEAD");
  return { dir, baseSha, headSha, siblingSha };
}
