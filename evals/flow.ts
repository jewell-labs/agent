import { shownItems } from "../gui/preferences.js";
import { renderPage } from "../templates/tiny/catalog.js";

export type Trace = {
  skill: string;
  specText: string;
};

export type Proven = {
  id: string;
  title: string;
  url: string;
};

export type Verdict = "pass" | "fail" | "unfinished";

const START = "<!-- evals:start -->";
const END = "<!-- evals:end -->";

function escapeText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    if (char === '"') return "&quot;";
    return "&#39;";
  });
}

/** The public URL for one eval. No port. */
export function evalUrl(id: string): string {
  return `https://agent.localhost/evals/${id}`;
}

export function evalIdFromPath(pathname: string): string | undefined {
  const match = /^\/evals\/([a-z0-9-]+)$/.exec(pathname);
  return match?.[1];
}

export function evalTitle(markdown: string): string {
  const line = /^#\s+(.+)$/m.exec(markdown)?.[1] ?? "Eval";
  return line.replace(/[\[\]]/g, "").trim().slice(0, 80);
}

export function provenItem(id: string, title: string): Proven {
  return { id, title, url: evalUrl(id) };
}

/** The trace an agent would see after `read_skill` and `read_file`. */
export function actualFlow(trace: Trace): string {
  let types: string[] = [];
  let status = "";
  try {
    const spec = JSON.parse(trace.specText) as {
      elements?: Record<string, { type?: string; props?: { text?: string } }>;
    };
    for (const element of Object.values(spec.elements ?? {})) {
      if (element.type) types.push(element.type);
      if (element.type === "Status") status = element.props?.text ?? "";
    }
  } catch {
    types = [];
    status = "";
  }
  const named = /heading/i.test(trace.skill) && /button/i.test(trace.skill) && /status/i.test(trace.skill);
  const line = named && status.length > 0 ? `Status text is ${status}` : "Status text is missing";
  return [
    "# Actual flow",
    "",
    "```mermaid",
    "flowchart TD",
    '  task["Task: add a status line to the tiny page"]',
    '  skill["read_skill tiny"]',
    '  spec["read_file templates/tiny/spec.json"]',
    `  items["Catalog items ${types.join(", ")}"]`,
    `  line["${line}"]`,
    "  task --> skill --> spec --> items --> line",
    "```",
    "",
  ].join("\n");
}

/** The trace an agent would see after `read_preferences` and `read_file` of the catalog. */
export function preferencesFlow(prefs: string, catalogSource: string): string {
  const shown = shownItems(prefs);
  const doc =
    shown.has("Heading") && shown.has("Note")
      ? "Preferences show Heading and Note"
      : "Preferences show nothing";
  const items =
    /Heading:\s*\{/.test(catalogSource) && /Note:\s*\{/.test(catalogSource)
      ? "Catalog items Heading and Note"
      : "Catalog items are missing";
  return [
    "# Actual flow",
    "",
    "```mermaid",
    "flowchart TD",
    '  load["Page load"]',
    '  prefs["read_preferences"]',
    `  doc["${doc}"]`,
    '  catalog["read_file gui/catalog.ts"]',
    `  items["${items}"]`,
    '  stream["Chat model streams one sentence"]',
    '  decide["Decision model chooses Heading and Note"]',
    '  page["Page renders Heading and Note"]',
    "  load --> prefs --> doc --> catalog --> items --> stream --> decide --> page",
    "```",
    "",
  ].join("\n");
}

export function traceHolds(flow: string): boolean {
  if (flow.includes("read_preferences")) {
    return (
      flow.includes("read_file") &&
      flow.includes("Preferences show Heading and Note") &&
      flow.includes("Catalog items Heading and Note") &&
      !flow.includes("Preferences show nothing") &&
      !flow.includes("Catalog items are missing")
    );
  }
  return (
    flow.includes("read_skill") &&
    flow.includes("read_file") &&
    flow.includes("Heading") &&
    flow.includes("Button") &&
    flow.includes("Status") &&
    !flow.includes("Status text is missing")
  );
}

export function verdict(text: string): Verdict {
  const word = text.trim().toLowerCase().replace(/[.!]+$/g, "");
  if (word === "pass") return "pass";
  if (word === "fail") return "fail";
  return "unfinished";
}

/** The reviewer opened both reference files with `read_file`. */
export function reviewedDocs(stdout: string, expectedPath: string, actualPath: string): boolean {
  return stdout.includes("mcp__agent__read_file") && stdout.includes(expectedPath) && stdout.includes(actualPath);
}

export function reviewPrompt(id: string): string {
  return [
    "Read these two files with the read_file tool:",
    `evals/${id}/expected.md`,
    `var/evals/${id}/actual.md`,
    "The first file is the expected flow. The second is the actual flow.",
    "Do not grade any other file.",
    "Reply with one word.",
    id === "generative-chat-ui"
      ? "pass if the actual flow uses read_preferences and read_file, names Heading and Note, and the preferences show both."
      : "pass if the actual flow uses read_skill and read_file, names Heading, Button, and Status, and a status line is present.",
    "fail otherwise.",
  ].join("\n");
}

export function injectEvals(readme: string, items: Proven[]): string {
  for (const item of items) {
    if (/127\.0\.0\.1|localhost:\d|0\.0\.0\.0/.test(item.url)) {
      throw new Error("That eval URL is not allowed.");
    }
  }
  const lines = items.map((item) => `- [${item.title}](${item.url})`);
  const block = ["## Evals", "", START, ...lines, END].join("\n");
  const start = readme.indexOf("## Evals");
  if (start === -1) return `${readme.replace(/\s*$/, "")}\n\n${block}\n`;
  const end = readme.indexOf(END, start);
  const after = end === -1 ? "" : readme.slice(end + END.length).replace(/^\n/, "");
  return `${readme.slice(0, start)}${block}\n${after}`;
}

/** The eval page uses the tiny catalog's heading and status line. */
export function evalDocument(input: {
  title: string;
  status: string;
  references: { title: string; body: string }[];
}): string {
  const page = renderPage(
    {
      root: "heading",
      elements: {
        heading: { type: "Heading", props: { text: input.title }, children: ["status"] },
        status: { type: "Status", props: { text: input.status }, children: [] },
      },
    },
    "button",
  );
  const docs = input.references
    .map(
      (doc) =>
        `<section><h2>${escapeText(doc.title)}</h2><pre>${escapeText(doc.body)}</pre></section>`,
    )
    .join("");
  const form = `<form method="post"><button type="submit">Run</button></form>`;
  return page.replace("</main>", `${docs}${form}</main>`);
}

export function statusLine(value: string | undefined): string {
  if (value === "pass" || value === "fail") return value;
  if (value === "unfinished") return "The review did not finish.";
  return "Not run";
}
