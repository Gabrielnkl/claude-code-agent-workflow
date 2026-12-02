import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { ToolRegistry, type ToolDefinition } from "./registry";

/** Resolve inside the workspace, refusing path escapes. */
function within(workspace: string, path: string): string {
  const abs = resolve(workspace, path);
  const rel = relative(workspace, abs);
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`path escapes workspace: ${path}`);
  }
  return abs;
}

const clip = (text: string, max = 4000) =>
  text.length <= max ? text : text.slice(0, max) + `\n… [${text.length - max} chars truncated]`;

const read_file: ToolDefinition = {
  name: "read_file",
  description: "Read a UTF-8 text file from the workspace.",
  concurrencySafe: true,
  readOnly: true,
  input: { path: "file path relative to the workspace" },
  async run(input, ctx) {
    const path = within(ctx.workspace, String(input.path ?? ""));
    const text = await readFile(path, "utf8");
    return { content: clip(text), isError: false };
  },
};

const list_dir: ToolDefinition = {
  name: "list_dir",
  description: "List directory entries in the workspace.",
  concurrencySafe: true,
  readOnly: true,
  input: { path: "directory path relative to the workspace" },
  async run(input, ctx) {
    const path = within(ctx.workspace, String(input.path ?? "."));
    const entries = await readdir(path, { withFileTypes: true });
    const lines = entries
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => (e.isDirectory() ? e.name + "/" : e.name));
    return { content: lines.join("\n") || "(empty)", isError: false };
  },
};

const grep: ToolDefinition = {
  name: "grep",
  description: "Search workspace files for a literal string.",
  concurrencySafe: true,
  readOnly: true,
  input: { pattern: "literal text", path: "directory to search" },
  async run(input, ctx) {
    const pattern = String(input.pattern ?? "");
    const root = within(ctx.workspace, String(input.path ?? "."));
    const hits: string[] = [];

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > 3 || hits.length > 40) return;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && /\.(md|txt|ts|js|json)$/.test(entry.name)) {
          const text = await readFile(full, "utf8").catch(() => "");
          text.split("\n").forEach((line, i) => {
            if (line.includes(pattern) && hits.length <= 40) {
              hits.push(`${relative(ctx.workspace, full)}:${i + 1}: ${line.trim().slice(0, 120)}`);
            }
          });
        }
      }
    }

    await walk(root, 0);
    return { content: hits.join("\n") || `no matches for ${JSON.stringify(pattern)}`, isError: false };
  },
};

const write_file: ToolDefinition = {
  name: "write_file",
  description: "Write a UTF-8 text file inside the workspace.",
  concurrencySafe: false, // mutating: must not overlap with anything
  readOnly: false,
  input: { path: "file path relative to the workspace", content: "file contents" },
  async run(input, ctx) {
    const path = within(ctx.workspace, String(input.path ?? ""));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, String(input.content ?? ""), "utf8");
    return { content: `wrote ${input.path}`, isError: false };
  },
};

const bash: ToolDefinition = {
  name: "bash",
  description: "Run a shell command in the workspace. Denied by default in the demo policy.",
  concurrencySafe: false,
  readOnly: false,
  input: { command: "shell command" },
  async run(input, ctx) {
    const proc = Bun.spawn(["bash", "-lc", String(input.command ?? "")], {
      cwd: ctx.workspace,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    return { content: clip(stdout + stderr), isError: proc.exitCode !== 0 };
  },
};

export function builtinTools(): ToolRegistry {
  return new ToolRegistry()
    .register(read_file)
    .register(list_dir)
    .register(grep)
    .register(write_file)
    .register(bash);
}
