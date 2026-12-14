import { test, expect } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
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
  expect(p.claudeBin.endsWith("/.tools/bin/claude")).toBe(true);
  expect(p.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:5555/api");
  expect(p.env.ANTHROPIC_AUTH_TOKEN).toBe("bench-tok");
  for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"])
    expect(p.env[k]).toBe("z-ai/glm-5.3-flash");
  expect(p.env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES).toBe("effort,xhigh_effort,thinking,adaptive_thinking,interleaved_thinking");
  expect(p.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("xhigh");
  expect(p.preamble).toBe("");
});

test("opencode: V1 config points openrouter at the proxy, denies shell/web/subagents, and the pinned binary accepts it", async () => {
  const s = await sb();
  const p = await adapters.opencode.prepare(s, loadModels()["haiku-5.5"], proxy);
  const file = join(s.home, ".config", "opencode", "opencode.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  expect(cfg.provider.openrouter.options.baseURL).toBe("http://127.0.0.1:5555/api/v1");
  for (const t of ["bash", "webfetch", "websearch", "task", "skill"]) expect(cfg.permission[t]).toBe("deny");
  expect(cfg.permission.edit).toBe("allow");
  expect(cfg.model).toBe("openrouter/anthropic/claude-haiku-5.5");
  expect(cfg.small_model).toBe("openrouter/anthropic/claude-haiku-5.5");
  const r = Bun.spawnSync([toolsBin("opencode"), "debug", "config"], { cwd: s.worktree,
    env: { PATH: process.env.PATH!, HOME: s.home, XDG_CONFIG_HOME: join(s.home, ".config") } });
  expect(r.stdout.toString() + r.stderr.toString()).not.toContain("invalid");
  expect(r.exitCode).toBe(0);
  expect(p.env.OPENROUTER_API_KEY).toBe("bench-tok");
  expect(p.env.BENCH_MODEL).toBe("anthropic/claude-haiku-5.5");
  expect(p.claudeBin.endsWith("/shims/opencode")).toBe(true);
  expect(p.preamble).toContain("read, glob, grep and edit");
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
  expect(existsSync(p.claudeBin)).toBe(true);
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
