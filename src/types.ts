/**
 * Core types.
 *
 * The shapes here mirror what Claude Code 2.1.330 actually passes around
 * (see chunk-yfsamrad.js, the query loop module):
 *
 *   - a turn is an async generator that yields events and *returns* a result
 *   - "run another turn" is a sentinel, not a boolean
 *   - tool_use / tool_result are content blocks, not separate message types
 */

export type Role = "user" | "assistant";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  name: string;
  content: string;
  isError: boolean;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export interface Message {
  role: Role;
  content: ContentBlock[];
  /** Marks a synthetic message produced by compaction or memory recall. */
  meta?: { compactSummary?: boolean; memoryAttachment?: boolean };
}

/** Lightweight tool description handed to the model. */
export interface ToolDescriptor {
  name: string;
  description: string;
  concurrencySafe: boolean;
  readOnly: boolean;
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens";

export type ModelErrorKind = "retryable" | "prompt_too_long" | "fatal";

export class ModelError extends Error {
  constructor(
    message: string,
    readonly kind: ModelErrorKind = "fatal",
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

/** What a provider streams. Tool calls arrive as they are parsed, not at the end. */
export type ModelEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_use"; block: ToolUseBlock }
  | { type: "message_stop"; stopReason: StopReason }
  | { type: "error"; error: ModelError };

export type TerminalReason =
  | "completed"
  | "max_turns"
  | "aborted"
  | "blocking_limit"
  | "hook_stopped"
  | "error";

export interface TerminalResult {
  reason: TerminalReason;
  detail?: string;
}

/**
 * The sentinel. A turn returns CONTINUE to ask the driver for another turn.
 * Claude Code calls this `mo`; it is compared with `!==` after every turn.
 */
export const CONTINUE: unique symbol = Symbol("continue");
export type TurnResult = typeof CONTINUE | TerminalResult;

/** Everything the loop emits to its consumer (UI, logger, test). */
export type LoopEvent =
  | { type: "turn_start"; turn: number }
  | { type: "assistant_delta"; text: string }
  | { type: "tool_start"; id: string; name: string }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean; durationMs: number }
  | { type: "compact"; reason: "proactive" | "reactive"; before: number; after: number }
  | {
      type: "memory_recall";
      selected: string[];
      bytes: number;
      considered: number;
      skipped?: string;
    }
  | { type: "retry"; attempt: number; model: string; reason: string }
  | { type: "model_switch"; from: string; to: string; reason: string }
  | { type: "notice"; text: string }
  | { type: "turn_end"; turn: number; reason: TerminalReason | "next_turn"; detail?: string };
