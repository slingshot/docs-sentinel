import { test, expect } from "bun:test";
import { join } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { Ledger } from "../src/ledger";
import { runMatrix, shuffle, expand, type Entry } from "../src/run";
import { stamp, requireGates, hashDeps } from "../src/gates";
import { tmp } from "./helpers";

const entries = (n: number): Entry[] =>
  Array.from({ length: n }, (_, i) => ({ caseId: `c${i}`, harness: "claude-code", model: "glm-5.3-flash", trial: 1 }));

test("stops scheduling once the ledger refuses a reservation", async () => {
  const ledger = new Ledger(join(tmp(), "l.json"), 10);
  const ran: string[] = [];
  const r = await runMatrix(entries(10), { ledger, concurrency: 2, estimateUsd: () => 3,
    runOne: async (e) => { ran.push(e.caseId); return { costUsd: 3, executionFailed: false }; } });
  expect(ran.length).toBe(3);
  expect(r.stoppedBy).toBe("budget");
});

test("aborts after 3 consecutive execution failures", async () => {
  const ledger = new Ledger(join(tmp(), "l.json"), 100);
  let n = 0;
  const r = await runMatrix(entries(10), { ledger, concurrency: 1, estimateUsd: () => 1,
    runOne: async () => { n++; return { costUsd: 0.1, executionFailed: true }; } });
  expect(n).toBe(3);
  expect(r.stoppedBy).toBe("failures");
});

test("a success resets the consecutive-failure count", async () => {
  const ledger = new Ledger(join(tmp(), "l.json"), 100);
  let n = 0;
  const r = await runMatrix(entries(6), { ledger, concurrency: 1, estimateUsd: () => 1,
    runOne: async () => ({ costUsd: 0.1, executionFailed: ++n % 3 !== 0 }) });
  expect(r.stoppedBy).toBe(null);
  expect(n).toBe(6);
});

test("shuffle is deterministic for a seed", () => {
  const a = shuffle(entries(20), 42).map((e) => e.caseId);
  expect(shuffle(entries(20), 42).map((e) => e.caseId)).toEqual(a);
  expect(shuffle(entries(20), 7).map((e) => e.caseId)).not.toEqual(a);
});

test("requireGates throws once a dependency changes after the stamp", () => {
  const dir = tmp();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "1");
  const file = join(dir, "gates.json");
  const deps = [join(dir, "src")];
  stamp("G1", true, { file, deps });
  expect(() => requireGates(["G1"], { file, deps })).not.toThrow();
  expect(() => requireGates(["G2"], { file, deps })).toThrow(/G2/);
  writeFileSync(join(dir, "src", "a.ts"), "2");
  expect(() => requireGates(["G1"], { file, deps })).toThrow(/stale/);
  expect(hashDeps(deps)).toHaveLength(64);
});

test("expand resolves private placeholders and fails loudly when one is missing", () => {
  const spec = [{ cases: ["__A_CASES__"], harnesses: ["claude-code", "__SECOND_HARNESS__"], models: ["m"], trials: 2 }];
  const e = expand(spec, { A_CASES: ["x", "y"], SECOND_HARNESS: "pi" });
  expect(e.length).toBe(8);
  expect(new Set(e.map((x) => x.harness))).toEqual(new Set(["claude-code", "pi"]));
  expect(() => expand(spec, {})).toThrow(/A_CASES/);
});
