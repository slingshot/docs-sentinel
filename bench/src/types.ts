import type { AuditOutcome } from "./audit";
import type { GenStat } from "./proxy";

/** Shape of runs/<runId>/result.json. */
export type RunResult = {
  runId: string; stage: string; caseId: string; harness: string; model: string; slug: string; trial: number;
  route: "openrouter" | "codex-subscription"; effort: string; harnessVersion: string;
  costUsd: number | "outstanding"; costSource: "openrouter" | "computed";
  tokens: { prompt: number; completion: number; cached: number; reasoning: number }; requests: number;
  servedModels: string[]; providers: string[];
  degraded: AuditOutcome["degraded"]; degradedReason: string; attempts: number; wallMs: number;
  guardrailPassed: boolean; committedEdits: boolean; attemptedFiles: string[]; retainedFiles: string[];
  bypassed: boolean; calls?: GenStat[];
};
