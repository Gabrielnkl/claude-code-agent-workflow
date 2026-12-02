import type { Message, ModelEvent, ToolDescriptor } from "../types";

export interface ModelRequest {
  messages: Message[];
  tools: ToolDescriptor[];
  model: string;
  /** System prompt, including the MEMORY.md index when memory is enabled. */
  system?: string;
  signal: AbortSignal;
}

export const DEFAULT_SYSTEM_PROMPT = "You are a coding agent. Use the provided tools.";

/**
 * A provider streams deltas. The loop starts tools as soon as a `tool_use`
 * event arrives, so a provider that only yields at the end still works — it
 * just loses the latency win.
 */
export interface ModelProvider {
  readonly kind: string;
  stream(req: ModelRequest): AsyncGenerator<ModelEvent>;
}
