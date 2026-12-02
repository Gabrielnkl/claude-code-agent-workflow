import { ModelError, type Message, type ModelEvent, type StopReason } from "../types";
import { DEFAULT_SYSTEM_PROMPT, type ModelProvider, type ModelRequest } from "./types";

/**
 * Minimal real-provider adapter (Anthropic Messages API, SSE).
 *
 * Not exercised by the demo or the tests: it needs ANTHROPIC_API_KEY and
 * network access. It exists so you can point the same loop at a real model.
 */

function toApiMessages(messages: Message[]) {
  return messages.map((m) => ({
    role: m.role,
    content: m.content.map((b) => {
      if (b.type === "text") return { type: "text", text: b.text };
      if (b.type === "tool_use") return { type: "tool_use", id: b.id, name: b.name, input: b.input };
      return { type: "tool_result", tool_use_id: b.toolUseId, content: b.content, is_error: b.isError };
    }),
  }));
}

const STOP: Record<string, StopReason> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
};

export class AnthropicModel implements ModelProvider {
  readonly kind = "anthropic";

  constructor(
    private readonly apiKey = process.env.ANTHROPIC_API_KEY ?? "",
    private readonly maxTokens = 1024,
  ) {
    if (!this.apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  }

  async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: req.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: this.maxTokens,
        stream: true,
        system: req.system ?? DEFAULT_SYSTEM_PROMPT,
        messages: toApiMessages(req.messages),
        tools: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: { type: "object", properties: {} },
        })),
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      const kind = response.status === 429 || response.status >= 500 ? "retryable" : "fatal";
      throw new ModelError(`HTTP ${response.status}: ${body.slice(0, 200)}`, kind, response.status);
    }
    if (!response.body) throw new ModelError("empty response body");

    // Tool inputs stream as partial JSON; buffer per block index.
    const toolBuffers = new Map<number, { id: string; name: string; json: string }>();
    let stopReason: StopReason = "end_turn";

    const decoder = new TextDecoder();
    let buffer = "";

    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (!payload || payload === "[DONE]") continue;

          const event = JSON.parse(payload) as any;

          if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
            toolBuffers.set(event.index, {
              id: event.content_block.id,
              name: event.content_block.name,
              json: "",
            });
          } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
            yield { type: "text_delta", text: event.delta.text };
          } else if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
            const entry = toolBuffers.get(event.index);
            if (entry) entry.json += event.delta.partial_json ?? "";
          } else if (event.type === "content_block_stop") {
            const entry = toolBuffers.get(event.index);
            if (entry) {
              toolBuffers.delete(event.index);
              yield {
                type: "tool_use",
                block: {
                  type: "tool_use",
                  id: entry.id,
                  name: entry.name,
                  input: entry.json ? JSON.parse(entry.json) : {},
                },
              };
            }
          } else if (event.type === "message_delta" && event.delta?.stop_reason) {
            stopReason = STOP[event.delta.stop_reason] ?? "end_turn";
          } else if (event.type === "error") {
            throw new ModelError(event.error?.message ?? "stream error", "retryable");
          }
        }
      }
    }

    yield { type: "message_stop", stopReason };
  }
}
