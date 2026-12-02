import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatMemory, parseMemory } from "../src/memory/frontmatter";
import { MemoryStore } from "../src/memory/store";
import { KeywordSelector } from "../src/memory/selector";
import { recallMemories, type RecallState } from "../src/memory/recall";
import { buildMemoryPrompt } from "../src/memory/prompt";
import { Session, DEFAULT_OPTIONS, type SessionOptions } from "../src/session";
import { MockModel, type MockStep } from "../src/model/mock";
import { ToolRegistry } from "../src/tools/registry";
import { Permissions } from "../src/policy/permissions";
import { allowAll } from "../src/policy/stop-hooks";
import { runAgent } from "../src/driver";
import type { LoopEvent, TerminalResult } from "../src/types";
import type { MemoryCandidate } from "../src/memory/types";

const dirs: string[] = [];

async function tempStore(): Promise<MemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "claude-memory-"));
  dirs.push(dir);
  return new MemoryStore(dir);
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function candidate(path: string): MemoryCandidate {
  return {
    path,
    name: path.replace(/\.md$/, ""),
    description: "loop",
    type: "project",
  };
}

function options(overrides: Partial<SessionOptions> = {}): SessionOptions {
  return { ...DEFAULT_OPTIONS, workspace: process.cwd(), streamDelayMs: 0, ...overrides };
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

test("frontmatter round-trips name, description, type and body", () => {
  const text = formatMemory({
    name: "User profile",
    description: "Staff engineer studying loops.",
    type: "user",
    body: "Prefers plain language.",
  });

  const parsed = parseMemory(text, "fallback");

  expect(parsed.name).toBe("User profile");
  expect(parsed.description).toBe("Staff engineer studying loops.");
  expect(parsed.type).toBe("user");
  expect(parsed.body.trim()).toBe("Prefers plain language.");
});

test("the index is clipped to 200 lines and 25 000 bytes", async () => {
  const store = await tempStore();
  await store.ensure();
  const text = Array.from(
    { length: 250 },
    (_, i) => `- [m${i}](m${i}.md) — ${"x".repeat(120)}`,
  ).join("\n");
  await writeFile(store.indexPath, text, "utf8");

  const clipped = await store.readIndex();

  expect(clipped.split("\n").length).toBeLessThanOrEqual(200);
  expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(25_000);
});

test("the scan stops at 200 topic files", async () => {
  const store = await tempStore();
  await store.ensure();

  await Promise.all(
    Array.from({ length: 205 }, (_, i) =>
      writeFile(
        join(store.dir, `m${String(i).padStart(3, "0")}.md`),
        formatMemory({
          name: `Memory ${i}`,
          description: "loop",
          type: "project",
          body: "x",
        }),
        "utf8",
      ),
    ),
  );

  const scanned = await store.scan();

  expect(scanned.length).toBe(200);
  expect(scanned.some((entry) => entry.path === "MEMORY.md")).toBe(false);
});

test("save writes a topic file and appends an index pointer", async () => {
  const store = await tempStore();

  const saved = await store.save({
    name: "User profile",
    description: "Staff engineer studying loops.",
    type: "user",
    body: "Prefers plain language.",
  });

  expect(saved.path).toBe("user-profile.md");
  expect(await store.readIndex()).toContain(
    "- [User profile](user-profile.md) — Staff engineer studying loops.",
  );

  const scanned = await store.scan();
  expect(scanned).toEqual([
    {
      path: "user-profile.md",
      name: "User profile",
      description: "Staff engineer studying loops.",
      type: "user",
    },
  ]);
  expect(await store.readBody("user-profile.md")).toContain("Prefers plain language.");
});

test("saving the same memory updates its pointer instead of duplicating it", async () => {
  const store = await tempStore();

  await store.save({
    name: "User profile",
    description: "old hook",
    type: "user",
    body: "first",
  });
  await store.save({
    name: "User profile",
    description: "new hook",
    type: "user",
    body: "second",
  });

  const index = await store.readIndex();
  expect(index.match(/\]\(user-profile\.md\)/g)?.length).toBe(1);
  expect(index).toContain("— new hook");
  expect((await store.readBody("user-profile.md")).trim()).toBe("second");
});

