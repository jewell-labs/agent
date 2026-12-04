const SESSION_DIR = "var/sessions";

/**
 * Argv after `pi`. Skills stay on the MCP tools, and the setup sheet stays out of the session.
 * A session note is passed with the append file, because that flag replaces discovery of it.
 */
export function chatSpawnArgs(message: string, continueSession: boolean, warning = ""): string[] {
  const args = [
    "--mode",
    "json",
    "-p",
    "--approve",
    "--no-builtin-tools",
    "--no-skills",
    "--no-context-files",
    "--tools",
    "mcp__agent__*,mcp__browser__*",
    "--model",
    "deepseek/deepseek-flash-fb",
    "--thinking",
    "high",
    "--session-dir",
    SESSION_DIR,
  ];
  if (continueSession) args.push("--continue");
  const note = sessionNote(warning);
  if (note) {
    args.push("--append-system-prompt", ".pi/APPEND_SYSTEM.md", "--append-system-prompt", note);
  }
  args.push("--", message);
  return args;
}

/** A fresh reviewer. It can read the two flow documents and cannot continue the chat session. */
export function reviewSpawnArgs(message: string): string[] {
  return [
    "--mode",
    "json",
    "-p",
    "--approve",
    "--no-builtin-tools",
    "--no-skills",
    "--no-context-files",
    "--no-session",
    "--tools",
    "mcp__agent__read_file",
    "--model",
    "deepseek/deepseek-flash-fb",
    "--thinking",
    "high",
    "--",
    message,
  ];
}

export function textDelta(record: {
  type?: string;
  assistantMessageEvent?: { type?: string; delta?: string };
}): string | undefined {
  if (record.type !== "message_update") return undefined;
  if (record.assistantMessageEvent?.type !== "text_delta") return undefined;
  return record.assistantMessageEvent.delta ?? "";
}

export function agentSettled(record: { type?: string }): boolean {
  return record.type === "agent_settled";
}

/** A drift note is prose. A path would be read as a file and would replace the operating rules. */
function sessionNote(warning: string): string | undefined {
  const note = warning.trim();
  if (note.length === 0 || note.length > 4000) return undefined;
  if (!note.includes("Latest stable is ") || note.includes("\n") || note.includes("\0")) return undefined;
  return note;
}
