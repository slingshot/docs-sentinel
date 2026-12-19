import { test, expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeSandbox } from "../src/sandbox";
import { adapters, loadModels, toolsBin } from "../src/adapters";
import { syntheticRepo, tmp } from "./helpers";

const proxy = { url: "http://127.0.0.1:5555", token: "bench-tok" };
async function sb() {
  const r = syntheticRepo();
  return makeSandbox({ sourceRepo: r.dir, baseSha: r.baseSha, headSha: r.headSha, runDir: tmp("run-") });
}

test("claude-code: routes every tier to the slug via the proxy, with production capability + effort vars", async () => {
  const s = await sb();
  const p = await adapters["claude-code"].prepare(s, loadModels()["glm-5.3-flash"], proxy);
  expect(p.auditorBin.endsWith("/shims/claude-code")).toBe(true);
  expect(p.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:5555/api");
  expect(p.env.ANTHROPIC_AUTH_TOKEN).toBe("bench-tok");
  for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"])
    expect(p.env[k]).toBe("z-ai/glm-5.3-flash");
  expect(p.env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe("effort,xhigh_effort,thinking,adaptive_thinking,interleaved_thinking");
  expect(p.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
  expect(p.preamble).toBe("");
});

test("claude-code shim: removes every tool but Read/Edit/Grep/Glob with --tools, not just --allowed-tools", () => {
  const bin = tmp("fake-tools-");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const r = spawnSync(join(import.meta.dir, "..", "shims", "claude-code"), ["-p", "audit"],
    { env: { ...process.env, BENCH_TOOLS_BIN: bin }, encoding: "utf8" });
  const argv = r.stdout.trim().split("\n");
  expect(argv.slice(0, 2)).toEqual(["-p", "audit"]);
  expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Edit,Grep,Glob");
  for (const f of ["--permission-mode", "--output-format", "--verbose"]) expect(argv).toContain(f);
});

test("opencode: prepared by the production engine (V2 config), routed through the proxy", async () => {
  const s = await sb();
  const p = await adapters.opencode.prepare(s, loadModels()["glm-5.3-flash"], proxy);
  const cfg = JSON.parse(readFileSync(join(s.home, "opencode", "opencode.json"), "utf8"));
  expect(cfg.providers.openrouter.settings.baseURL).toBe("http://127.0.0.1:5555/api/v1");
  expect(cfg.model).toBe("openrouter/z-ai/glm-5.3-flash");
  expect(cfg.agents.title.model).toBe("openrouter/z-ai/glm-5.3-flash");
  expect(cfg.agents.summary.model).toBe("openrouter/z-ai/glm-5.3-flash");
  expect(cfg.update).toBe("disable");
  expect(cfg.share).toBe("disabled");
  expect(cfg.snapshots).toBe(false);
  expect(cfg.small_model).toBeUndefined();
  expect(cfg.permission).toBeUndefined();
  expect(cfg.tools).toBeUndefined();
  expect(cfg.permissions).toContainEqual({ action: "*", resource: "*", effect: "deny" });
  expect(cfg.permissions).toContainEqual({ action: "edit", resource: ".git/*", effect: "deny" });
  expect(cfg.permissions).toContainEqual({ action: "read", resource: "*/.git/*", effect: "deny" });
  expect(cfg.policies).toContainEqual({ action: "provider.use", resource: "*", effect: "deny" });
  expect(cfg.policies).toContainEqual({ action: "provider.use", resource: "openrouter", effect: "allow" });
  expect(cfg.plugins).toContain("-opencode.tools");
  expect(p.auditorBin.endsWith("/engine/opencode-auditor.sh")).toBe(true);
  expect(p.env.OPENROUTER_API_KEY).toBe("bench-tok");
  expect(p.env.AUDITOR_EFFORT).toBe("high");
  expect(p.preamble).toBe(""); // the engine wrapper adds the tool-name note itself
});

test("pi: models.json routes the built-in openrouter provider through the proxy", async () => {
  const s = await sb();
  const p = await adapters.pi.prepare(s, loadModels()["mimo-v2.6-flash-mopd"], proxy);
  const m = JSON.parse(readFileSync(join(s.home, ".pi", "models.json"), "utf8"));
  expect(m.providers.openrouter.baseUrl).toBe("http://127.0.0.1:5555/api/v1");
  // Offline Pi does not know gateway models: declare real limits or it truncates at 16384 output tokens.
  expect(m.providers.openrouter.models).toEqual([{ id: "xiaomi/mimo-v2.6-flash-mopd", api: "openai-completions",
    reasoning: true, contextWindow: 1048576, maxTokens: 32768 }]);
  expect(p.env.BENCH_EFFORT).toBe("");
  expect(existsSync(p.auditorBin)).toBe(true);
});

test("pi: anthropic/* models stay on chat completions instead of Pi's /v1/messages wire format", async () => {
  const s = await sb();
  await adapters.pi.prepare(s, loadModels()["haiku-5.5"], proxy);
  const m = JSON.parse(readFileSync(join(s.home, ".pi", "models.json"), "utf8"));
  expect(m.providers.openrouter.models[0].api).toBe("openai-completions");
});

test("codex (openrouter): config.toml routes a custom Responses provider through the proxy as seen from the container", async () => {
  const s = await sb();
  const p = await adapters.codex.prepare(s, loadModels()["glm-5.3-flash"], proxy);
  const toml = readFileSync(join(s.home, ".codex", "config.toml"), "utf8");
  expect(toml).toContain('base_url = "http://host.docker.internal:5555/api/v1"');
  expect(toml).toContain('wire_api = "responses"');
  expect(toml).toContain('model = "z-ai/glm-5.3-flash"');
  expect(p.env.OPENROUTER_API_KEY).toBe("bench-tok");
  expect(p.preamble).toContain("does not apply here");
}, 600_000);

test("mini-swe: points litellm at the proxy from inside the container", async () => {
  const s = await sb();
  const p = await adapters["mini-swe"].prepare(s, loadModels()["haiku-5.5"], proxy);
  expect(p.env.BENCH_PROXY_URL).toBe("http://host.docker.internal:5555");
  expect(p.env.BENCH_PROXY_TOKEN).toBe("bench-tok");
  expect(p.preamble).toContain("COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT");
}, 600_000);
