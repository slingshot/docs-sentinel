import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

type Entry = { reserved: number; spent: number | null; outstanding: boolean };

/** Budget ledger. Each run reserves an estimate before it starts and settles to its reconciled cost.
 *  A cost that could not be reconciled stays "outstanding" at its reservation: never counted as zero. */
export class Ledger {
  private runs: Record<string, Entry>;
  constructor(private file: string, private limitUsd = 90) {
    this.runs = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).runs : {};
  }

  totals(): { spent: number; reserved: number; outstanding: number } {
    let spent = 0, reserved = 0, outstanding = 0;
    for (const e of Object.values(this.runs)) {
      if (e.outstanding) outstanding += e.reserved;
      else if (e.spent === null) reserved += e.reserved;
      else spent += e.spent;
    }
    return { spent: round(spent), reserved: round(reserved), outstanding: round(outstanding) };
  }

  reserve(runId: string, usd: number): boolean {
    const t = this.totals();
    if (t.spent + t.reserved + t.outstanding + usd > this.limitUsd) return false;
    this.runs[runId] = { reserved: usd, spent: null, outstanding: false };
    this.save();
    return true;
  }

  settle(runId: string, usd: number | "outstanding"): void {
    const e = this.runs[runId];
    if (!e) throw new Error(`no reservation for ${runId}`);
    if (usd === "outstanding") e.outstanding = true;
    else { e.spent = usd; e.outstanding = false; }
    this.save();
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ limitUsd: this.limitUsd, runs: this.runs }, null, 2));
    renameSync(tmp, this.file);
  }
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
