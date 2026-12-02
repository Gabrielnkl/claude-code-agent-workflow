import type { MemoryCandidate } from "./types";
import { RECALL_MAX_MEMORIES } from "./types";

/**
 * The recall selector.
 *
 * Upstream this is a second model call: it sends the user request plus the
 * memory index and asks for JSON of the form
 *
 *   {"selected_memories": ["file.md", ...]}
 *
 * That call has its own model fallback chain and is skipped for subagents and
 * for internal query sources (compaction, extraction, dreaming, suggestions).
 *
 * Here the selector is deterministic so the demo and tests stay offline. The
 * interface is the part that matters: recall is a separate decision from the
 * main turn, and it returns paths, not bodies.
 */
export interface MemorySelector {
  readonly kind: string;
  select(
    query: string,
    candidates: MemoryCandidate[],
    exclude: ReadonlySet<string>,
  ): Promise<string[]>;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "before", "but", "by",
  "can", "could", "did", "do", "does", "for", "from", "had", "has", "have",
  "how", "if", "in", "into", "is", "it", "its", "may", "might", "must", "no",
  "not", "of", "on", "or", "our", "should", "than", "that", "the", "their",
  "them", "then", "there", "these", "they", "this", "to", "was", "we", "were",
  "what", "when", "where", "which", "who", "why", "will", "with", "would",
  "you", "your",
]);

export class KeywordSelector implements MemorySelector {
  readonly kind = "keyword";

  constructor(private readonly max = RECALL_MAX_MEMORIES) {}

  async select(
    query: string,
    candidates: MemoryCandidate[],
    exclude: ReadonlySet<string>,
  ): Promise<string[]> {
    const wanted = new Set(tokenize(query));
    if (wanted.size === 0) return [];

    return candidates
      .filter((candidate) => !exclude.has(candidate.path))
      .map((candidate) => ({ candidate, score: score(wanted, candidate) }))
      .filter(({ score: value }) => value > 0)
      .sort(
        (a, b) =>
          b.score - a.score || a.candidate.path.localeCompare(b.candidate.path),
      )
      .slice(0, this.max)
      .map(({ candidate }) => candidate.path);
  }
}

function score(wanted: Set<string>, candidate: MemoryCandidate): number {
  const name = new Set(tokenize(candidate.name));
  const description = new Set(tokenize(candidate.description));
  const path = new Set(tokenize(candidate.path.replace(/\.md$/, "")));

  let total = 0;
  for (const token of wanted) {
    if (name.has(token)) total += 3;
    if (description.has(token)) total += 2;
    if (path.has(token)) total += 1;
  }
  return total;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

/** Enough stemming for "loops" to match "loop"; not a real stemmer. */
function stem(token: string): string {
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}
