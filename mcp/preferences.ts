import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentError } from "./errors.js";
import {
  DEFAULT_PREFERENCES,
  joinDocument,
  normalizePreferenceText,
  splitDocument,
  type PreferenceDocument,
} from "../gui/preferences.js";

const RELATIVE = "var/USER_PREFERENCES.md";
const MAX_FILE = 16 * 1024;

function filePath(root: string): string {
  return join(root, RELATIVE);
}

export async function readPreferences(root: string): Promise<PreferenceDocument> {
  const path = filePath(root);
  let info;
  try {
    info = await stat(path);
  } catch {
    return { revision: 0, text: DEFAULT_PREFERENCES };
  }
  if (!info.isFile() || info.size > MAX_FILE) {
    throw agentError("preferences_invalid");
  }
  const raw = await readFile(path, "utf8");
  const document = splitDocument(raw);
  if (!document.text.trim()) return { revision: 0, text: DEFAULT_PREFERENCES };
  return document;
}

export async function writePreferences(root: string, revision: number, text: string): Promise<void> {
  const body = joinDocument(revision, normalizePreferenceText(text));
  const path = filePath(root);
  await mkdir(dirname(path), { recursive: true });
  const next = `${path}.next`;
  await writeFile(next, body, { encoding: "utf8", mode: 0o600 });
  await chmod(next, 0o600);
  await rename(next, path);
}

export async function updatePreferences(root: string, content: unknown): Promise<string> {
  let text: string;
  try {
    text = normalizePreferenceText(content);
  } catch {
    throw agentError("preferences_invalid");
  }
  const current = await readPreferences(root);
  await writePreferences(root, current.revision + 1, text);
  return text;
}
