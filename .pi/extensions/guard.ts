import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BLOCKED_TOOLS = new Set([
  "bash",
  "powershell",
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
]);

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (BLOCKED_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: `${event.toolName} is disabled; use the agent MCP tools instead`,
      };
    }
    return undefined;
  });
}
