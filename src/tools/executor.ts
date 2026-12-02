import type { ToolUseBlock } from "../types";
import type { Permissions } from "../policy/permissions";
import type { ToolContext, ToolDefinition, ToolRegistry } from "./registry";

type Status = "queued" | "executing" | "completed" | "drained" | "discarded";

interface Entry {
  block: ToolUseBlock;
  status: Status;
  startedAt: number;
  durationMs: number;
  result: { content: string; isError: boolean };
}

export interface CompletedTool {
  id: string;
  name: string;
  result: { content: string; isError: boolean };
  durationMs: number;
}

export interface ExecutorHooks {
  onStart?(name: string, id: string): void;
}

/**
 * Streaming tool executor.
 *
 * Claude Code's equivalent is the `Ml` class: tools are handed over as soon as
 * each `tool_use` block is parsed, and completed results are drained while the
 * model is still producing tokens.
 *
 * Scheduling rule (same shape as upstream `canExecuteTool`):
 *   start a tool if nothing is running,
 *   or if it is concurrency-safe and *everything* running is concurrency-safe.
 *   Otherwise stop scanning — the queue is ordered, so an unsafe tool blocks
 *   the ones behind it.
 */
export class StreamingToolExecutor {
  private entries: Entry[] = [];
  private readonly inflight = new Set<Promise<void>>();
  private waiters: Array<() => void> = [];

  constructor(
    private readonly registry: ToolRegistry,
    private readonly policy: Permissions,
    private readonly ctx: ToolContext,
    private readonly hooks: ExecutorHooks = {},
  ) {}

  add(block: ToolUseBlock): void {
    this.entries.push({
      block,
      status: "queued",
      startedAt: 0,
      durationMs: 0,
      result: { content: "", isError: false },
    });
    this.pump();
  }

  private canExecute(concurrencySafe: boolean): boolean {
    const running = this.entries.filter((e) => e.status === "executing");
    if (running.length === 0) return true;
    return (
      concurrencySafe &&
      running.every((e) => this.registry.get(e.block.name)?.concurrencySafe ?? false)
    );
  }

  private pump(): void {
    for (const entry of this.entries) {
      if (entry.status !== "queued") continue;

      const def = this.registry.get(entry.block.name);
      if (!def) {
        entry.status = "completed";
        entry.result = { content: `Unknown tool: ${entry.block.name}`, isError: true };
        this.notify();
        continue;
      }

      if (this.canExecute(def.concurrencySafe)) {
        const task = this.start(entry, def);
        this.inflight.add(task);
        void task.finally(() => {
          this.inflight.delete(task);
          this.notify();
        });
      } else if (!def.concurrencySafe) {
        break; // preserve order: an unsafe tool waits for the slot
      }
    }
  }

  private async start(entry: Entry, def: ToolDefinition): Promise<void> {
    entry.status = "executing";
    entry.startedAt = Date.now();
    this.hooks.onStart?.(def.name, entry.block.id);

    const decision = this.policy.decide(def);
    let result: { content: string; isError: boolean };

    if (decision === "deny") {
      result = {
        content: `Permission denied for "${def.name}" (mode: ${this.policy.mode}).`,
        isError: true,
      };
    } else if (decision === "ask") {
      result = {
        content: `Permission prompt required for "${def.name}"; this demo is non-interactive so the call was denied.`,
        isError: true,
      };
    } else {
      try {
        result = await def.run(entry.block.input, this.ctx);
      } catch (error) {
        result = { content: `Tool threw: ${(error as Error).message}`, isError: true };
      }
    }

    entry.result = result;
    entry.durationMs = Date.now() - entry.startedAt;
    entry.status = "completed";
    this.pump(); // a slot just freed
  }

  /** Results that finished since the last drain, in completion order. */
  drain(): CompletedTool[] {
    const out: CompletedTool[] = [];
    for (const entry of this.entries) {
      if (entry.status !== "completed") continue;
      entry.status = "drained";
      out.push({
        id: entry.block.id,
        name: entry.block.name,
        result: entry.result,
        durationMs: entry.durationMs,
      });
    }
    return out;
  }

  hasPending(): boolean {
    return this.entries.some((e) => e.status === "queued" || e.status === "executing");
  }

  /** Resolve when any tool completes, or immediately if one already has. */
  async waitForNext(): Promise<void> {
    if (this.entries.some((e) => e.status === "completed")) return;
    if (!this.hasPending()) return;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** Abandon queued/running calls (used when a turn is retried). */
  discardAll(): number {
    let discarded = 0;
    for (const entry of this.entries) {
      if (entry.status === "queued" || entry.status === "executing") {
        entry.status = "discarded";
        discarded++;
      }
    }
    return discarded;
  }

  private notify(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const resolve of waiting) resolve();
  }
}
