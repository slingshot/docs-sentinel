import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { normalize, extractTexts } from "../src/shims/normalize";
import { publicRoot } from "../src/paths";
import { tmp } from "./helpers";

const engine = (s: string) => join(publicRoot(), "engine", s);
function runEngine(script: string, stream: string) {
  const f = join(tmp(), "stream.jsonl");
  writeFileSync(f, stream);
  return spawnSync("bash", [engine(script)], { env: { ...process.env, STREAM_PATH: f }, encoding: "utf8" });
}
const FENCED = "<docs-sentinel-summary>\nNo documentation updates needed — nothing drifted.\n</docs-sentinel-summary>";

test("a normalized successful run classifies as ok", () => {
  const r = runEngine("classify-run.sh", normalize(["thinking out loud", FENCED], true));
  expect(r.stdout.trim()).toBe("ok");
});

test("extract-summary finds the fence in the second-to-last message when the last is a sign-off", () => {
  const r = runEngine("extract-summary.sh", normalize([FENCED, "Done."], true));
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("No documentation updates needed");
});

test("a failed harness run does not classify as ok", () => {
  const r = runEngine("classify-run.sh", normalize([FENCED], false));
  expect(r.status).toBe(1);
});

test("extractTexts pulls assistant text from opencode events", () => {
  const ev = [
    { type: "step_start", part: {} },
    { type: "text", part: { type: "text", text: "first" } },
    { type: "tool_use", part: { tool: "read" } },
    { type: "text", part: { type: "text", text: FENCED } },
  ].map((e) => JSON.stringify(e)).join("\n");
  expect(extractTexts("opencode", ev)).toEqual(["first", FENCED]);
});

test("extractTexts pulls assistant text from pi message_end events, skipping thinking and tool calls", () => {
  const ev = [
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "prompt" }] } },
    { type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: "hmm" }, { type: "toolCall", name: "read" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: FENCED }], stopReason: "stop" } },
    { type: "agent_end" },
  ].map((e) => JSON.stringify(e)).join("\n");
  expect(extractTexts("pi", ev)).toEqual([FENCED]);
});
