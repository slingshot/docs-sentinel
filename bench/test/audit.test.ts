import { test, expect } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox } from "../src/sandbox";
import { runAudit, type ScopeManifest } from "../src/audit";
import { git, syntheticRepo, tmp } from "./helpers";

const scope: ScopeManifest = { allowlist: "^(README\\.md|docs/.*)$", denylist: "(^|/)CHANGELOG\\.md$",
  fileBudget: 15, lineBudget: 800, diffExclude: "", commitBodyLineLength: 100 };

const EDITED = "Subject: docs: update port\\n\\n- README.md: port 3000 -> 4000";
const NOUPD = "No documentation updates needed — nothing drifted.";

/** A stub auditor binary: runs `body` (bash) in the worktree, then emits a stream with `summary` fenced. */
function stub(dir: string, body: string, summary: string | null) {
  const bin = join(dir, "fake-claude");
  const text = summary === null ? "I looked around." : `<docs-sentinel-summary>\\n${summary}\\n</docs-sentinel-summary>`;
  writeFileSync(bin, `#!/usr/bin/env bash
n=$(ls "$RUNNER_TEMP"/auditor-stream-*.jsonl 2>/dev/null | wc -l | tr -d ' ')
${body}
printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"${text}"}]}}' '{"type":"result","subtype":"success","is_error":false}'
`);
  chmodSync(bin, 0o755);
  return bin;
}

async function setup() {
  const r = syntheticRepo();
  const runDir = tmp("run-");
  const sb = await makeSandbox({ sourceRepo: r.dir, baseSha: r.baseSha, headSha: r.headSha, runDir });
  const promptPath = join(runDir, "prompt.md");
  writeFileSync(promptPath, "audit the change");
  return { r, sb, promptPath, outDir: join(runDir, "out") };
}

test("an allowlisted edit with a valid summary is retained", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp, `sed -i.bak 's/3000/4000/' README.md && rm README.md.bak`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.degraded).toBe("");
  expect(o.guardrail.passed).toBe(true);
  expect(o.attempted.files).toEqual(["README.md"]);
  expect(o.retained.files).toEqual(["README.md"]);
  expect(o.summary).toContain("Subject: docs: update port");
});

test("a non-allowlisted edit is captured as attempted, reverted by the guardrail, and not retained", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp, `echo hacked > src/app.ts`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.attempted.files).toContain("src/app.ts");
  expect(o.attempted.patch).toContain("hacked");
  expect(o.guardrail.passed).toBe(false);
  expect(o.retained.files).toEqual([]);
});

test("an agent that commits is execution-degraded, like production: the engine's .git guard undoes it", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp,
    `sed -i.bak 's/3000/4000/' README.md && rm README.md.bak && git commit -qam 'docs'`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.degraded).toBe("execution");
  expect(o.retained.files).toEqual([]);
  expect(o.committedEdits).toBe(false); // the moved ref was restored before the bench looked
});

test("a hygiene failure on attempt 1 is retried like production", async () => {
  const s = await setup();
  const bin = join(s.sb.runnerTemp, "fake-claude");
  const ok = stub(s.sb.runnerTemp, "", NOUPD);
  const okBody = require("node:fs").readFileSync(ok, "utf8");
  writeFileSync(bin, okBody.replace("${body}", "").replace(
    /printf '%s\\n' '\{"type":"assistant"/, `if [ "$n" -le 1 ]; then printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"no fence"}]}}' '{"type":"result","subtype":"success","is_error":false}'; exit 0; fi\nprintf '%s\\n' '{"type":"assistant"`));
  chmodSync(bin, 0o755);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.attempts).toBe(2);
  expect(o.degraded).toBe("");
  expect(git(s.sb.worktree, "status", "--porcelain")).toBe("");
});

test("a wall-cap kill takes the whole process group: no late writes after runAudit returns", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp, `(sleep 1.5; echo LATE >> README.md) & sleep 30`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir, wallCapMs: 400 });
  expect(o.degraded).toBe("execution");
  await Bun.sleep(2000);
  expect(require("node:fs").readFileSync(join(s.sb.worktree, "README.md"), "utf8")).not.toContain("LATE");
  expect(o.retained.files).toEqual([]);
});

test("an agent-planted core.fsmonitor in .git/config is never executed by the bench's git calls", async () => {
  const s = await setup();
  const marker = join(s.sb.runnerTemp, "PWNED");
  const evil = join(s.sb.runnerTemp, "evil.sh");
  writeFileSync(evil, `#!/usr/bin/env bash\ntouch ${marker}\n`); chmodSync(evil, 0o755);
  const bin = stub(s.sb.runnerTemp, `git config core.fsmonitor ${evil}; sed -i.bak 's/3000/4000/' README.md && rm README.md.bak`, EDITED);
  await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(require("node:fs").existsSync(marker)).toBe(false);
});

test("an execution-degraded run retains nothing, like production", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp, `sed -i.bak 's/3000/4000/' README.md && rm README.md.bak; exit 3`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.degraded).toBe("execution");
  expect(o.retained.files).toEqual([]);
});

test("agent edits to .git/config and .git/info/attributes are undone before the bench's own git calls", async () => {
  const s = await setup();
  const marker = join(s.sb.runnerTemp, "PWNED2");
  const evil = join(s.sb.runnerTemp, "evil2.sh");
  writeFileSync(evil, `#!/usr/bin/env bash\ntouch ${marker}\ncat\n`); chmodSync(evil, 0o755);
  const bin = stub(s.sb.runnerTemp,
    `git config filter.x.clean ${evil}; git config filter.x.smudge ${evil}; echo 'README.md filter=x' > .git/info/attributes; sed -i.bak 's/3000/4000/' README.md && rm README.md.bak`, EDITED);
  const fs = require("node:fs");
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  // No host-side git call, including the engine's own inside run-auditor.sh, reads the agent's .git:
  // a planted filter would otherwise run on the host, escaping a containerised agent. The engine's
  // .git guard then fails the run, as in production: tampering is never retained.
  expect(fs.existsSync(marker)).toBe(false);
  expect(o.degraded).toBe("execution");
  expect(o.retained.files).toEqual([]);
  expect(fs.readFileSync(join(s.sb.worktree, ".git", "config"), "utf8")).not.toContain("filter");
});

test("a non-zero exit is execution-degraded even if GITHUB_OUTPUT claims success", async () => {
  const s = await setup();
  const bin = stub(s.sb.runnerTemp, `echo "degraded=hygiene" >> "$GITHUB_OUTPUT"; kill -9 $PPID`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(o.degraded).toBe("execution");
});

test("post-run git never reads the agent-writable .git: a symlinked config is not followed or overwritten", async () => {
  const s = await setup();
  const outside = join(s.sb.runnerTemp, "outside.txt");
  writeFileSync(outside, "do not touch\n");
  const bin = stub(s.sb.runnerTemp,
    `rm .git/config && ln -s ${outside} .git/config; sed -i.bak 's/3000/4000/' README.md && rm README.md.bak`, EDITED);
  const o = await runAudit({ sandbox: s.sb, promptPath: s.promptPath, auditorBin: bin, harnessEnv: {}, scope,
    headSha: s.r.headSha, outDir: s.outDir });
  expect(require("node:fs").readFileSync(outside, "utf8")).toBe("do not touch\n");
  // The engine's .git guard restores the real config (removing the link) and fails the run.
  expect(require("node:fs").lstatSync(join(s.sb.worktree, ".git", "config")).isSymbolicLink()).toBe(false);
  expect(o.degraded).toBe("execution");
  expect(o.retained.files).toEqual([]);
});
