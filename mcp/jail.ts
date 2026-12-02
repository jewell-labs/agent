import { resolve, relative, isAbsolute, sep } from "node:path";
import { agentError } from "./errors.js";

const cwd = process.cwd();

/**
 * Resolve a path against the process working directory and reject any path
 * that escapes it or is an absolute path outside it.
 */
export function resolveInside(input: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw agentError("path_escapes", "A path is required.");
  }
  const abs = resolve(cwd, input);
  const rel = relative(cwd, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw agentError("path_escapes");
  }
  return abs;
}

/** True when a path name must not be staged, such as a private key or secret. */
export function isSecretName(input: string): boolean {
  const base = input.split("/").pop() ?? input;
  if (base === ".env" || base === "auth.json") return true;
  if (base.endsWith(".pem")) return true;
  if (base.startsWith("id_")) return true;
  return false;
}
