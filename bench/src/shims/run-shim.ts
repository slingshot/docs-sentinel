/** `claude`-compatible entrypoint: run-auditor.sh invokes this exactly as it invokes `claude`
 *  (`-p <prompt> --allowed-tools ... --output-format stream-json --verbose`). It runs the real harness
 *  headless, keeps its raw events, and prints normalized stream-json so the unchanged engine scripts
 *  can classify, extract and validate the run. */
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completed, extractTexts, normalize, type HarnessId } from "./normalize";

const harness = process.argv[2] as HarnessId;
const argv = process.argv.slice(3);
const pi = argv.indexOf("-p");
if (pi < 0 || pi + 1 >= argv.length) { console.error("shim: missing -p <prompt>"); process.exit(2); }
const prompt = argv[pi + 1];
const env = process.env as Record<string, string>;
const bin = (b: string) => join(env.BENCH_TOOLS_BIN, b);
const miniOut = mkdtempSync(join(tmpdir(), "bench-mini-"));

/** Containerised shell harnesses: only the worktree (and per-harness state) is mounted. The process
 *  runs as the host user so its edits land with normal ownership. */
function docker(extra: string[]): string[] {
  const uid = process.getuid?.() ?? 1000, gid = process.getgid?.() ?? 1000;
  return ["docker", "run", "--rm", "--user", `${uid}:${gid}`, "--add-host", "host.docker.internal:host-gateway",
    "-v", `${process.cwd()}:/work`, "-w", "/work", ...extra, env.BENCH_IMAGE];
}

function command(): string[] {
  const effort = env.BENCH_EFFORT;
  switch (harness) {
    case "opencode":
      return [bin("opencode"), "run", "--format", "json", "--pure", "-m", `openrouter/${env.BENCH_MODEL}`,
        ...(effort ? ["--variant", effort] : []), prompt];
    case "pi":
      return [bin("pi"), "-p", "--mode", "json", "--provider", "openrouter", "--model", env.BENCH_MODEL,
        ...(effort ? ["--thinking", effort] : []),
        "--tools", "read,edit,grep,find,ls", "--no-context-files", "--no-approve", "--no-extensions",
        "--no-skills", "--no-prompt-templates", "--no-themes", "--no-session", "--no-mcp", "--offline",
        "--agent-dir", env.PI_AGENT_DIR, prompt];
    case "codex": {
      const route = env.BENCH_ROUTE === "codex-subscription" ? [] : ["-e", `OPENROUTER_API_KEY=${env.OPENROUTER_API_KEY}`];
      return [...docker(["-v", `${env.BENCH_CODEX_HOME}:/codexhome`, "-e", "CODEX_HOME=/codexhome", ...route]),
        "codex", "exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
        "-C", "/work", prompt];
    }
    case "mini-swe":
      // A dedicated, empty output dir: the container never sees RUNNER_TEMP, where the bench writes.
      return [...docker(["-v", `${miniOut}:/out`]),
        "mini", "-t", prompt, "-y", "--exit-immediately", "-l", "0", "-o", "/out/mini-traj.json",
        "-m", `openai/${env.BENCH_MODEL}`, "--model-class", "litellm", "-c", "mini.yaml",
        "-c", `model.model_kwargs.api_base=${env.BENCH_PROXY_URL}/api/v1`,
        "-c", `model.model_kwargs.api_key=${env.BENCH_PROXY_TOKEN}`,
        "-c", "model.cost_tracking=ignore_errors",
        ...(env.BENCH_EFFORT ? ["-c", `model.model_kwargs.reasoning_effort=${env.BENCH_EFFORT}`] : [])];
    default:
      throw new Error(`run-shim: unsupported harness ${harness}`);
  }
}

const proc = Bun.spawn(command(), { cwd: process.cwd(), env, stdout: "pipe", stderr: "pipe" });
const [raw, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
const rc = await proc.exited;
const rt = env.RUNNER_TEMP ?? "/tmp";
let rawOut = raw;
if (harness === "mini-swe") {
  // mini-swe-agent reports through its trajectory file, not stdout: turn its submission into an event.
  const traj = join(miniOut, "mini-traj.json");
  const ok = existsSync(traj) && lstatSync(traj).isFile(); // never follow a planted symlink
  const info = ok ? JSON.parse(readFileSync(traj, "utf8")).info ?? {} : {};
  if (ok) copyFileSync(traj, join(rt, `mini-traj-${Date.now()}.json`));
  rawOut = info.exit_status === "Submitted" && typeof info.submission === "string"
    ? JSON.stringify({ type: "submission", text: info.submission }) + "\n" : "";
}
const n = readdirSync(rt).filter((f) => f.startsWith(`raw-${harness}-`)).length + 1;
writeFileSync(join(rt, `raw-${harness}-${n}.jsonl`), raw);
if (rawOut !== raw) writeFileSync(join(rt, `raw-${harness}-${n}.events.jsonl`), rawOut);
if (err) appendFileSync(join(rt, `raw-${harness}-${n}.stderr`), err);
process.stdout.write(normalize(extractTexts(harness, rawOut), completed(harness, rawOut, rc)));
process.exit(0);
