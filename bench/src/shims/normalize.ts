/** Turn a harness's JSON event stream into the minimal Claude Code stream-json that the UNCHANGED
 *  engine scripts (classify-run.sh, extract-summary.sh) read: one assistant event per text message and
 *  exactly one terminal result event. Thinking and tool calls are dropped by type, never by text. */

export type HarnessId = "opencode" | "pi" | "codex" | "mini-swe";

function parse(raw: string): any[] {
  const out: any[] = [];
  for (const l of raw.split("\n")) {
    const t = l.trim();
    if (!t.startsWith("{")) continue;
    try { out.push(JSON.parse(t)); } catch { /* a truncated tail is a completion failure, judged below */ }
  }
  return out;
}

/** Assistant text messages, in order. */
export function extractTexts(harness: HarnessId, raw: string): string[] {
  const ev = parse(raw);
  switch (harness) {
    case "opencode":
      return ev.filter((e) => e.type === "text" && typeof e.part?.text === "string").map((e) => e.part.text);
    case "pi":
      return ev.filter((e) => e.type === "message_end" && e.message?.role === "assistant")
        .map((e) => (e.message.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n\n"))
        .filter((t: string) => t.length > 0);
    case "codex":
      return ev.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string")
        .map((e) => e.item.text);
    case "mini-swe":
      return ev.filter((e) => e.type === "submission" && typeof e.text === "string").map((e) => e.text);
  }
}

/** Did the harness run actually complete? Exit status alone is not enough (Pi exits 0 on a
 *  length-truncated generation), so each harness has its own terminal-state contract. */
export function completed(harness: HarnessId, raw: string, exitCode: number): boolean {
  if (exitCode !== 0) return false;
  const ev = parse(raw);
  switch (harness) {
    case "pi": {
      if (!ev.some((e) => e.type === "agent_end")) return false;
      const last = ev.filter((e) => e.type === "message_end" && e.message?.role === "assistant").at(-1);
      return last?.message?.stopReason === "stop";
    }
    case "codex":
      return ev.some((e) => e.type === "turn.completed") && !ev.some((e) => e.type === "turn.failed" || e.type === "error");
    case "opencode":
      return !ev.some((e) => e.type === "error");
    case "mini-swe":
      return ev.some((e) => e.type === "submission");
  }
}

export function normalize(texts: string[], ok: boolean): string {
  const lines = texts.map((text) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  lines.push(JSON.stringify(ok
    ? { type: "result", subtype: "success", is_error: false }
    : { type: "result", subtype: "error_during_execution", is_error: true }));
  return lines.join("\n") + "\n";
}
