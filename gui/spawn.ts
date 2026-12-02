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
    "deepseek/deepseek-flash",
    "--thinking",
    "low",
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

/** A drift note is prose. A path would be read as a file and would replace the operating rules. */
function sessionNote(warning: string): string | undefined {
  const note = warning.trim();
  if (note.length === 0 || note.length > 4000) return undefined;
  if (!note.includes("Latest stable is ") || note.includes("\n") || note.includes("\0")) return undefined;
  return note;
}
