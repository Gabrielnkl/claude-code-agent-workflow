import { ModelError, type ModelEvent, type StopReason, type ToolUseBlock } from "../types";
import type { ModelProvider, ModelRequest } from "./types";

export interface MockStep {
  text?: string;
  tools?: Array<{ name: string; input: Record<string, unknown> }>;
  stop: StopReason;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });

/**
 * Deterministic scripted model.
 *
 * The step counter only advances when a stream completes, so a failed attempt
 * replays the same step instead of skipping ahead — the same reason a real
 * retry re-sends the same request.
 */
export class MockModel implements ModelProvider {
  readonly kind = "mock";
  private step = 0;
  private faults = new Map<number, ModelError[]>();

  constructor(
    private readonly script: MockStep[],
    private readonly delayMs = 8,
  ) {}

  /** Queue one error that fires on the next call for `step`. */
  failNext(step: number, error: ModelError): this {
    const queue = this.faults.get(step) ?? [];
    queue.push(error);
    this.faults.set(step, queue);
    return this;
  }

  async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    const step = Math.min(this.step, this.script.length - 1);

    const queued = this.faults.get(step);
    if (queued && queued.length > 0) {
      throw queued.shift()!;
    }

    const current = this.script[step]!;

    if (current.text) {
      for (const word of current.text.split(" ")) {
        await sleep(this.delayMs, req.signal);
        yield { type: "text_delta", text: word + " " };
      }
    }

    for (const [i, tool] of (current.tools ?? []).entries()) {
      await sleep(this.delayMs, req.signal);
      const block: ToolUseBlock = {
        type: "tool_use",
        id: `toolu_${step}_${i}`,
        name: tool.name,
        input: tool.input,
      };
      yield { type: "tool_use", block };
    }

    yield { type: "message_stop", stopReason: current.stop };
    this.step++;
  }
}
