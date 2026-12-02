import type { MemoryType } from "./types";

/**
 * A deliberately small YAML subset.
 *
 * Upstream memories look like:
 *
 *   ---
 *   name: User profile
 *   description: Staff engineer studying agent loops.
 *   metadata:
 *     type: user
 *   ---
 *   The body starts here.
 *
 * We do not need a YAML parser for that shape, and avoiding one keeps the
 * study model dependency-free.
 */

export interface ParsedMemory {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
}

export interface MemoryInput {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
}

export interface IndexEntry {
  title: string;
  path: string;
  hook: string;
}

const MEMORY_TYPES: MemoryType[] = ["user", "feedback", "project", "reference"];

export function isMemoryType(value: string): value is MemoryType {
  return (MEMORY_TYPES as string[]).includes(value);
}

export function parseMemory(text: string, fallbackName: string): ParsedMemory {
  const { fields, body } = splitFrontmatter(text);

  const name = fields.name?.trim() || fallbackName;
  const description = fields.description?.trim() || firstLine(body) || "(no description)";
  const rawType = fields["metadata.type"] ?? fields.type ?? "project";
  const type = isMemoryType(rawType) ? rawType : "project";

  return { name, description, type, body };
}

export function formatMemory(input: MemoryInput): string {
  const body = input.body.replace(/\r\n/g, "\n").trim();

  return [
    "---",
    `name: ${JSON.stringify(input.name)}`,
    `description: ${JSON.stringify(input.description)}`,
    "metadata:",
    `  type: ${input.type}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

/** One index line: `- [Title](file.md) — one-line hook`. */
export function indexLine(entry: IndexEntry): string {
  return `- [${oneLine(entry.title)}](${entry.path}) — ${oneLine(entry.hook)}`;
}

export function parseIndexLine(line: string): IndexEntry | null {
  const match = /^-\s+\[(.*?)\]\((.*?)\)\s+—\s+(.*)$/.exec(line.trim());
  if (!match) return null;
  return { title: match[1]!, path: match[2]!, hook: match[3]! };
}

function splitFrontmatter(text: string): {
  fields: Record<string, string>;
  body: string;
} {
  const normalised = text.replace(/\r\n/g, "\n");
  const lines = normalised.split("\n");
  if (lines[0]?.trim() !== "---") return { fields: {}, body: normalised };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return { fields: {}, body: normalised };

  const fields: Record<string, string> = {};
  let section = "";

  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    const colon = line.indexOf(":");
    if (colon === -1) continue;

    const key = line.slice(0, colon).trim();
    const raw = line.slice(colon + 1).trim();

    if (indent === 0) {
      section = key;
      if (raw) fields[key] = scalar(raw);
    } else if (section === "metadata") {
      if (raw) fields[`metadata.${key}`] = scalar(raw);
    }
  }

  return {
    fields,
    body: lines.slice(end + 1).join("\n").replace(/^\n+/, ""),
  };
}

function scalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function firstLine(body: string): string {
  const line = body.split("\n").find((l) => l.trim().length > 0) ?? "";
  return oneLine(line).slice(0, 160);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[\[\]]/g, "").trim();
}
