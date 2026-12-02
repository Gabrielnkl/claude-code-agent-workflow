import { mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import {
  formatMemory,
  indexLine,
  parseIndexLine,
  parseMemory,
  type IndexEntry,
} from "./frontmatter";
import {
  BODY_MAX_BYTES,
  BODY_MAX_LINES,
  INDEX_MAX_BYTES,
  INDEX_MAX_LINES,
  MEMORY_INDEX,
  SCAN_HEAD_BYTES,
  SCAN_HEAD_LINES,
  SCAN_MAX_FILES,
  type MemoryCandidate,
  type MemoryType,
} from "./types";

export interface SaveMemoryInput {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
}

/**
 * The on-disk side of auto-memory.
 *
 * Upstream keeps this under ~/.claude/projects/<sanitised-cwd>/memory/.
 * The demo points it at workspace/memory/ so it stays inside the sandbox.
 *
 * Two-step write, same as the real thing: write a topic file, then add a
 * one-line pointer to MEMORY.md. The index is what goes into the system
 * prompt; the topic file is only read when recall selects it.
 */
export class MemoryStore {
  constructor(readonly dir: string) {}

  get indexPath(): string {
    return join(this.dir, MEMORY_INDEX);
  }

  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** The index exactly as stored, before the prompt-size clip. */
  async readRawIndex(): Promise<string> {
    try {
      return await readFile(this.indexPath, "utf8");
    } catch (error) {
      if (isMissing(error)) return "";
      throw error;
    }
  }

  /** The index as the model sees it: at most 200 lines / 25 000 bytes. */
  async readIndex(): Promise<string> {
    return clip(await this.readRawIndex(), INDEX_MAX_BYTES, INDEX_MAX_LINES);
  }

  /**
   * Scan the topic files. Only the head of each file is read, because recall
   * needs the frontmatter, not the body. The scan is capped at 200 files.
   */
  async scan(): Promise<MemoryCandidate[]> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }

    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== MEMORY_INDEX)
      .map((entry) => entry.name)
      .sort()
      .slice(0, SCAN_MAX_FILES);

    const candidates: MemoryCandidate[] = [];
    for (const file of files) {
      const head = await readHead(join(this.dir, file));
      const parsed = parseMemory(head, basename(file, ".md"));
      candidates.push({
        path: file,
        name: parsed.name,
        description: parsed.description,
        type: parsed.type,
      });
    }
    return candidates;
  }

  /** Read one memory body, clipped to 200 lines / 4 096 bytes. */
  async readBody(
    path: string,
    maxBytes = BODY_MAX_BYTES,
    maxLines = BODY_MAX_LINES,
  ): Promise<string> {
    const text = await readFile(this.resolve(path), "utf8");
    return clip(parseMemory(text, basename(path, ".md")).body, maxBytes, maxLines);
  }

  /** Write a topic file and add/update its pointer in MEMORY.md. */
  async save(input: SaveMemoryInput): Promise<MemoryCandidate> {
    await this.ensure();

    const path = `${slug(input.name)}.md`;
    await writeFile(join(this.dir, path), formatMemory(input), "utf8");
    await this.addIndexEntry({ title: input.name, path, hook: input.description });

    return {
      path,
      name: input.name,
      description: input.description,
      type: input.type,
    };
  }

  /** Insert or replace one index pointer. MEMORY.md itself has no frontmatter. */
  async addIndexEntry(entry: { title: string; path: string; hook: string }): Promise<void> {
    await this.ensure();

    const raw = await this.readRawIndex();
    const lines = raw.split("\n");
    const line = indexLine(entry);
    const at = lines.findIndex((candidate) => candidate.includes(`](${entry.path})`));

    if (at >= 0) {
      lines[at] = line;
    } else {
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      lines.push(line);
    }

    await writeFile(this.indexPath, lines.join("\n") + "\n", "utf8");
  }

  /**
   * Repair the index: add a pointer for every topic file that is missing one.
   * Upstream can recover from a forgotten index update this way; the model is
   * still expected to maintain the index itself.
   */
  async syncIndex(): Promise<number> {
    const candidates = await this.scan();
    const raw = await this.readRawIndex();
    let added = 0;

    for (const candidate of candidates) {
      if (raw.includes(`](${candidate.path})`)) continue;
      await this.addIndexEntry({
        title: candidate.name,
        path: candidate.path,
        hook: candidate.description,
      });
      added++;
    }
    return added;
  }

  async entries(): Promise<IndexEntry[]> {
    const index = await this.readIndex();
    return index
      .split("\n")
      .map(parseIndexLine)
      .filter((entry): entry is IndexEntry => entry !== null);
  }

  private resolve(path: string): string {
    const absolute = resolve(this.dir, path);
    const rel = relative(this.dir, absolute);
    if (rel.startsWith("..") || rel.startsWith("/")) {
      throw new Error(`memory path escapes store: ${path}`);
    }
    return absolute;
  }
}

async function readHead(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(SCAN_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SCAN_HEAD_BYTES, 0);
    return buffer
      .subarray(0, bytesRead)
      .toString("utf8")
      .split("\n")
      .slice(0, SCAN_HEAD_LINES)
      .join("\n");
  } finally {
    await handle.close();
  }
}

function clip(text: string, maxBytes: number, maxLines: number): string {
  let out = text;
  const bytes = Buffer.from(out);
  if (bytes.length > maxBytes) {
    // Do not cut in the middle of a UTF-8 sequence: walk back to a start byte.
    let end = maxBytes;
    while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end--;
    out = bytes.subarray(0, end).toString("utf8");
  }
  const lines = out.split("\n");
  if (lines.length > maxLines) out = lines.slice(0, maxLines).join("\n");
  return out;
}

function slug(name: string): string {
  const value = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return value || "memory";
}

function isMissing(error: unknown): boolean {
  return (error as { code?: string } | undefined)?.code === "ENOENT";
}