test("syncIndex backfills a topic file the model forgot to index", async () => {
  const store = await tempStore();
  await store.ensure();
  await writeFile(
    join(store.dir, "orphan.md"),
    formatMemory({
      name: "Orphan memory",
      description: "Was written but never indexed.",
      type: "project",
      body: "Recover me.",
    }),
    "utf8",
  );

  const added = await store.syncIndex();

  expect(added).toBe(1);
  expect(await store.readIndex()).toContain(
    "- [Orphan memory](orphan.md) — Was written but never indexed.",
  );
  expect(await store.syncIndex()).toBe(0);
});

test("the selector returns at most five memories and honours exclusions", async () => {
  const selector = new KeywordSelector();
  const candidates = Array.from({ length: 7 }, (_, i) => candidate(`m${i}.md`));

  const first = await selector.select("loop", candidates, new Set());
  expect(first.length).toBe(5);

  const excluded = new Set(first);
  const second = await selector.select("loop", candidates, excluded);
  expect(second.length).toBe(2);
  expect(second.every((path) => !excluded.has(path))).toBe(true);
});

test("recall enforces the session byte budget", async () => {
  const store = await tempStore();
  for (let i = 0; i < 3; i++) {
    await store.save({
      name: `Loop memory ${i}`,
      description: "loop",
      type: "project",
      body: "x".repeat(80),
    });
  }

  const state: RecallState = { surfaced: new Set(), bytes: 0 };
  const limits = { maxMemories: 5, sessionBytes: 100, bodyBytes: 4096, bodyLines: 200 };
  const selector = new KeywordSelector();

  const first = await recallMemories(store, selector, "loop", state, limits);
  expect(first.attachments.length).toBe(1);
  expect(state.bytes).toBeLessThanOrEqual(100);

  const second = await recallMemories(store, selector, "loop", state, limits);
  expect(second.attachments.length).toBe(0);
  expect(second.skippedReason).toBe("budget");
});

test("recall injects meta user messages into the transcript", async () => {
  const store = await tempStore();
  await store.save({
    name: "Loop notes",
    description: "The agent loop is the subject.",
    type: "project",
    body: "The loop is a generator that returns a sentinel.",
  });

  const script: MockStep[] = [{ text: "done", stop: "end_turn" }];
  const session = new Session(
    new MockModel(script, 0),
    new ToolRegistry(),
    new Permissions("bypassPermissions"),
    [allowAll],
    options({ memoryDir: store.dir }),
  );
  session.addUserText("Tell me about the loop");

  const { events, result } = await run(session);

  expect(result.reason).toBe("completed");
  expect(session.stats.memoriesRecalled).toBe(1);

  const recall = events.find((event) => event.type === "memory_recall");
  expect(recall?.type).toBe("memory_recall");
  if (recall?.type === "memory_recall") {
    expect(recall.selected).toEqual(["loop-notes.md"]);
    expect(recall.bytes).toBeGreaterThan(0);
  }

  const attachment = session.messages.find((message) => message.meta?.memoryAttachment);
  expect(attachment).toBeDefined();
  expect(attachment?.content[0]?.type).toBe("text");
  if (attachment?.content[0]?.type === "text") {
    expect(attachment.content[0].text).toContain("Retrieved for possible relevance");
    expect(attachment.content[0].text).toContain("The loop is a generator");
  }
});

test("the system prompt carries the MEMORY.md index, not every body", async () => {
  const store = await tempStore();
  await store.save({
    name: "Loop notes",
    description: "The agent loop is the subject.",
    type: "project",
    body: "BODY THAT SHOULD NOT BE IN THE SYSTEM PROMPT",
  });

  const prompt = await buildMemoryPrompt(store);

  expect(prompt).toContain(store.dir);
  expect(prompt).toContain("## MEMORY.md");
  expect(prompt).toContain("[Loop notes](loop-notes.md)");
  expect(prompt).not.toContain("BODY THAT SHOULD NOT BE IN THE SYSTEM PROMPT");
});

test("recall skips an empty query", async () => {
  const store = await tempStore();
  const result = await recallMemories(
    store,
    new KeywordSelector(),
    "   ",
    { surfaced: new Set(), bytes: 0 },
  );

  expect(result.attachments).toEqual([]);
  expect(result.skippedReason).toBe("no-query");
});
