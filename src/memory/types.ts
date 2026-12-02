/**
 * Memory types and limits.
 *
 * These numbers come from the auto-memory implementation in Claude Code
 * 2.1.330 (chunk-y0hd37p8.js / chunk-2m4crnnm.js):
 *
 *   MEMORY.md index     200 lines, 25 000 bytes
 *   topic file body     200 lines, 4 096 bytes
 *   directory scan      30 lines / 64 KiB of each file, 200 files
 *   recall per turn     at most 5 memories
 *   recall per session  61 440 bytes
 *
 * Upstream also caps the whole directory at roughly four index sizes
 * (100 000 bytes). The MVP enforces the read-side caps, not the write-side
 * directory cap.
 */

export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryCandidate {
  /** Path relative to the memory directory, e.g. "feedback_testing.md". */
  path: string;
  name: string;
  description: string;
  type: MemoryType;
}

export interface MemoryAttachment extends MemoryCandidate {
  /** The body after the frontmatter, already clipped to the body limits. */
  body: string;
  bytes: number;
}

export const MEMORY_INDEX = "MEMORY.md";

export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25_000;

export const SCAN_MAX_FILES = 200;
export const SCAN_HEAD_LINES = 30;
export const SCAN_HEAD_BYTES = 65_536;

export const BODY_MAX_LINES = 200;
export const BODY_MAX_BYTES = 4_096;

export const RECALL_MAX_MEMORIES = 5;
export const RECALL_SESSION_BYTES = 61_440;
