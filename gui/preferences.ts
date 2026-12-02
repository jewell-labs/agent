/** The browser copy of this document. The agent reads and updates the same text. */
export const PREFERENCES_KEY = "USER_PREFERENCES.md";

export const DEFAULT_PREFERENCES = `# UI preferences

- density: comfortable
- tone: quiet
- show: Heading
- show: Note
`;

const REVISION = /^<!-- revision: (\d+) -->\n/;
const MAX_BYTES = 8192;

export type PreferenceDocument = {
  revision: number;
  text: string;
};

export type PreferenceFlags = {
  density: "comfortable" | "compact";
  tone: "quiet" | "bright";
};

export function splitDocument(raw: string): PreferenceDocument {
  const match = REVISION.exec(raw);
  if (!match) return { revision: 0, text: raw };
  const revision = Number(match[1]);
  if (!Number.isInteger(revision) || revision < 0) return { revision: 0, text: raw };
  return { revision, text: raw.slice(match[0].length) };
}

export function joinDocument(revision: number, text: string): string {
  return `<!-- revision: ${revision} -->\n${text}`;
}

/** Keep the markdown the person and the agent edit. Drop a stale revision line. */
export function normalizePreferenceText(input: unknown): string {
  if (typeof input !== "string" || input.includes("\0")) {
    throw new Error("Preferences must be text.");
  }
  const text = splitDocument(input).text.replace(/\s+$/g, "");
  if (!text.trim()) throw new Error("Preferences are empty.");
  const body = text.endsWith("\n") ? text : `${text}\n`;
  if (new TextEncoder().encode(body).length > MAX_BYTES) {
    throw new Error("Preferences are too long.");
  }
  return body;
}

export function shownItems(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/^\s*-\s*show:\s*([A-Za-z]+)\s*$/gm)) {
    found.add(match[1] ?? "");
  }
  found.delete("");
  return found;
}

export function preferenceFlags(text: string): PreferenceFlags {
  const density = /^\s*-\s*density:\s*(compact|comfortable)\s*$/im.exec(text);
  const tone = /^\s*-\s*tone:\s*(quiet|bright)\s*$/im.exec(text);
  return {
    density: density?.[1]?.toLowerCase() === "compact" ? "compact" : "comfortable",
    tone: tone?.[1]?.toLowerCase() === "bright" ? "bright" : "quiet",
  };
}

/** A short line for the Note catalog item. Prop text stays fixed before the model runs. */
export function noteText(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") && !line.toLowerCase().startsWith("- show:"));
  const sentence = lines
    .slice(0, 3)
    .map((line) => line.slice(2))
    .join(". ");
  const clipped = sentence.replace(/[\r\n\0]/g, " ").slice(0, 180);
  return clipped || "Saved in this browser.";
}
