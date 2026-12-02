import type { Message } from "../types";
import type { Session } from "../session";
import { totalTokens } from "./tokens";

/** Compact when we cross 80% of the configured window. */
export const COMPACT_AT = 0.8;

export function needsCompaction(session: Session): boolean {
  return totalTokens(session.messages) > session.options.contextWindowTokens * COMPACT_AT;
}

/**
 * Cheap stand-in for compaction.
 *
 * Upstream this is several mechanisms: a proactive budget check before each
 * request, reactive compaction on a prompt-too-long error, microcompaction of
 * tool output, and a precomputed compact swap. All of them summarise; this one
 * drops the middle and leaves a deterministic stub so you can watch the loop
 * recover.
 *
 * Important invariant: never split an assistant message from the tool_result
 * message that answers it. The tail must start at an assistant turn, otherwise
 * the transcript contains an orphaned tool_result and a real provider rejects
 * it.
 */
export function compactMessages(
  session: Session,
  _reason: "proactive" | "reactive",
): { before: number; after: number; applied: boolean } {
  const before = totalTokens(session.messages);

  // Walk back to the start of the most recent assistant turn.
  let cut = session.messages.length - 1;
  while (cut > 1 && session.messages[cut]!.role !== "assistant") cut--;

  const head = session.messages.slice(0, 1);
  const dropped = session.messages.slice(1, cut);
  const tail = session.messages.slice(cut);

  if (dropped.length === 0) return { before, after: before, applied: false };

  const candidate: Message[] = [
    ...head,
    {
      role: "user",
      content: [{ type: "text", text: summarise(dropped) }],
      meta: { compactSummary: true },
    },
    ...tail,
  ];

  const after = totalTokens(candidate);
  // Never make things worse: if the summary costs more than it saves, skip.
  if (after >= before) return { before, after: before, applied: false };

  session.messages = candidate;
  session.stats.compactions++;

  return { before, after, applied: true };
}

function summarise(dropped: Message[]): string {
  const counts = new Map<string, number>();
  for (const message of dropped) {
    for (const block of message.content) {
      if (block.type === "tool_use") counts.set(block.name, (counts.get(block.name) ?? 0) + 1);
    }
  }

  const lines = [`[compacted ${dropped.length} messages]`];
  if (counts.size > 0) {
    lines.push("tools: " + [...counts].map(([name, n]) => `${name}×${n}`).join(", "));
  }
  return lines.join("\n");
}
