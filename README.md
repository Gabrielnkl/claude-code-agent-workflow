# claude-loop-mvp

A study-sized reimplementation of the agentic loop found in **Claude Code 2.1.330**
(`~/.local/share/claude/versions/2.1.330`, sha256 `f390eaa0…`).

The goal is not to be a usable agent. It is to make the *control flow* readable:
the parts that are easy to get wrong and hard to see in a 6 MB minified bundle.

Everything runs offline. No API key, no dependencies, no install step.

```bash
bun run demo     # scripted conversation, exercises every branch
bun test         # 18 tests on the loop's guarantees
```

Requires [Bun](https://bun.sh). Nothing else.

---

## What the original does, and what this mirrors

The upstream loop lives in `chunk-yfsamrad.js` inside the shipped binary. Its
driver is literally:

```js
while (!0) { let E = yield* ly(); if (E !== mo) return E }
```

`mo` is a sentinel meaning "run another turn". This project names it `CONTINUE`.

| This repo | Upstream counterpart |
|---|---|
| `src/driver.ts` | `while(!0){ … if (E !== mo) return E }` |
| `src/turn.ts` | the `query` async generator |
| `src/types.ts` (`CONTINUE`) | the `mo` sentinel |
| `src/tools/executor.ts` | the `Ml` streaming tool executor |
| `canExecute` in the executor | `canExecuteTool(isConcurrencySafe)` |
| `src/context/compact.ts` | proactive + reactive compaction, `autoCompactWindow` |
| `src/memory/store.ts` | auto-memory store: `MEMORY.md` index, topic files, size caps |
| `src/memory/frontmatter.ts` | memory frontmatter (`name`, `description`, `metadata.type`) |
| `src/memory/selector.ts` | per-turn selector call (`{"selected_memories":[…]}`) |
| `src/memory/recall.ts` | `relevant_memories` attachment, 5 memories / 60 KiB budget |
| `src/memory/prompt.ts` | the `MEMORY.md` index in the system prompt |
| `src/policy/permissions.ts` | `canUseTool`, `getToolPermissionContext`, permission modes |
| `src/policy/stop-hooks.ts` | Stop hooks + `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` |
| `src/model/anthropic.ts` | the real provider adapter (SSE) |
| `src/model/mock.ts` | test double — not in upstream |

---

## The shape of a turn

```
driver ──> runTurn()
             │
             ├─ memory: index -> system prompt
             │          selector -> recall attachments (meta user messages)
             │
             ├─ proactive compaction (token budget check)
             │
             ├─ model stream ──┬─ text_delta ──> consumer
             │                 └─ tool_use ────> executor.add()   ← starts immediately
             │                                        │
             │                 drain() <──────────────┘  results as they finish
             │
             ├─ wait for remaining tools
             ├─ commit assistant message + tool_result message
             │
             └─ tools ran?      -> CONTINUE
                truncated?      -> CONTINUE (with a nudge)
                stop hook veto? -> CONTINUE (with the hook's reason)
                otherwise       -> { reason: "completed" }
```

Retries, compaction-on-overflow, and model fallback all happen *inside* the turn,
in the `while (true)` attempt loop.

---

## The demo

`bun run demo` prints a scripted conversation. Each line is a loop event:

```
── turn 1 ──
  ✦ memory: 2/4 recalled (274 B): project_loop.md, user_role.md
I'll inspect the workspace first.
  → list_dir (toolu_0_0)
  → read_file (toolu_0_1)          ← both start before either finishes
  ← list_dir ok 2ms: GUIDE.md ⏎ memory/ ⏎ README.md
  ← read_file ok 1ms: # A short guide to the agentic loop …
  · turn 1 → next_turn (2 tool result(s))

── turn 2 ──
  ✦ memory: none of 2 candidate(s) matched (no-selection)
  ⇩ compacted (proactive): 513 → 377 tokens
  ↻ retry 1 on mock-large: overloaded_error: upstream 529
  → grep (toolu_1_0)
  …
── turn 3 ──
  ✦ memory: none of 2 candidate(s) matched (no-selection)
  ⇩ compacted (proactive): 635 → 289 tokens
  ⇩ compacted (reactive): 289 → 281 tokens
Writing notes and saving a memory.
  → write_file (toolu_2_0)          ← notes.md
  → write_file (toolu_2_1)          ← memory/feedback_notes.md
  ← write_file ok 1ms: wrote notes.md
  → write_file (toolu_2_2)          ← memory/MEMORY.md
  ← write_file ok 1ms: wrote memory/feedback_notes.md
  → bash (toolu_2_3)
  ← write_file ok 1ms: wrote memory/MEMORY.md
  ← bash ERROR 0ms: Permission denied for "bash" (mode: acceptEdits).
  …
── turn 4 ──
  ✦ memory: 1/3 recalled (125 B): feedback_notes.md
All done.
  ! stop hook blocked completion: Stop hook: write workspace/notes.md before finishing.
  · turn 4 → next_turn (stop hook)

── turn 5 ──
Wrote notes.md and verified the workspace.
  · turn 5 → completed
```

That single run covers: memory recall, a memory write, concurrent tools, a retry,
proactive compaction, reactive compaction, a permission denial, a stop-hook veto,
and a clean exit.

The mock model is scripted (`src/index.ts`), so the output is deterministic.
The demo resets `workspace/memory/` on every run so the recall decisions stay
repeatable.

---

## Memory: what the original does

Claude Code 2.1.330 has four memory-ish layers, which are easy to conflate:

| Layer | Where it lives | When it enters the context |
|---|---|---|
| Instruction files | `~/.claude/CLAUDE.md`, `./CLAUDE.md`, `.claude/rules/*.md` | every request, always |
| Auto-memory | `~/.claude/projects/<project>/memory/MEMORY.md` + topic files | index every request; bodies on recall |
| Background passes | post-turn extractor, auto-dream | between turns or sessions |
| Transcripts | `~/.claude/projects/<project>/<session>.jsonl` | resume, not normal context |

This MVP models the second layer. The others were part of the investigation but
are not implemented.

### Auto-memory in one turn

1. `MEMORY.md` is an index of one-line pointers:
   `- [Title](file.md) — one-line hook`.
2. The index goes into the system prompt. Topic bodies do not.
3. Before the model call, a selector gets the user's request and the list of
   topic files. Upstream this is a separate model call that returns
   `{"selected_memories":["file.md", …]}`. Here it is a deterministic keyword
   scorer with the same interface.
4. At most five bodies are read, each clipped to 200 lines / 4 KiB. A body is
   injected as a meta user message beginning "Retrieved for possible relevance
   — use only if it actually applies to what the user asked."
5. A memory is not injected twice, and the session has a 60 KiB body budget.
6. Saving is two writes through the normal file tools: write the topic file,
   then add a pointer to `MEMORY.md`. `MemoryStore.save()` does both;
   `syncIndex()` is a repair path for a forgotten pointer.

The demo shows all of it: two seeded memories are recalled on turn 1, a new
memory is written on turn 3, and that new memory is recalled on turn 4.

### Observed vs inferred

Observed in the binary: the file names and caps, the `selected_memories` JSON
schema, the recall header, the exclusion of subagents and internal query
sources, the two-step write, and the four memory types (`user`, `feedback`,
`project`, `reference`).

Inferred from how the pieces connect: the exact ordering of recall relative to
compaction. The MVP recalls first so recalled messages count toward the
compaction budget. Upstream both live in the pre-request path, but the ordering
is not stated in one place.

### What the MVP leaves out

- The `CLAUDE.md` hierarchy and `@path` imports.
- The post-turn extractor (a forked, tool-restricted "saving memories" task).
- Auto-dream: the 24-hour / 5-session consolidation pass.
- Team/org memory over the server API.
- The real selector model and its fallback chain.

---

## Four things worth studying

**1. Tools start mid-stream.** `executor.add()` is called as each `tool_use` block
arrives, not after the response ends. The model keeps generating while tools run.
A naive loop loses this latency.

**2. Concurrency is declared, not inferred.** `concurrencySafe` is a property of
the tool. The executor starts a tool when nothing is running, or when it and
everything running are safe. Otherwise it stops scanning, so ordering is
preserved for mutating tools.

**3. Compaction must not split a pair.** An assistant message with `tool_use`
blocks must be followed by the user message that answers it. `compactMessages`
walks back to an assistant turn before cutting; cutting blindly leaves an
orphaned `tool_result` and a real provider rejects the request. There is a test
for this.

**4. Termination is not just `end_turn`.** A turn can end as `completed`,
`max_turns`, `aborted`, `blocking_limit`, `hook_stopped`, or `error`. Hooks can
veto completion, and the veto count is capped so a hook cannot trap the loop.

---

## Reading order

1. `src/types.ts` — messages, events, the `CONTINUE` sentinel
2. `src/driver.ts` — nine lines; the whole outer loop
3. `src/turn.ts` — the turn, annotated section by section
4. `src/tools/executor.ts` — scheduling and draining
5. `src/context/compact.ts` — the pairing invariant
6. `src/memory/frontmatter.ts` → `store.ts` — index, topic files, caps
7. `src/memory/selector.ts` → `recall.ts` — the second decision per turn
8. `src/policy/*.ts` — the two gates that can change the loop's outcome
9. `test/loop.test.ts`, `test/memory.test.ts` — the guarantees, executable

---

## Using a real model

`src/model/anthropic.ts` is a minimal SSE adapter for the Messages API. It is
not exercised by the demo or the tests.

```bash
ANTHROPIC_API_KEY=… ANTHROPIC_MODEL=… bun run src/index.ts --live
```

The tools are sandboxed to `workspace/`, and `bash` is denied by the policy.
If you switch to `bypassPermissions`, `bash` will execute — that is the point of
the permission gate, and the reason it is demonstrated as a denial.

---

## Deliberately omitted

This is a teaching model, not a port. Missing on purpose:

- **Subagents.** Upstream re-enters the same loop with an `agentId`; here it would
  only add nesting without new control flow.
- **Hooks beyond Stop.** PreToolUse/PostToolUse, MCP, and the rule language.
- **Real compaction.** Upstream asks the model to summarise. Here the summary is
  a deterministic stub so the loop's recovery path is observable.
- **Memory layers beyond auto-memory.** No `CLAUDE.md` hierarchy, post-turn
  extractor, auto-dream consolidation, or team/org memory.
- **A real recall selector.** Upstream makes a model call with a JSON schema;
  here the selector is a deterministic keyword scorer with the same interface.
- **Token counting.** `chars / 4`, not a real tokenizer.
- **Streaming UI details** (tombstones, partial-text salvage on retry).

The reference modules were extracted from the shipped binary during the
investigation. They are not checked in. The binary is at
`~/.local/share/claude/versions/2.1.330` if you want to extract them again.
