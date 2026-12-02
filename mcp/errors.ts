import { VercelError, isVercelError } from "@vercel/error";
import { buildErrorResponseData } from "@vercel/error/server";

/** Public sentences for tool failures. The code is the stable part. */
export const CODES = {
  path_escapes: "That path leaves the working directory.",
  revision_invalid: "That revision is not allowed.",
  server_name_reserved: "That server name is reserved.",
  script_binds_port: "That script binds a port.",
  server_not_ready: "That server did not become ready.",
  skill_unknown: "That skill is not in the catalog.",
  skill_section_unknown: "That section is not in the outline.",
  state_invariant_dropped: "That check drops an invariant or property.",
  state_invariant_missing: "That check names no invariant.",
  state_bounds: "That check shrinks a bound.",
  state_not_checked: "That check did not finish. It is not a pass.",
  state_spec: "That specification did not check.",
  state_unavailable: "The Stately studio is not available.",
  state_name: "That model name is not allowed.",
  preferences_invalid: "Those preferences must be text, at most 8 KiB.",
} as const;

export type AgentCode = keyof typeof CODES;

/** A model-visible error. The public sentence is the only text that leaves the process. */
export function agentError(code: AgentCode, message = CODES[code]): VercelError {
  return new VercelError(message, {
    scope: "agent",
    code,
    public: { message },
  });
}

/** JSON the tool returns. Scope, code, and the public sentence. No developer text. */
export function publicText(error: unknown): string | undefined {
  if (!isVercelError(error)) return undefined;
  return JSON.stringify(buildErrorResponseData(error));
}

/** Hide a loopback host or a port that a child process printed. */
export function redact(text: string): string {
  return text
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?/gi, "[local]")
    .replace(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+\b/gi, "[local]")
    .replace(/\bport\s+\d+\b/gi, "port [assigned]");
}
