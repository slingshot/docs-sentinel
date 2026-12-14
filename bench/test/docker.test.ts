import { test, expect } from "bun:test";
import { IMAGE, buildImage } from "../src/adapters/docker";

const run = (...a: string[]) => Bun.spawnSync(["docker", "run", "--rm", IMAGE, ...a]).stdout.toString();

test("the pinned image carries codex 0.177.3 and mini-swe-agent 2.4.6", async () => {
  await buildImage();
  expect(run("codex", "--version")).toContain("0.177.3");
  expect(run("python3", "-c", "import minisweagent; print(minisweagent.__version__)")).toContain("2.4.6");
}, 600_000);
