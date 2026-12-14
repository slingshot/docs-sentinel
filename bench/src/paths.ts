import { resolve, sep, dirname } from "node:path";
import { realpathSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** Private benchmark home: the source-repo clone, corpus, runs and results live here. */
export function benchHome(): string {
  const h = process.env.BENCH_HOME;
  if (!h) throw new Error("BENCH_HOME is not set (expected ~/Scratch/docs-sentinel-bench)");
  return h;
}

let root: string | undefined;
/** Root of the PUBLIC docs-sentinel checkout that contains this file. */
export function publicRoot(): string {
  if (!root) {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error("cannot locate the docs-sentinel checkout");
    root = realpathSync(r.stdout.trim());
  }
  return root;
}

function real(p: string): string {
  // Resolve symlinks on the longest existing prefix so a not-yet-created path still compares correctly.
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur); }
  return resolve(realpathSync(cur), ...tail);
}

/** Throws if `p` is inside the public repo: private data must never land there. */
export function assertPrivate(p: string): void {
  const r = publicRoot();
  const rp = real(p);
  if (rp === r || rp.startsWith(r + sep)) throw new Error(`refusing to write private data inside the public repo: ${p}`);
}
