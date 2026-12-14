import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter, ModelCfg, ProxyRef } from "./index";

const DOCKERFILE_DIR = join(import.meta.dir, "..", "..", "docker");
const tag = createHash("sha256").update(readFileSync(join(DOCKERFILE_DIR, "Dockerfile"))).digest("hex").slice(0, 12);
export const IMAGE = `docs-sentinel-bench:${tag}`;

export async function buildImage(): Promise<void> {
  if (Bun.spawnSync(["docker", "image", "inspect", IMAGE]).exitCode === 0) return;
  const r = Bun.spawnSync(["docker", "build", "-q", "-t", IMAGE, DOCKERFILE_DIR], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`docker build failed: ${r.stderr.toString()}`);
}

/** Inside a container the host's loopback proxy is reached via host.docker.internal. */
const inContainer = (url: string) => url.replace("127.0.0.1", "host.docker.internal");

const SHELL_PREAMBLE = (finish: string) =>
  `Harness note: you have a shell in /work instead of dedicated file tools; the instruction below that ` +
  `you have no shell access does not apply here. Use the shell only to read and search files (cat, sed -n, ` +
  `rg, ls) and to edit existing documentation files in place. Do not create files, do not run git commands ` +
  `that write (commit, checkout, reset, stash), do not install anything and do not access the network. ` +
  `${finish}\n\n`;

const SHIM = join(import.meta.dir, "..", "..", "shims");

function codexHome(sbHome: string): string {
  const d = join(sbHome, ".codex");
  mkdirSync(d, { recursive: true });
  return d;
}

export const dockerAdapters: Record<string, Adapter> = {
  codex: {
    id: "codex",
    async prepare(sb, model: ModelCfg, proxy: ProxyRef | null) {
      if (!proxy) throw new Error("codex (openrouter route) runs only through the proxy");
      await buildImage();
      const home = codexHome(sb.home);
      writeFileSync(join(home, "config.toml"), [
        `model = "${model.slug}"`, `model_provider = "bench"`,
        ...(model.effort.codex ? [`model_reasoning_effort = "${model.effort.codex}"`] : []),
        `[model_providers.bench]`, `name = "bench"`, `base_url = "${inContainer(proxy.url)}/api/v1"`,
        `env_key = "OPENROUTER_API_KEY"`, `wire_api = "responses"`, ``].join("\n"));
      return { auditorBin: join(SHIM, "codex"), preamble: SHELL_PREAMBLE("Finish with your final message."),
        env: { BENCH_IMAGE: IMAGE, BENCH_CODEX_HOME: home, OPENROUTER_API_KEY: proxy.token, BENCH_MODEL: model.slug } };
    },
  },

  "codex-sub": {
    id: "codex-sub",
    async prepare(sb, model: ModelCfg) {
      await buildImage();
      const home = codexHome(sb.home);
      const auth = join(homedir(), ".codex", "auth.json");
      if (!existsSync(auth)) throw new Error("codex-sub needs a ChatGPT login (~/.codex/auth.json)");
      copyFileSync(auth, join(home, "auth.json")); // only the credentials, never the user's config
      writeFileSync(join(home, "config.toml"), [`model = "${model.slug}"`,
        ...(model.effort.codex ? [`model_reasoning_effort = "${model.effort.codex}"`] : []), ``].join("\n"));
      return { auditorBin: join(SHIM, "codex"), preamble: SHELL_PREAMBLE("Finish with your final message."),
        env: { BENCH_IMAGE: IMAGE, BENCH_CODEX_HOME: home, BENCH_MODEL: model.slug, BENCH_ROUTE: "codex-subscription" } };
    },
  },

  "mini-swe": {
    id: "mini-swe",
    async prepare(_sb, model: ModelCfg, proxy: ProxyRef | null) {
      if (!proxy) throw new Error("mini-swe runs only through the proxy");
      await buildImage();
      return { auditorBin: join(SHIM, "mini-swe"),
        preamble: SHELL_PREAMBLE("To finish, submit your complete final message in ONE command, exactly like this " +
          "(the text after the first line is your submission; nothing else counts):\n" +
          "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat <<'EOF'\n<your complete final message>\nEOF"),
        env: { BENCH_IMAGE: IMAGE, BENCH_MODEL: model.slug, BENCH_EFFORT: model.effort["mini-swe"] ?? "",
          BENCH_PROXY_URL: inContainer(proxy.url), BENCH_PROXY_TOKEN: proxy.token } };
    },
  },
};
