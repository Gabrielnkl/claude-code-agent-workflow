import type { MemorySelector } from "./selector";
import type { MemoryStore } from "./store";
import {
  BODY_MAX_BYTES,
  BODY_MAX_LINES,
  RECALL_MAX_MEMORIES,
  RECALL_SESSION_BYTES,
  type MemoryAttachment,
} from "./types";

export interface RecallState {
  /** Paths already injected in this session; never injected twice. */
  surfaced: Set<string>;
  /** Body bytes injected so far, against the session budget. */
  bytes: number;
}

export interface RecallLimits {
  maxMemories: number;
  sessionBytes: number;
  bodyBytes: number;
  bodyLines: number;
}

export const DEFAULT_RECALL_LIMITS: RecallLimits = {
  maxMemories: RECALL_MAX_MEMORIES,
  sessionBytes: RECALL_SESSION_BYTES,
  bodyBytes: BODY_MAX_BYTES,
  bodyLines: BODY_MAX_LINES,
};

export interface RecallResult {
  attachments: MemoryAttachment[];
  considered: number;
  skippedReason?: "no-query" | "no-candidates" | "no-selection" | "budget";
}

/**
 * Select and read memories for one turn.
 *
 * Mirrors the upstream shape:
 *   - one selector decision per turn
 *   - at most five memories
 *   - a memory already surfaced is not surfaced again
 *   - the session has a 60 KiB body budget
 *
 * The selector returns paths; bodies are read only for the selected files.
 */
export async function recallMemories(
  store: MemoryStore,
  selector: MemorySelector,
  query: string,
  state: RecallState,
  limits: RecallLimits = DEFAULT_RECALL_LIMITS,
): Promise<RecallResult> {
  if (!query.trim()) {
    return { attachments: [], considered: 0, skippedReason: "no-query" };
  }

  const candidates = await store.scan();
  const eligible = candidates.filter((candidate) => !state.surfaced.has(candidate.path));
  if (eligible.length === 0) {
    return { attachments: [], considered: 0, skippedReason: "no-candidates" };
  }

  const selected = await selector.select(query, eligible, state.surfaced);
  if (selected.length === 0) {
    return { attachments: [], considered: eligible.length, skippedReason: "no-selection" };
  }

  const byPath = new Map(eligible.map((candidate) => [candidate.path, candidate]));
  const attachments: MemoryAttachment[] = [];

  for (const path of selected.slice(0, limits.maxMemories)) {
    const candidate = byPath.get(path);
    if (!candidate) continue;

    let body: string;
    try {
      body = await store.readBody(path, limits.bodyBytes, limits.bodyLines);
    } catch {
      continue; // file disappeared between scan and read
    }

    const bytes = Buffer.byteLength(body);
    if (state.bytes + bytes > limits.sessionBytes) continue;

    state.surfaced.add(path);
    state.bytes += bytes;
    attachments.push({ ...candidate, body, bytes });
  }

  return {
    attachments,
    considered: eligible.length,
    ...(attachments.length === 0 ? { skippedReason: "budget" as const } : {}),
  };
}

/**
 * Upstream renders recall as a meta user message beginning with this exact
 * sentence, so the model knows the text is retrieved context, not a new
 * instruction from the user.
 */
export function renderMemoryAttachment(memory: MemoryAttachment): string {
  return [
    "Retrieved for possible relevance — use only if it actually applies to what the user asked.",
    "",
    `<memory path="${memory.path}" type="${memory.type}">`,
    memory.body.trim(),
    "</memory>",
  ].join("\n");
}
