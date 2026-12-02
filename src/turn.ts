import {
  CONTINUE,
  ModelError,
  type ContentBlock,
  type LoopEvent,
  type StopReason,
  type ToolResultBlock,
  type ToolUseBlock,
  type TurnResult,
} from "./types";
import type { Session } from "./session";
import { StreamingToolExecutor } from "./tools/executor";
import { compactMessages, needsCompaction } from "./context/compact";
import { buildMemoryPrompt } from "./memory/prompt";
import { recallMemories, renderMemoryAttachment } from "./memory/recall";
import { DEFAULT_SYSTEM_PROMPT } from "./model/types";

/**
 * One turn = one model request (plus retries).
 *
 * Returns CONTINUE when the conversation must continue (tools ran, a stop hook
 * blocked, or the output was truncated). Returns a TerminalResult otherwise.
 * This mirrors the `query` generator in chunk-yfsamrad.js.
 */
export async function* runTurn(session: Session): AsyncGenerator<LoopEvent, TurnResult> {
  session.turn++;
  session.compactedThisTurn = false;
  yield { type: "turn_start", turn: session.turn };

  if (session.aborted) return { reason: "aborted", detail: "aborted before turn" };
  if (session.turn > session.options.maxTurns) {
    return { reason: "max_turns", detail: `stopped after ${session.options.maxTurns} turns` };
  }

  // 1. Memory: put the index in the system prompt, then recall bodies for this
  // request. Recall happens before compaction so recalled messages are part of
  // the budget the compaction check sees.
  let system = DEFAULT_SYSTEM_PROMPT;
  if (session.memory) {
    try {
      system += "\n\n" + (await buildMemoryPrompt(session.memory));

      if (session.options.memoryRecall) {
        const recall = await recallMemories(
          session.memory,
          session.memorySelector,
          session.lastUserText,
          session.memoryRecallState,
        );

        if (recall.considered > 0) {
          for (const memory of recall.attachments) {
            session.messages.push({
              role: "user",
              content: [{ type: "text", text: renderMemoryAttachment(memory) }],
              meta: { memoryAttachment: true },
            });
          }
          session.stats.memoriesRecalled += recall.attachments.length;

          yield {
            type: "memory_recall",
            selected: recall.attachments.map((memory) => memory.path),
            bytes: recall.attachments.reduce((sum, memory) => sum + memory.bytes, 0),
            considered: recall.considered,
            skipped: recall.skippedReason,
          };
        }
      }
    } catch (error) {
      yield {
        type: "notice",
        text: `memory unavailable: ${(error as Error).message}`,
      };
      system = DEFAULT_SYSTEM_PROMPT;
    }
  }

  // 2. Proactive compaction, before spending a request.
  if (needsCompaction(session)) {
    const delta = compactMessages(session, "proactive");
    if (delta.applied) {
      yield { type: "compact", reason: "proactive", before: delta.before, after: delta.after };
    }
  }

  const toolResults: ToolResultBlock[] = [];
  const toolUses: ToolUseBlock[] = [];
  let assistantText = "";
  let stopReason: StopReason = "end_turn";
  let executor: StreamingToolExecutor | null = null;
  let attempt = 0;

  /** Move finished tool calls into the transcript. */
  function* drain(exec: StreamingToolExecutor): Generator<LoopEvent> {
    for (const completed of exec.drain()) {
      if (completed.result.isError) session.stats.toolErrors++;
      toolResults.push({
        type: "tool_result",
        toolUseId: completed.id,
        name: completed.name,
        content: completed.result.content,
        isError: completed.result.isError,
      });
      yield {
        type: "tool_result",
        id: completed.id,
        name: completed.name,
        content: completed.result.content,
        isError: completed.result.isError,
        durationMs: completed.durationMs,
      };
    }
  }

  // 3. Attempt loop: retries, compaction, model fallback.
  while (true) {
    const attemptExecutor = new StreamingToolExecutor(
      session.tools,
      session.policy,
      { workspace: session.options.workspace, signal: session.signal },
      { onStart: () => session.stats.toolCalls++ },
    );
    executor = attemptExecutor;

    try {
      for await (const event of session.model.stream({
        messages: session.messages,
        tools: session.tools.descriptors(),
        model: session.modelName,
        system,
        signal: session.signal,
      })) {
        if (event.type === "text_delta") {
          assistantText += event.text;
          yield { type: "assistant_delta", text: event.text };
        } else if (event.type === "tool_use") {
          toolUses.push(event.block);
          attemptExecutor.add(event.block);
          yield { type: "tool_start", id: event.block.id, name: event.block.name };
        } else if (event.type === "message_stop") {
          stopReason = event.stopReason;
        } else if (event.type === "error") {
          throw event.error;
        }

        // Drain while the model is still talking.
        yield* drain(attemptExecutor);
      }
      break;
    } catch (error) {
      const failure =
        error instanceof ModelError ? error : new ModelError(String((error as Error)?.message ?? error));

      const discarded = attemptExecutor.discardAll();
      if (discarded > 0) {
        yield { type: "notice", text: `discarded ${discarded} in-flight tool call(s)` };
      }
      assistantText = "";
      toolUses.length = 0;
      toolResults.length = 0;

      if (failure.kind === "prompt_too_long" && !session.compactedThisTurn) {
        // Mark the attempt before compacting: if compaction cannot help, a
        // second prompt_too_long must fall through to fallback/blocking_limit
        // instead of looping here.
        session.compactedThisTurn = true;
        const delta = compactMessages(session, "reactive");
        if (delta.applied) {
          yield { type: "compact", reason: "reactive", before: delta.before, after: delta.after };
        } else {
          yield { type: "notice", text: "reactive compaction could not reduce the transcript" };
        }
        continue;
      }

      if (failure.kind === "retryable" && attempt < session.options.maxRetriesPerModel) {
        attempt++;
        session.stats.retries++;
        yield { type: "retry", attempt, model: session.modelName, reason: failure.message };
        continue;
      }

      const canFallBack =
        (failure.kind === "retryable" || failure.kind === "prompt_too_long") &&
        session.modelIndex < session.options.models.length - 1;

      if (canFallBack) {
        const from = session.modelName;
        session.modelIndex++;
        attempt = 0;
        yield { type: "model_switch", from, to: session.modelName, reason: failure.message };
        continue;
      }

      if (failure.kind === "prompt_too_long") {
        return { reason: "blocking_limit", detail: failure.message };
      }
      return { reason: "error", detail: failure.message };
    }
  }

  // 4. Let queued/blocked tools finish, draining as they complete.
  while (executor.hasPending()) {
    await executor.waitForNext();
    yield* drain(executor);
  }
  yield* drain(executor);

  // 5. Commit the turn.
  const assistantBlocks: ContentBlock[] = [];
  if (assistantText.trim()) assistantBlocks.push({ type: "text", text: assistantText });
  assistantBlocks.push(...toolUses);
  if (assistantBlocks.length > 0) {
    session.messages.push({ role: "assistant", content: assistantBlocks });
  }
  if (toolResults.length > 0) {
    session.messages.push({ role: "user", content: toolResults });
  }

  // 6. Decide whether the conversation continues.
  if (toolUses.length > 0) {
    yield {
      type: "turn_end",
      turn: session.turn,
      reason: "next_turn",
      detail: `${toolResults.length} tool result(s)`,
    };
    return CONTINUE;
  }

  if (stopReason === "max_tokens") {
    session.messages.push({
      role: "user",
      content: [{ type: "text", text: "Your previous response was truncated. Continue exactly where you left off." }],
    });
    yield { type: "notice", text: "max_tokens hit; asked the model to continue" };
    return CONTINUE;
  }

  // 7. Stop hooks get the last word.
  for (const hook of session.hooks) {
    const verdict = await hook({ messages: session.messages, turn: session.turn });
    if (!verdict.block) continue;

    session.stopHookBlocks++;
    if (session.stopHookBlocks > session.options.stopHookBlockCap) {
      const detail = "stop-hook block cap reached";
      yield { type: "turn_end", turn: session.turn, reason: "hook_stopped", detail };
      return { reason: "hook_stopped", detail };
    }

    session.messages.push({ role: "user", content: [{ type: "text", text: verdict.reason }] });
    yield { type: "notice", text: `stop hook blocked completion: ${verdict.reason}` };
    yield { type: "turn_end", turn: session.turn, reason: "next_turn", detail: "stop hook" };
    return CONTINUE;
  }

  yield { type: "turn_end", turn: session.turn, reason: "completed" };
  return { reason: "completed" };
}
