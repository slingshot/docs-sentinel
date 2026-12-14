import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, assertNotBypassed, BypassError } from "../src/sandbox";
import { git, syntheticRepo, tmp } from "./helpers";

test("worktree contains only the case's history and resolves origin/main...HEAD", async () => {
  const r = syntheticRepo();
  const sb = await makeSandbox({ sourceRepo: r.dir, baseSha: r.baseSha, headSha: r.headSha, runDir: tmp("run-") });
  expect(git(sb.worktree, "rev-parse", "HEAD")).toBe(r.headSha);
  expect(git(sb.worktree, "log", "--all", "--format=%H")).not.toContain(r.siblingSha);
  expect(git(sb.worktree, "diff", "--name-only", "origin/main...HEAD").split("\n").sort())
    .toEqual(["package.json", "src/app.ts"]);
});

test("env() starts empty: no parent ANTHROPIC/CLAUDE vars leak in", async () => {
  const r = syntheticRepo();
  process.env.ANTHROPIC_API_KEY = "leak"; process.env.CLAUDE_CODE_EFFORT_LEVEL = "leak";
  const sb = await makeSandbox({ sourceRepo: r.dir, baseSha: r.baseSha, headSha: r.headSha, runDir: tmp("run-") });
  const env = sb.env({ FOO: "bar" });
  delete process.env.ANTHROPIC_API_KEY; delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  expect(env.HOME).toBe(sb.home);
  expect(env.RUNNER_TEMP).toBe(sb.runnerTemp);
  expect(env.CLAUDE_CONFIG_DIR.startsWith(sb.home)).toBe(true);
  expect(env.FOO).toBe("bar");
});

test("assertNotBypassed throws on an empty proxy log", () => {
  const f = join(tmp(), "proxy.jsonl");
  writeFileSync(f, "");
  expect(() => assertNotBypassed(f)).toThrow(BypassError);
  writeFileSync(f, '{"generationId":"gen-1"}\n');
  expect(() => assertNotBypassed(f)).not.toThrow();
});

test("env() PATH resolves version-manager shims, so tools work under the sandbox HOME", async () => {
  const r = syntheticRepo();
  const sb = await makeSandbox({ sourceRepo: r.dir, baseSha: r.baseSha, headSha: r.headSha, runDir: tmp("run-") });
  const env = sb.env({});
  expect(env.PATH).not.toContain("/shims");
  const out = Bun.spawnSync(["bash", "-c", "echo '{\"a\":1}' | jq -c .a"], { env });
  expect(out.stdout.toString().trim()).toBe("1");
});
