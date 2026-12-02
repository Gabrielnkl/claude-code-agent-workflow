import { test, expect } from "bun:test";
import { Session, DEFAULT_OPTIONS, type SessionOptions } from "../src/session";
import { MockModel, type MockStep } from "../src/model/mock";
import { ToolRegistry, type ToolDefinition } from "../src/tools/registry";
import { Permissions } from "../src/policy/permissions";
import { allowAll, type StopHook } from "../src/policy/stop-hooks";
import { runAgent } from "../src/driver";
import { compactMessages } from "../src/context/compact";
import { ModelError, type LoopEvent, type TerminalResult } from "../src/types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function options(overrides: Partial<SessionOptions> = {}): SessionOptions {
  return { ...DEFAULT_OPTIONS, workspace: process.cwd(), streamDelayMs: 0, ...overrides };
}

function makeSession(
  model: MockModel,
  tools: ToolRegistry,
  opts: Partial<SessionOptions> = {},
  hooks: StopHook[] = [allowAll],
): Session {
  const session = new Session(
    model,
    tools,
    new Permissions("bypassPermissions"),
    hooks,
    options(opts),
  );
  session.addUserText("test task");
  return session;
}

async function run(session: Session): Promise<{ events: LoopEvent[]; result: TerminalResult }> {
  const events: LoopEvent[] = [];
  const iterator = runAgent(session);
  while (true) {
    const next = await iterator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

function recordingTool(concurrencySafe: boolean, trace: string[], delayMs = 25): ToolDefinition {
  return {
    name: "slow",
    description: "records start/end",
    concurrencySafe,
    readOnly: true,
    input: {},
    async run() {
      trace.push("start");
      await sleep(delayMs);
      trace.push("end");
      return { content: "ok", isError: false };
    },
  };
}

test("runs tools, feeds results back, then completes", async () => {
  const script: MockStep[] = [
    { tools: [{ name: "slow", input: {} }], stop: "tool_use" },
    { text: "done", stop: "end_turn" },
  ];
  const tools = new ToolRegistry().register(recordingTool(true, []));
  const session = makeSession(new MockModel(script, 0), tools);

  const { result } = await run(session);

  expect(result.reason).toBe("completed");
  expect(session.turn).toBe(2);
  expect(session.messages.some((m) => m.content.some((b) => b.type === "tool_result"))).toBe(true);
});

test("concurrency-safe tools overlap", async () => {
  const trace: string[] = [];
  const script: MockStep[] = [
    {
      tools: [
        { name: "slow", input: {} },
        { name: "slow", input: {} },
      ],
      stop: "tool_use",
    },
    { text: "done", stop: "end_turn" },
  ];
  const tools = new ToolRegistry().register(recordingTool(true, trace));

  await run(makeSession(new MockModel(script, 0), tools));

  expect(trace).toEqual(["start", "start", "end", "end"]);
});

test("unsafe tools are serialised", async () => {
  const trace: string[] = [];
  const script: MockStep[] = [
    {
      tools: [
        { name: "slow", input: {} },
        { name: "slow", input: {} },
      ],
      stop: "tool_use",
    },
    { text: "done", stop: "end_turn" },
  ];
  const tools = new ToolRegistry().register(recordingTool(false, trace));

  await run(makeSession(new MockModel(script, 0), tools));

  expect(trace).toEqual(["start", "end", "start", "end"]);
});

test("stops at max turns", async () => {
  const script: MockStep[] = [{ tools: [{ name: "slow", input: {} }], stop: "tool_use" }];
  const tools = new ToolRegistry().register(recordingTool(true, [], 0));
  const session = makeSession(new MockModel(script, 0), tools, { maxTurns: 2 });

  const { result } = await run(session);

  expect(result.reason).toBe("max_turns");
  expect(session.turn).toBe(3);
});

test("a stop hook can force another turn", async () => {
  const script: MockStep[] = [
    { text: "All done.", stop: "end_turn" },
    { text: "All done for real.", stop: "end_turn" },
  ];
  let fired = false;
  const hook: StopHook = async () => {
    if (fired) return { block: false };
    fired = true;
    return { block: true, reason: "not yet" };
  };
  const session = makeSession(new MockModel(script, 0), new ToolRegistry(), {}, [hook]);

  const { result } = await run(session);

  expect(result.reason).toBe("completed");
  expect(session.turn).toBe(2);
  expect(session.stopHookBlocks).toBe(1);
});

test("retryable errors are retried before failing", async () => {
  const script: MockStep[] = [{ text: "ok", stop: "end_turn" }];
  const model = new MockModel(script, 0);
  model.failNext(0, new ModelError("overloaded", "retryable"));
  const session = makeSession(model, new ToolRegistry(), { maxRetriesPerModel: 1 });

  const { result } = await run(session);

  expect(result.reason).toBe("completed");
  expect(session.stats.retries).toBe(1);
});

test("compaction shrinks the transcript", async () => {
  const session = makeSession(new MockModel([{ text: "x", stop: "end_turn" }], 0), new ToolRegistry(), {
    contextWindowTokens: 10,
  });

  for (let i = 0; i < 4; i++) {
    session.addUserText("x".repeat(400));
    session.messages.push({ role: "assistant", content: [{ type: "text", text: "y".repeat(400) }] });
  }

  const delta = compactMessages(session, "proactive");

  expect(delta.applied).toBe(true);
  expect(delta.after).toBeLessThan(delta.before);
  expect(session.stats.compactions).toBe(1);
  expect(session.messages.some((m) => m.meta?.compactSummary)).toBe(true);

  // The tail must still start at an assistant message: no orphaned tool results.
  const firstTail = session.messages.findIndex((m, i) => i > 1);
  expect(session.messages[firstTail]?.role).toBe("assistant");
});
