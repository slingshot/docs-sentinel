export type Expected = {
  required: { id: string; doc: string; claim: string; truth: string; evidence: string; weight: number }[];
  optional: { id?: string; doc: string; note?: string }[];
  forbidden: { id?: string; doc: string; note?: string }[];
  needs_human_ok: string[];
};
export type ClaimLabel = "correct" | "optional" | "unneeded" | "wrong" | "unrelated" | "forbidden";
export type Verdict = {
  required: { id: string; label: "hit" | "partial" | "miss" }[];
  claims: { doc: string; text: string; label: ClaimLabel }[];
};
export type Score = { recall: number | null; precision: number; quality: number };

/** The spec's quality formula (design.md, "Scoring"). */
export function score(exp: Expected, v: Verdict, run: { executionDegraded: boolean }): Score {
  const w = new Map(exp.required.map((r) => [r.id, r.weight]));
  for (const [id, wt] of w) if (!(wt > 0) || !Number.isFinite(wt)) throw new Error(`required ${id} needs a positive weight`);
  const total = [...w.values()].reduce((a, b) => a + b, 0);
  let recall: number | null = null;
  if (total > 0) {
    let got = 0;
    for (const r of v.required) got += (w.get(r.id) ?? 0) * (r.label === "hit" ? 1 : r.label === "partial" ? 0.5 : 0);
    recall = got / total;
  }
  const n = (l: ClaimLabel) => v.claims.filter((c) => c.label === l).length;
  const good = n("correct") + n("optional");
  const denom = good + 0.5 * n("unneeded") + n("unrelated") + 2 * n("wrong") + 2 * n("forbidden");
  const precision = denom === 0 ? 1 : good / denom;
  if (run.executionDegraded) return { recall: recall === null ? null : 0, precision: 0, quality: 0 };
  const quality = recall === null ? precision : precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { recall, precision, quality };
}
