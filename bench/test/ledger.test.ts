import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";

const file = () => join(mkdtempSync(join(tmpdir(), "ledger-")), "ledger.json");

test("reserve refuses once spent + reserved would pass the limit", () => {
  const l = new Ledger(file(), 10);
  expect(l.reserve("a", 6)).toBe(true);
  expect(l.reserve("b", 5)).toBe(false);
  l.settle("a", 2);
  expect(l.reserve("b", 5)).toBe(true);
  expect(l.totals()).toEqual({ spent: 2, reserved: 5, outstanding: 0 });
});

test("an outstanding settle keeps counting its reservation", () => {
  const l = new Ledger(file(), 10);
  l.reserve("a", 4);
  l.settle("a", "outstanding");
  expect(l.totals()).toEqual({ spent: 0, reserved: 0, outstanding: 4 });
  expect(l.reserve("b", 7)).toBe(false);
});

test("the ledger survives a reload from file", () => {
  const f = file();
  const l = new Ledger(f, 10);
  l.reserve("a", 3);
  l.settle("a", 1.25);
  l.reserve("b", 2);
  expect(new Ledger(f, 10).totals()).toEqual({ spent: 1.25, reserved: 2, outstanding: 0 });
});

test("a late reconcile clears outstanding and counts the real cost", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.json");
  const l = new Ledger(f, 90);
  l.reserve("r1", 1);
  l.settle("r1", "outstanding");
  l.settle("r1", 0.25);
  expect(new Ledger(f, 90).totals()).toEqual({ spent: 0.25, reserved: 0, outstanding: 0 });
});
