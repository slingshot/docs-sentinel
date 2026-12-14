import { test, expect } from "bun:test";
import { score, type Expected, type Verdict } from "../src/score";

const exp = (ws: number[]): Expected => ({ required: ws.map((w, i) => ({ id: `r${i + 1}`, doc: "README.md", claim: "", truth: "", evidence: "", weight: w })),
  optional: [], forbidden: [], needs_human_ok: [] });
const v = (required: [string, "hit" | "partial" | "miss"][], claims: Verdict["claims"][number]["label"][]): Verdict =>
  ({ required: required.map(([id, label]) => ({ id, label })), claims: claims.map((label) => ({ doc: "README.md", text: "", label })) });

test("recall weights hits and half-credits partials", () => {
  expect(score(exp([1, 1]), v([["r1", "hit"], ["r2", "partial"]], ["correct"]), { executionDegraded: false }).recall).toBe(0.75);
});

test("precision penalises wrong claims twice", () => {
  expect(score(exp([1]), v([["r1", "hit"]], ["correct", "wrong"]), { executionDegraded: false }).precision).toBeCloseTo(1 / 3);
});

test("optional claims are never penalised; unneeded costs half", () => {
  expect(score(exp([1]), v([["r1", "hit"]], ["correct", "optional"]), { executionDegraded: false }).precision).toBe(1);
  expect(score(exp([1]), v([["r1", "hit"]], ["correct", "unneeded"]), { executionDegraded: false }).precision).toBeCloseTo(1 / 1.5);
});

test("P = R = 0 gives quality 0, not NaN", () => {
  const s = score(exp([1]), v([["r1", "miss"]], ["wrong"]), { executionDegraded: false });
  expect(s.quality).toBe(0);
});

test("no-drift case with no edits: precision 1, quality 1, recall null", () => {
  const s = score(exp([]), v([], []), { executionDegraded: false });
  expect(s).toEqual({ recall: null, precision: 1, quality: 1 });
});

test("a forbidden claim on a no-drift case scores precision 1/3 when alongside one correct claim", () => {
  expect(score(exp([]), v([], ["correct", "forbidden"]), { executionDegraded: false }).precision).toBeCloseTo(1 / 3);
});

test("execution-degraded runs score 0", () => {
  expect(score(exp([1]), v([["r1", "hit"]], ["correct"]), { executionDegraded: true }).quality).toBe(0);
});

test("F1 combines precision and recall when items are required", () => {
  const s = score(exp([1, 1]), v([["r1", "hit"], ["r2", "miss"]], ["correct"]), { executionDegraded: false });
  expect(s.quality).toBeCloseTo((2 * 1 * 0.5) / 1.5);
});

import { pareto } from "../src/report";
test("pareto keeps only configs no other config beats on both cost and quality", () => {
  expect(pareto([{ key: "a", cost: 1, quality: 0.9 }, { key: "b", cost: 2, quality: 0.8 }, { key: "c", cost: 0.5, quality: 0.5 }]).sort())
    .toEqual(["a", "c"]);
});
