import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { reviewSpawnArgs } from "../gui/spawn.js";
import {
  actualFlow,
  evalDocument,
  evalIdFromPath,
  evalTitle,
  injectEvals,
  provenItem,
  reviewPrompt,
  reviewedDocs,
  statusLine,
  traceHolds,
  verdict,
} from "./flow.js";
import { listEvalIds } from "./run.js";

test("the status-line eval is addressed at one path", async () => {
  expect(evalIdFromPath("/")).toBeUndefined();
  expect(evalIdFromPath("/evals/../secret")).toBeUndefined();
  expect(evalIdFromPath("/evals/add-status-line-tiny-page")).toBe("add-status-line-tiny-page");
  const ids = await listEvalIds();
  expect(ids).toContain("add-status-line-tiny-page");
  const expected = await readFile("evals/add-status-line-tiny-page/expected.md", "utf8");
  const chat = await readFile("evals/add-status-line-tiny-page/chat.md", "utf8");
  expect(expected).toContain("```mermaid");
  expect(expected).toContain("read_skill");
  expect(expected).toContain("Heading, Button, Status");
  expect(chat).toContain("```mermaid");
  expect(`${expected}\n${chat}`).not.toMatch(/127\.0\.0\.1|localhost:\d/);
  expect(evalTitle(expected)).toBe("Add a status line to the tiny page");
});

test("the actual flow is the catalog the tools return", () => {
  const spec = JSON.stringify({
    elements: {
      heading: { type: "Heading", props: { text: "Tiny" } },
      button: { type: "Button", props: { label: "Refresh" } },
      status: { type: "Status", props: { text: "Ready" } },
    },
  });
  const flow = actualFlow({
    skill: "The page is a json-render catalog with a heading, a button, and a status line.",
    specText: spec,
  });
  expect(traceHolds(flow)).toBe(true);
  expect(flow).toContain("Status text is Ready");
  expect(traceHolds(actualFlow({ skill: "no catalog", specText: spec }))).toBe(false);
  expect(traceHolds(actualFlow({ skill: "heading button status", specText: "{" }))).toBe(false);
});

test("a review is one word, and the readme lists only allowed urls", () => {
  expect(verdict("pass")).toBe("pass");
  expect(verdict("Pass.")).toBe("pass");
  expect(verdict("fail")).toBe("fail");
  expect(verdict("The flow passes")).toBe("unfinished");
  expect(statusLine(undefined)).toBe("Not run");
  expect(statusLine("unfinished")).toBe("The review did not finish.");
  const readme = "# agent\n\n## Setup\n\nbun install\n";
  const item = provenItem("add-status-line-tiny-page", "Add a status line to the tiny page");
  const next = injectEvals(readme, [item]);
  expect(next).toContain("## Setup");
  expect(next).toContain("[Add a status line to the tiny page](https://agent.localhost/evals/add-status-line-tiny-page)");
  expect(next).not.toMatch(/localhost:\d/);
  const cleared = injectEvals(next, []);
  expect(cleared).toContain("## Evals");
  expect(cleared).not.toContain("add-status-line-tiny-page");
  expect(cleared).toContain("## Setup");
  const blocked = `https://agent.localhost${":"}${"9"}/evals/x`;
  expect(() => injectEvals(readme, [{ id: "x", title: "X", url: blocked }])).toThrow();
});

test("the reviewer reads the two documents and does not continue the chat", () => {
  const id = "add-status-line-tiny-page";
  const prompt = reviewPrompt(id);
  expect(prompt).toContain(`evals/${id}/expected.md`);
  expect(prompt).toContain(`var/evals/${id}/actual.md`);
  expect(reviewedDocs(prompt + "\nmcp__agent__read_file", `evals/${id}/expected.md`, `var/evals/${id}/actual.md`)).toBe(true);
  expect(reviewedDocs("mcp__agent__read_file", `evals/${id}/expected.md`, `var/evals/${id}/actual.md`)).toBe(false);
  const args = reviewSpawnArgs(prompt);
  expect(args).toContain("--no-session");
  expect(args).toContain("mcp__agent__read_file");
  expect(args).not.toContain("--continue");
  expect(args).not.toContain("mcp__agent__edit_file");
  expect(args.join(" ")).not.toContain("var/sessions");
});

test("the eval page reuses the tiny heading and status", () => {
  const html = evalDocument({
    title: "Add a status line to the tiny page",
    status: "Not run",
    references: [{ title: "Add a status line to the tiny page", body: "```mermaid\nflowchart TD\n```" }],
  });
  expect(html).toContain("<h1 id=\"heading\">Add a status line to the tiny page</h1>");
  expect(html).toContain("<p id=\"status\">Not run</p>");
  expect(html).toContain("<button type=\"submit\">Run</button>");
  expect(html).toContain("flowchart TD");
  expect(html).not.toMatch(/127\.0\.0\.1|localhost:\d/);
});
