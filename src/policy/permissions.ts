/**
 * Permission gate.
 *
 * Claude Code has `canUseTool` + `getToolPermissionContext` and the modes
 * default / acceptEdits / plan / bypassPermissions / dontAsk. This is the
 * same decision table, minus the rule-language and the UI.
 */

export type PermissionMode = "default" | "acceptEdits" | "bypassPermissions" | "plan";
export type Decision = "allow" | "deny" | "ask";

export class Permissions {
  constructor(
    public readonly mode: PermissionMode = "default",
    private readonly deny: string[] = [],
    private readonly ask: string[] = [],
  ) {}

  decide(tool: { name: string; readOnly: boolean }): Decision {
    if (this.deny.includes(tool.name)) return "deny";
    if (this.mode === "bypassPermissions") return "allow";

    // Plan mode: inspect freely, change nothing.
    if (this.mode === "plan") return tool.readOnly ? "allow" : "deny";

    if (this.ask.includes(tool.name)) return "ask";
    if (tool.readOnly) return "allow";
    if (this.mode === "acceptEdits" && tool.name === "write_file") return "allow";

    // Anything mutating in default mode needs confirmation.
    return "ask";
  }
}
