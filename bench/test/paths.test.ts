import { test, expect } from "bun:test";
import { join } from "node:path";
import { assertPrivate, benchHome, publicRoot } from "../src/paths";

test("assertPrivate throws for a path inside the public repo", () => {
  expect(() => assertPrivate(join(publicRoot(), "bench", "x"))).toThrow(/public repo/);
});

test("assertPrivate allows a path outside the public repo", () => {
  expect(() => assertPrivate("/tmp/x")).not.toThrow();
});

test("benchHome requires BENCH_HOME", () => {
  const saved = process.env.BENCH_HOME;
  delete process.env.BENCH_HOME;
  expect(() => benchHome()).toThrow(/BENCH_HOME/);
  process.env.BENCH_HOME = "/tmp/bh";
  expect(benchHome()).toBe("/tmp/bh");
  if (saved === undefined) delete process.env.BENCH_HOME; else process.env.BENCH_HOME = saved;
});
