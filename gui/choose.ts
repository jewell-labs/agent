import { shownItems } from "./preferences.js";

export type ChoiceQuestion = {
  instructions: string;
  criteria: Record<string, string>;
};

/** One closed question for the decision model. The example label is always one of the offered keys. */
export function choiceMessages(
  question: ChoiceQuestion,
  userRequest: string,
): { role: "system" | "user" | "assistant"; content: string }[] {
  const keys = Object.keys(question.criteria);
  const example = keys.find((key) => key.startsWith("use:")) ?? keys.find((key) => key !== "unavailable" && key !== "omit") ?? keys[0] ?? "omit";
  return [
    {
      role: "system",
      content: `Reply with one of these labels and no other text: ${keys.join(", ")}.`,
    },
    { role: "user", content: "Include the page heading." },
    { role: "assistant", content: example },
    { role: "user", content: `${question.instructions}\n${userRequest}`.slice(0, 900) },
  ];
}

/** A label the model actually produced. An empty result means the caller should use the document. */
export function answerChoice(
  text: string,
  entries: { token: string; logprob: number }[],
  criteria: Record<string, string>,
): string | undefined {
  const keys = Object.keys(criteria);
  let best: { key: string; mass: number } | undefined;
  for (const entry of entries) {
    const token = entry.token.trim();
    if (!keys.includes(token) || !Number.isFinite(entry.logprob)) continue;
    const mass = Math.exp(entry.logprob);
    if (!best || mass > best.mass) best = { key: token, mass };
  }
  if (best) return best.key;
  const lower = text.toLowerCase();
  let found: { key: string; index: number } | undefined;
  for (const key of [...keys].sort((a, b) => b.length - a.length)) {
    const index = lower.indexOf(key.toLowerCase());
    if (index >= 0 && (!found || index < found.index)) found = { key, index };
  }
  return found?.key;
}

/** When the model misses every label, follow the show lines in the preferences. */
export function fallbackChoice(criteria: Record<string, string>, preferences: string): string {
  const keys = Object.keys(criteria);
  if (keys.includes("stack")) return "stack";
  const show = shownItems(preferences);
  for (const key of keys) {
    if (!key.startsWith("use:")) continue;
    const name = key.slice(4);
    const type = name === "heading" ? "Heading" : name === "note" ? "Note" : "";
    if (type && (show.size === 0 || show.has(type))) return key;
  }
  if (keys.includes("omit")) return "omit";
  return keys.find((key) => key !== "unavailable") ?? keys[0] ?? "omit";
}
