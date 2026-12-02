import type { Message } from "./types";
import type { ModelProvider } from "./model/types";
import type { ToolRegistry } from "./tools/registry";
import type { Permissions } from "./policy/permissions";
import type { StopHook } from "./policy/stop-hooks";
import { KeywordSelector, type MemorySelector } from "./memory/selector";
import type { RecallState } from "./memory/recall";
import { MemoryStore } from "./memory/store";

export interface SessionOptions {
  maxTurns: number;
  /** Deliberately small in the demo so compaction is visible. */
  contextWindowTokens: number;
  maxRetriesPerModel: number;
  /** Mirrors CLAUDE_CODE_STOP_HOOK_BLOCK_CAP (default 8 upstream). */
  stopHookBlockCap: number;
  workspace: string;
  streamDelayMs: number;
  /** Fallback chain, like Claude Code's model fallback list. */
  models: string[];
  /**
   * Auto-memory directory. Upstream defaults to
   * ~/.claude/projects/<sanitised-cwd>/memory/; null disables memory.
   */
  memoryDir: string | null;
  /** Per-turn recall can be paused without deleting the store. */
  memoryRecall: boolean;
}

export const DEFAULT_OPTIONS: SessionOptions = {
  maxTurns: 12,
  contextWindowTokens: 320,
  maxRetriesPerModel: 1,
  stopHookBlockCap: 2,
  workspace: process.cwd(),
  streamDelayMs: 8,
  models: ["mock-large"],
  memoryDir: null,
  memoryRecall: true,
};

/** Mutable state shared across turns. In Claude Code this is `E` / the query context. */
export class Session {
  messages: Message[] = [];
  turn = 0;
  modelIndex = 0;
  stopHookBlocks = 0;
  compactedThisTurn = false;
  aborted = false;
  /** The latest text the user actually typed; hooks and tool results do not update it. */
  lastUserText = "";
  readonly controller = new AbortController();
  readonly stats = {
    compactions: 0,
    retries: 0,
    toolCalls: 0,
    toolErrors: 0,
    memoriesRecalled: 0,
  };

  readonly memory?: MemoryStore;
  readonly memorySelector: MemorySelector;
  readonly memoryRecallState: RecallState = { surfaced: new Set(), bytes: 0 };

  constructor(
    readonly model: ModelProvider,
    readonly tools: ToolRegistry,
    readonly policy: Permissions,
    readonly hooks: StopHook[],
    readonly options: SessionOptions,
    memorySelector: MemorySelector = new KeywordSelector(),
  ) {
    this.memory = options.memoryDir ? new MemoryStore(options.memoryDir) : undefined;
    this.memorySelector = memorySelector;
  }

  get modelName(): string {
    return this.options.models[this.modelIndex] ?? "unknown";
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  abort(detail = "aborted"): void {
    this.aborted = true;
    this.controller.abort(detail);
  }

  addUserText(text: string): void {
    this.lastUserText = text;
    this.messages.push({ role: "user", content: [{ type: "text", text }] });
  }
}
