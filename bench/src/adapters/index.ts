import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "../sandbox";
import { dockerAdapters } from "./docker";

export type ModelCfg = {
  slug: string; route: "openrouter" | "codex-subscription";
  effort: Record<string, string>; priceUsdPerM: { in: number; out: number; cacheRead: number };
  limits?: { context: number; maxOutput: number };
};
export type ProxyRef = { url: string; token: string };
export type Prepared = { claudeBin: string; env: Record<string, string>; preamble: string };
export type Adapter = { id: string; prepare(sb: Sandbox, model: ModelCfg, proxy: ProxyRef | null): Promise<Prepared> };

const BENCH = join(import.meta.dir, "..", "..");
export const toolsBin = (b: string) => join(BENCH, ".tools", "bin", b);
const shim = (h: string) => join(BENCH, "shims", h);

export function loadModels(): Record<string, ModelCfg> {
  return JSON.parse(readFileSync(join(BENCH, "config", "models.json"), "utf8"));
}

const CAPS = "effort,xhigh_effort,thinking,adaptive_thinking,interleaved_thinking";

const FILE_TOOLS_PREAMBLE = (names: string) =>
  `Harness note: in this environment your file tools are named ${names}. Wherever the instructions below ` +
  `say Read, Grep, Glob or Edit, use the matching tool here.\n\n`;

function shimEnv(model: ModelCfg, harness: string, proxy: ProxyRef | null, extra: Record<string, string> = {}) {
  return {
    BENCH_MODEL: model.slug, BENCH_EFFORT: model.effort[harness] ?? "",
    BENCH_PROXY_URL: proxy?.url ?? "", BENCH_TOOLS_BIN: join(BENCH, ".tools", "bin"),
    ...extra,
  };
}

export const adapters: Record<string, Adapter> = {
  "claude-code": {
    id: "claude-code",
    async prepare(_sb, model, proxy) {
      if (!proxy) throw new Error("claude-code runs only through the proxy");
      const s = model.slug;
      const env: Record<string, string> = {
        ANTHROPIC_BASE_URL: `${proxy.url}/api`, ANTHROPIC_AUTH_TOKEN: proxy.token,
        ANTHROPIC_MODEL: s, ANTHROPIC_DEFAULT_OPUS_MODEL: s, ANTHROPIC_DEFAULT_SONNET_MODEL: s,
        ANTHROPIC_DEFAULT_FABLE_MODEL: s, CLAUDE_CODE_SUBAGENT_MODEL: s,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: s, ANTHROPIC_SMALL_FAST_MODEL: s,
        // Same as audit.yml: gateway slugs need capabilities declared or effort is silently dropped.
        ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: CAPS,
        ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES: CAPS,
        ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES: CAPS,
        ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: CAPS,
        DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      const effort = model.effort["claude-code"];
      if (effort) env.CLAUDE_CODE_EFFORT_LEVEL = effort;
      return { claudeBin: toolsBin("claude"), env, preamble: "" };
    },
  },

  opencode: {
    id: "opencode",
    async prepare(sb, model, proxy) {
      if (!proxy) throw new Error("opencode runs only through the proxy");
      const dir = join(sb.home, ".config", "opencode");
      mkdirSync(dir, { recursive: true });
      // OpenCode 1.19.x is a V1 build: V1 "provider"/"permission"/"tools" schema (V2 is rejected outright).
      writeFileSync(join(dir, "opencode.json"), JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        autoupdate: false, share: "disabled",
        // Pin both tiers: otherwise OpenCode's title/summary calls go to a default small model.
        model: `openrouter/${model.slug}`, small_model: `openrouter/${model.slug}`,
        provider: { openrouter: { options: { baseURL: `${proxy.url}/api/v1` } } },
        permission: {
          read: "allow", glob: "allow", grep: "allow", list: "allow", edit: "allow",
          bash: "deny", webfetch: "deny", websearch: "deny", task: "deny", skill: "deny",
          todowrite: "deny", external_directory: "deny", doom_loop: "deny",
        },
        tools: { bash: false, webfetch: false, websearch: false, task: false, todowrite: false, skill: false },
      }, null, 2));
      return { claudeBin: shim("opencode"),
        env: shimEnv(model, "opencode", proxy, { OPENROUTER_API_KEY: proxy.token, OPENCODE_DISABLE_AUTOUPDATE: "1" }),
        preamble: FILE_TOOLS_PREAMBLE("read, glob, grep and edit") };
    },
  },

  pi: {
    id: "pi",
    async prepare(sb, model, proxy) {
      if (!proxy) throw new Error("pi runs only through the proxy");
      const dir = join(sb.home, ".pi");
      mkdirSync(dir, { recursive: true });
      // Offline Pi has no catalog entry for gateway slugs and would default to 16384 output tokens,
      // which xhigh reasoning exhausts mid-answer; declare the model's published limits instead.
      // Pin chat completions: for anthropic/* slugs Pi otherwise switches to /v1/messages, which OpenRouter 404s.
      const models = model.limits ? [{ id: model.slug, api: "openai-completions", reasoning: true, contextWindow: model.limits.context,
        maxTokens: model.limits.maxOutput }] : undefined;
      writeFileSync(join(dir, "models.json"),
        JSON.stringify({ providers: { openrouter: { baseUrl: `${proxy.url}/api/v1`, ...(models ? { models } : {}) } } }, null, 2));
      return { claudeBin: shim("pi"),
        env: shimEnv(model, "pi", proxy, { OPENROUTER_API_KEY: proxy.token, PI_OFFLINE: "1", PI_AGENT_DIR: dir }),
        preamble: FILE_TOOLS_PREAMBLE("read, grep, find, ls and edit") };
    },
  },
  ...dockerAdapters,
};
