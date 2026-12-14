import { test, expect } from "bun:test";
import { parseGateLog, parseContextBytes } from "../src/harvest";

const P = "docs-sentinel / Gate\tUNKNOWN STEP\t2026-12-11T23:35:29.5051396Z ";
const LOG = [
  `${P}##[group]Run set -euo pipefail`,
  `${P}\u001b[36;1mecho "Changed files in $RANGE:"; echo "$CHANGED"\u001b[0m`,
  `${P}Changed files in origin/main...HEAD:`,
  `${P}apps/web/package.json`,
  `${P}src/app.ts`,
  `${P}README.md`,
  `${P}Source-level changes detected — running auditor.`,
  `docs-sentinel / Audit & fix docs (PR)\tUNKNOWN STEP\t2026-12-11T23:35:44.98Z Wrote .docs-sentinel-context.md (88123 bytes).`,
].join("\n");

test("parseGateLog extracts the resolved range and changed files, ignoring the echoed script", () => {
  expect(parseGateLog(LOG)).toEqual({ range: "origin/main...HEAD",
    changedFiles: ["apps/web/package.json", "src/app.ts", "README.md"] });
});

test("parseGateLog returns null when the gate never listed files", () => {
  expect(parseGateLog(`${P}MODEL_API_KEY is not configured — skipping the docs audit.`)).toBeNull();
});

test("parseContextBytes reads the context size the auditor saw", () => {
  expect(parseContextBytes(LOG)).toBe(88123);
});
