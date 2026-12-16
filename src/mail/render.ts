// Mail rendering for agent context. No heavy imports: the hooks use this on the hot path.

import type { MessageRow } from "../store/repo.ts";

/** Render mail as context for an agent: one header line per message, then the body. */
export function renderMail(messages: MessageRow[], options: { heading?: boolean; mcpOnly?: boolean } = {}): string {
  if (messages.length === 0) return "";
  const lines: string[] = [];
  if (options.heading !== false) {
    lines.push(`heijunka mail: ${messages.length} new message${messages.length === 1 ? "" : "s"}.`);
    // A Codex sandbox blocks the CLI's writes to the store; only the MCP tools work there.
    lines.push(
      options.mcpOnly
        ? "Reply with the heijunka MCP tool `reply` (message id and text). The heijunka CLI cannot write from this sandbox. Write in STE."
        : "Reply with `heijunka reply <id> \"<text>\"` or the heijunka MCP `reply` tool. Write in STE.",
    );
    lines.push("");
  }
  for (const m of messages) {
    const flags = [m.kind, m.priority === "urgent" ? "URGENT" : null, `hop ${m.hop}`].filter(Boolean).join(", ");
    lines.push(`--- ${m.id} from ${m.from_id} (${flags})${m.subject ? `: ${m.subject}` : ""}`);
    lines.push(m.body.trim());
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
