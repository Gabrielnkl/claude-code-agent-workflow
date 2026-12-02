import type { ToolDescriptor } from "../types";

export interface ToolContext {
  workspace: string;
  signal: AbortSignal;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /**
   * The scheduling bit that matters. Two concurrency-safe tools may overlap;
   * anything else runs alone. Claude Code exposes this per tool and the
   * executor refuses to start an unsafe tool while anything is in flight.
   */
  concurrencySafe: boolean;
  readOnly: boolean;
  input: Record<string, string>;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  descriptors(): ToolDescriptor[] {
    return this.all().map(({ name, description, concurrencySafe, readOnly }) => ({
      name,
      description,
      concurrencySafe,
      readOnly,
    }));
  }
}
