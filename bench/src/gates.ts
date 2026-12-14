import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type GateOpts = { file: string; deps: string[] };

function walk(p: string, out: string[]) {
  if (!existsSync(p)) return;
  if (statSync(p).isDirectory()) {
    for (const f of readdirSync(p).sort()) if (f !== "node_modules" && f !== ".tools") walk(join(p, f), out);
  } else out.push(p);
}

/** sha256 over every file under `deps` (path + content), so any code, config or corpus change shows. */
export function hashDeps(deps: string[]): string {
  const h = createHash("sha256");
  const files: string[] = [];
  for (const d of deps) walk(d, files);
  for (const f of files) { h.update(f); h.update("\0"); h.update(readFileSync(f)); h.update("\0"); }
  return h.digest("hex");
}

const load = (file: string): Record<string, { passed: boolean; hash: string; at: string }> =>
  existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};

export function stamp(gate: string, passed: boolean, o: GateOpts): void {
  const g = load(o.file);
  g[gate] = { passed, hash: hashDeps(o.deps), at: new Date().toISOString() };
  writeFileSync(o.file, JSON.stringify(g, null, 2));
}

export function requireGates(gates: string[], o: GateOpts): void {
  const g = load(o.file), now = hashDeps(o.deps);
  for (const name of gates) {
    const s = g[name];
    if (!s || !s.passed) throw new Error(`gate ${name} has not passed`);
    if (s.hash !== now) throw new Error(`gate ${name} is stale: code, config or corpus changed since it passed`);
  }
}
