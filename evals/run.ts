import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentSettled, reviewSpawnArgs, textDelta } from "../gui/spawn.js";
import { redact } from "../mcp/errors.js";
import { inspectMap, writeCoverage } from "./coverage.js";
import {
  actualFlow,
  evalDocument,
  preferencesFlow,
  evalIdFromPath,
  evalTitle,
  injectEvals,
  provenItem,
  reviewPrompt,
  reviewedDocs,
  statusLine,
  traceHolds,
  verdict,
  type Proven,
  type Verdict,
} from "./flow.js";

type CallResult = {
  content: { type: string; text?: string }[];
  isError?: boolean;
};

function textOf(result: CallResult): string {
  return result.content[0]?.text ?? "";
}

export async function listEvalIds(root = process.cwd()): Promise<string[]> {
  const entries = await readdir(join(root, "evals"), { withFileTypes: true });
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-z0-9-]+$/.test(entry.name)) continue;
    try {
      await readFile(join(root, "evals", entry.name, "expected.md"), "utf8");
      ids.push(entry.name);
    } catch {
      // A directory without the expected flow is not an eval.
    }
  }
  ids.sort();
  return ids;
}

async function traceEval(id: string): Promise<string> {
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["mcp/server.ts"],
    cwd: process.cwd(),
    stderr: "pipe",
  });
  const client = new Client({ name: "eval", version: "1.0.0" });
  await client.connect(transport);
  try {
    if (id === "generative-chat-ui") {
      const prefs = (await client.callTool({
        name: "read_preferences",
        arguments: {},
      })) as CallResult;
      const catalog = (await client.callTool({
        name: "read_file",
        arguments: { path: "gui/catalog.ts" },
      })) as CallResult;
      if (prefs.isError || catalog.isError) return preferencesFlow("", "");
      return preferencesFlow(textOf(prefs), textOf(catalog));
    }
    const skill = (await client.callTool({
      name: "read_skill",
      arguments: { name: "tiny", section: "Catalog" },
    })) as CallResult;
    const spec = (await client.callTool({
      name: "read_file",
      arguments: { path: "templates/tiny/spec.json" },
    })) as CallResult;
    if (skill.isError || spec.isError) {
      return actualFlow({ skill: "", specText: "" });
    }
    return actualFlow({ skill: textOf(skill), specText: textOf(spec) });
  } finally {
    await client.close();
  }
}

async function review(id: string): Promise<{ word: Verdict; sawDocs: boolean }> {
  const expectedPath = `evals/${id}/expected.md`;
  const actualPath = `var/evals/${id}/actual.md`;
  const proc = Bun.spawn(["pi", ...reviewSpawnArgs(reviewPrompt(id))], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = setTimeout(() => proc.kill(), 120_000);
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let stdout = "";
  let reply = "";
  let settled = false;
  try {
    while (!settled) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      stdout += chunk;
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          const delta = textDelta(record);
          if (delta !== undefined) reply += delta;
          if (agentSettled(record)) settled = true;
        } catch {
          // Skip a line that is not JSON.
        }
      }
    }
  } finally {
    clearTimeout(timer);
    await proc.exited;
  }
  const dir = join(process.cwd(), "var", "evals", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "review.txt"), redact(reply), "utf8");
  return { word: verdict(reply), sawDocs: reviewedDocs(stdout, expectedPath, actualPath) };
}

async function lastVerdict(id: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(process.cwd(), "var", "evals", id, "result.json"), "utf8")) as {
      verdict?: string;
    };
    return raw.verdict;
  } catch {
    return undefined;
  }
}

async function referenceDocs(id: string): Promise<{ title: string; body: string }[]> {
  const dir = join(process.cwd(), "evals", id);
  const names = (await readdir(dir)).filter((name) => name.endsWith(".md")).sort((a, b) => {
    if (a === "expected.md") return -1;
    if (b === "expected.md") return 1;
    return a.localeCompare(b);
  });
  const docs = [];
  for (const name of names) {
    const body = await readFile(join(dir, name), "utf8");
    docs.push({ title: evalTitle(body), body });
  }
  return docs;
}

async function loadProven(): Promise<Proven[]> {
  const items: Proven[] = [];
  for (const id of await listEvalIds()) {
    if ((await lastVerdict(id)) !== "pass") continue;
    const expected = await readFile(join(process.cwd(), "evals", id, "expected.md"), "utf8");
    items.push(provenItem(id, evalTitle(expected)));
  }
  return items;
}

async function writeReadme(items: Proven[]): Promise<void> {
  const path = join(process.cwd(), "README.md");
  const current = await readFile(path, "utf8");
  const next = injectEvals(current, items);
  if (next !== current) await writeFile(path, next, "utf8");
}

/** Run one eval. A pass is a Pi review of the two flow documents, a trace that holds, and a source map for every diagram node. */
export async function runEval(id: string): Promise<Verdict> {
  const ids = await listEvalIds();
  if (!ids.includes(id)) return "fail";
  const dir = join(process.cwd(), "var", "evals", id);
  await mkdir(dir, { recursive: true });
  let word: Verdict = "fail";
  try {
    const mapped = await inspectMap(process.cwd(), id);
    if (!mapped.ok) {
      console.error(mapped.reason);
    } else {
      const flow = await traceEval(id);
      await writeFile(join(dir, "actual.md"), flow, "utf8");
      const reviewed = await review(id);
      word =
        reviewed.word === "pass" && reviewed.sawDocs && traceHolds(flow) ? "pass" : reviewed.word === "pass" ? "fail" : reviewed.word;
    }
    await writeFile(join(dir, "result.json"), `${JSON.stringify({ verdict: word })}\n`, "utf8");
    await writeReadme(await loadProven());
    return word;
  } finally {
    await writeCoverage(process.cwd(), await listEvalIds());
  }
}

export async function evalResponse(req: Request, url: URL): Promise<Response | null> {
  const id = evalIdFromPath(url.pathname);
  if (!id) return null;
  const ids = await listEvalIds();
  if (!ids.includes(id)) return new Response("not found", { status: 404 });
  if (req.method === "POST") {
    try {
      await runEval(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(redact(message));
    }
    return new Response(null, { status: 303, headers: { location: url.pathname } });
  }
  if (req.method !== "GET") return new Response("not found", { status: 405 });
  const docs = await referenceDocs(id);
  const html = evalDocument({
    title: evalTitle(docs[0]?.body ?? ""),
    status: statusLine(await lastVerdict(id)),
    references: docs,
  });
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

if (import.meta.main) {
  const ids = await listEvalIds();
  let failed = false;
  for (const id of ids) {
    const word = await runEval(id);
    console.log(`${id} ${word}`);
    if (word !== "pass") failed = true;
  }
  const report = JSON.parse(await readFile(join(process.cwd(), "var", "evals", "coverage.json"), "utf8")) as {
    coverage: { tested: number; total: number };
  };
  console.log(`coverage ${report.coverage.tested}/${report.coverage.total}`);
  process.exit(failed ? 1 : 0);
}
