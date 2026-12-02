import type { Message } from "../types";

export interface StopHookContext {
  messages: Message[];
  turn: number;
}

export type StopHookResult = { block: true; reason: string } | { block: false };
export type StopHook = (ctx: StopHookContext) => Promise<StopHookResult>;

/**
 * Demo hook: veto the first completion that does not mention notes.md.
 *
 * Upstream, Stop hooks can block continuation and the loop caps how many
 * times they may do so (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, default 8).
 */
export function requireNotesHook(): StopHook {
  let fired = false;

  return async ({ messages }) => {
    if (fired) return { block: false };

    const last = messages.at(-1);
    const text =
      last?.content
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join(" ") ?? "";

    if (text.includes("notes.md")) return { block: false };

    fired = true;
    return {
      block: true,
      reason: "Stop hook: write workspace/notes.md before finishing.",
    };
  };
}

/** Hook that always allows completion — useful as a baseline in tests. */
export const allowAll: StopHook = async () => ({ block: false });
