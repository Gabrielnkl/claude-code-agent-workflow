import { mkdir, writeFile, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { Session, DEFAULT_OPTIONS } from "./session";
import { MockModel, type MockStep } from "./model/mock";
import { AnthropicModel } from "./model/anthropic";
import { builtinTools } from "./tools/builtin";
import { Permissions } from "./policy/permissions";
import { requireNotesHook } from "./policy/stop-hooks";
import { runAgent } from "./driver";
import { ModelError, type LoopEvent, type TerminalResult } from "./types";
import { formatMemory } from "./memory/frontmatter";

const workspace = join(import.meta.dir, "..", "workspace");
const memoryDir = join(workspace, "memory");

async function seedWorkspace() {
  await mkdir(workspace, { recursive: true });

  const readme = join(workspace, "README.md");
  try {
    await access(readme);
  } catch {
    await writeFile(
      readme,
      [
        "# Demo workspace",
        "",
        "This file exists so the agent has something to read and grep.",
        "The agentic loop is the subject of this project.",
        "Try editing this text and re-running the demo.",
      ].join("\n"),
      "utf8",
    );
  }

  const guide = join(workspace, "GUIDE.md");
  try {
    await access(guide);
  } catch {
    await writeFile(guide, GUIDE, "utf8");
  }
}

/**
 * Seed memories. These are deliberately small, but they show the two layers:
 * MEMORY.md is the index that always goes into the system prompt, and each
 * topic file is a body that only recall can pull in.
 */
const MEMORY_TOPICS = [
  {
    path: "user_role.md",
    name: "User profile",
    description: "Staff engineer studying agent loops; prefers plain-language explanations.",
    type: "user" as const,
    body:
      "The user is a staff engineer studying how agent loops work. They prefer " +
      "plain-language explanations that separate observed behavior from inference.",
  },
  {
    path: "feedback_testing.md",
    name: "Testing feedback",
    description: "Run the test suite before claiming a task is complete.",
    type: "feedback" as const,
    body:
      "Before saying a task is complete, run the tests and report the result. " +
      "Do not claim success from inspection alone.",
  },
  {
    path: "project_loop.md",
    name: "Project context",
    description: "claude-loop-mvp is a study-sized model of Claude Code's agent loop.",
    type: "project" as const,
    body:
      "This project reimplements the control flow of Claude Code 2.1.330 in " +
      "TypeScript. The goal is readability, not feature parity.",
  },
  {
    path: "reference_bun.md",
    name: "Reference: Bun",
    description: "Bun documentation lives at bun.sh.",
    type: "reference" as const,
    body: "Use https://bun.sh/docs for Bun APIs. The project has no npm dependencies.",
  },
];

const MEMORY_INDEX =
  MEMORY_TOPICS.map(
    (topic) => `- [${topic.name}](${topic.path}) — ${topic.description}`,
  ).join("\n") + "\n";

const NOTES_MEMORY = formatMemory({
  name: "Notes feedback",
  description: "Write notes.md before finishing a workspace task.",
  type: "feedback",
  body:
    "When a task asks for notes, write notes.md and mention it in the final " +
    "message so a stop hook can see that the work is done.",
});

const MEMORY_INDEX_WITH_NOTES =
  MEMORY_INDEX +
  "- [Notes feedback](feedback_notes.md) — Write notes.md before finishing a workspace task.\n";

async function seedMemory() {
  // Reset so repeated demo runs start from the same four memories.
  await rm(memoryDir, { recursive: true, force: true });
  await mkdir(memoryDir, { recursive: true });

  for (const topic of MEMORY_TOPICS) {
    await writeFile(join(memoryDir, topic.path), formatMemory(topic), "utf8");
  }
  await writeFile(join(memoryDir, "MEMORY.md"), MEMORY_INDEX, "utf8");
}

/** Long enough that dropping it during compaction is visible in the token count. */
const GUIDE = `# A short guide to the agentic loop

The loop is a generator. Each turn performs exactly one model request and
returns either the CONTINUE sentinel or a terminal result. The driver re-enters
the turn whenever it sees the sentinel, which is how tool results become the
next model input without the turn function calling itself.

Tools are dispatched while the model is still streaming. A tool marked
concurrency-safe may overlap with other concurrency-safe tools; anything else
runs alone, and the queue stops at the first unsafe entry so ordering is kept.

Context is managed inside the loop rather than around it. Before a request the
session checks an estimated token budget and compacts if it is over the line.
If the provider still rejects the request as too long, the loop compacts
reactively and retries the same step. A retry that fails again escalates to the
model fallback chain, and only then to a blocking limit.

Stop hooks run when the model believes it is finished. A hook may veto the
completion and inject a reason, which becomes another user message and forces
another turn. The number of vetoes is capped so a hook cannot trap the agent.

Every branch above is a terminal reason in the transcript: completed, max_turns,
aborted, blocking_limit, hook_stopped, or error.
`;


/** A scripted conversation that exercises every branch of the loop. */
const script: MockStep[] = [
  {
    text: "I'll inspect the workspace first.",
    tools: [
      { name: "list_dir", input: { path: "." } },
      { name: "read_file", input: { path: "GUIDE.md" } },
    ],
    stop: "tool_use",
  },
  {
    tools: [{ name: "grep", input: { pattern: "loop", path: "." } }],
    stop: "tool_use",
  },
  {
    text: "Writing notes and saving a memory.",
    tools: [
      { name: "write_file", input: { path: "notes.md", content: "# Notes\n\nGenerated by the demo loop.\n" } },
      {
        name: "write_file",
        input: { path: "memory/feedback_notes.md", content: NOTES_MEMORY },
      },
      {
        name: "write_file",
        input: { path: "memory/MEMORY.md", content: MEMORY_INDEX_WITH_NOTES },
      },
      { name: "bash", input: { command: "echo this should never run" } },
    ],
    stop: "tool_use",
  },
  { text: "All done.", stop: "end_turn" },
  { text: "Wrote notes.md and verified the workspace.", stop: "end_turn" },
];

let midLine = false;

function render(event: LoopEvent): void {
  if (event.type === "assistant_delta") {
    process.stdout.write(event.text);
    midLine = true;
    return;
  }
  if (midLine) {
    process.stdout.write("\n");
    midLine = false;
  }

  switch (event.type) {
    case "turn_start":
      console.log(`\n── turn ${event.turn} ──`);
      break;
    case "tool_start":
      console.log(`\n  → ${event.name} (${event.id})`);
      break;
    case "tool_result":
      console.log(
        `  ← ${event.name} ${event.isError ? "ERROR" : "ok"} ${event.durationMs}ms: ` +
          event.content.replace(/\n/g, " ⏎ ").slice(0, 110),
      );
      break;
    case "compact":
      console.log(`  ⇩ compacted (${event.reason}): ${event.before} → ${event.after} tokens`);
      break;
    case "memory_recall":
      if (event.selected.length === 0) {
        console.log(
          `  ✦ memory: none of ${event.considered} candidate(s) matched` +
            (event.skipped ? ` (${event.skipped})` : ""),
        );
      } else {
        console.log(
          `  ✦ memory: ${event.selected.length}/${event.considered} recalled ` +
            `(${event.bytes} B): ${event.selected.join(", ")}`,
        );
      }
      break;
    case "retry":
      console.log(`  ↻ retry ${event.attempt} on ${event.model}: ${event.reason}`);
      break;
    case "model_switch":
      console.log(`  ⇄ model ${event.from} → ${event.to}: ${event.reason}`);
      break;
    case "notice":
      console.log(`  ! ${event.text}`);
      break;
    case "turn_end":
      console.log(`\n  · turn ${event.turn} → ${event.reason}${event.detail ? ` (${event.detail})` : ""}`);
      break;
  }
}

async function main() {
  await seedWorkspace();
  await seedMemory();

  const live = process.argv.includes("--live");
  let model;
  let models: string[];

  if (live) {
    const name = process.env.ANTHROPIC_MODEL;
    if (!name) {
      console.error("--live requires ANTHROPIC_MODEL (and ANTHROPIC_API_KEY).");
      process.exit(1);
    }
    model = new AnthropicModel();
    models = [name];
  } else {
    const mock = new MockModel(script, 6);
    // One transport failure and one context overflow, so the demo shows both paths.
    mock.failNext(1, new ModelError("overloaded_error: upstream 529", "retryable"));
    mock.failNext(2, new ModelError("prompt is too long: 214321 tokens > 200000 maximum", "prompt_too_long"));
    model = mock;
    models = ["mock-large", "mock-backup"];
  }

  const session = new Session(
    model,
    builtinTools(),
    // acceptEdits allows writes; bash is denied outright to show the gate.
    new Permissions("acceptEdits", ["bash"]),
    [requireNotesHook()],
    {
      ...DEFAULT_OPTIONS,
      workspace,
      memoryDir,
      memoryRecall: true,
      // Small window so compaction happens during a short demo.
      contextWindowTokens: 300,
      models,
    },
  );

  session.addUserText("Look around the workspace, then write notes.md summarising the loop.");

  const iterator = runAgent(session);
  let final: TerminalResult | undefined;

  while (true) {
    const next = await iterator.next();
    if (next.done) {
      final = next.value;
      break;
    }
    render(next.value);
  }

  console.log("\n" + "─".repeat(60));
  console.log(`result: ${final?.reason}${final?.detail ? ` — ${final.detail}` : ""}`);
  console.log(
    `turns=${session.turn} tools=${session.stats.toolCalls} toolErrors=${session.stats.toolErrors} ` +
      `compactions=${session.stats.compactions} retries=${session.stats.retries} ` +
      `memories=${session.stats.memoriesRecalled} messages=${session.messages.length}`,
  );
  console.log(`transcript written to ${workspace}/notes.md`);
  console.log(`memory index: ${memoryDir}/MEMORY.md`);
}

await main();
