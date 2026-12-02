import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSecretName } from "../mcp/jail.js";

/** Version 1 attachments are a repo file plus a symbol in that file. Unknown fields are ignored. */
export type Attachment = {
  file: string;
  symbol: string;
};

export type CoverageReport = {
  version: 1;
  coverage: { tested: number; total: number; ratio: number };
  tested: string[];
  untested: string[];
  evals: {
    id: string;
    verdict: string;
    map: "ok" | "invalid";
    nodes: Record<string, Attachment[]>;
  }[];
};

const EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".html", ".md", ".json"]);
const SKIP_DIR = new Set(["node_modules", "var", ".git", "dist", "coverage"]);
const LOCKS = new Set(["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]);
const NODE = /^\s*([A-Za-z_][\w]*)\s*(?:\[|\(|\{|@)/;

type MapView =
  | { ok: true; nodes: Record<string, Attachment[]> }
  | { ok: false; reason: string };

export function diagramNodes(markdown: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const block of markdown.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)) {
    for (const line of (block[1] ?? "").split("\n")) {
      const id = NODE.exec(line)?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

/** First-party files an eval can cover. A new file of these kinds joins the set on the next run. */
export async function coverageUniverse(root: string): Promise<string[]> {
  const realRoot = await realpath(root);
  const found: string[] = [];
  await walk(realRoot, realRoot, found);
  found.sort();
  return found;
}

export async function inspectMap(root: string, id: string): Promise<MapView> {
  if (!/^[a-z0-9-]+$/.test(id)) return { ok: false, reason: `${id} source map is not an eval` };
  let markdown = "";
  try {
    markdown = await readFile(join(root, "evals", id, "expected.md"), "utf8");
  } catch {
    return { ok: false, reason: `${id} source map is missing the diagram` };
  }
  const diagram = diagramNodes(markdown);
  if (diagram.length === 0) return { ok: false, reason: `${id} source map diagram has no nodes` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(root, "evals", id, "sources.json"), "utf8"));
  } catch {
    return { ok: false, reason: `${id} source map is missing` };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    return { ok: false, reason: `${id} source map version is not supported` };
  }
  const raw = (parsed as { nodes?: unknown }).nodes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${id} source map has no nodes` };
  }
  const listed = Object.keys(raw);
  const wanted = new Set(diagram);
  for (const idNode of diagram) {
    if (!listed.includes(idNode)) return { ok: false, reason: `${id} source map is missing ${idNode}` };
  }
  for (const idNode of listed) {
    if (!wanted.has(idNode)) return { ok: false, reason: `${id} source map has an extra node ${idNode}` };
  }
  const universe = new Set(await coverageUniverse(root));
  const nodes: Record<string, Attachment[]> = {};
  for (const idNode of diagram) {
    const rows = (raw as Record<string, unknown>)[idNode];
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, reason: `${id} source map has no file for ${idNode}` };
    }
    const attachments: Attachment[] = [];
    for (const row of rows) {
      const file = row && typeof row === "object" ? (row as { file?: unknown }).file : undefined;
      const symbol = row && typeof row === "object" ? (row as { symbol?: unknown }).symbol : undefined;
      if (typeof file !== "string" || typeof symbol !== "string" || symbol.length < 2 || symbol.length > 80) {
        return { ok: false, reason: `${id} source map attachment for ${idNode} is not a file and symbol` };
      }
      if (symbol.includes("\n") || symbol.includes("\0")) {
        return { ok: false, reason: `${id} source map symbol for ${idNode} is not usable` };
      }
      const rel = repoFile(root, file);
      if (!rel || !universe.has(rel)) {
        return { ok: false, reason: `${id} source map file for ${idNode} is outside the coverage set` };
      }
      let body = "";
      try {
        body = await readFile(join(root, rel), "utf8");
      } catch {
        return { ok: false, reason: `${id} source map file for ${idNode} is unreadable` };
      }
      if (!body.includes(symbol)) {
        return { ok: false, reason: `${id} source map symbol ${symbol} is missing from ${rel}` };
      }
      attachments.push({ file: rel, symbol });
    }
    nodes[idNode] = attachments;
  }
  return { ok: true, nodes };
}

export async function coverageReport(root: string, ids: string[]): Promise<CoverageReport> {
  const universe = await coverageUniverse(root);
  const tested = new Set<string>();
  const evals: CoverageReport["evals"] = [];
  for (const id of ids) {
    const verdict = await storedVerdict(root, id);
    const inspected = await inspectMap(root, id);
    if (inspected.ok && verdict === "pass") {
      for (const rows of Object.values(inspected.nodes)) {
        for (const row of rows) tested.add(row.file);
      }
    }
    evals.push({
      id,
      verdict,
      map: inspected.ok ? "ok" : "invalid",
      nodes: inspected.ok ? inspected.nodes : {},
    });
  }
  const testedList = universe.filter((file) => tested.has(file));
  const untested = universe.filter((file) => !tested.has(file));
  const total = universe.length;
  const ratio = total === 0 ? 0 : Math.round((testedList.length / total) * 10000) / 10000;
  return {
    version: 1,
    coverage: { tested: testedList.length, total, ratio },
    tested: testedList,
    untested,
    evals,
  };
}

export async function writeCoverage(root: string, ids: string[]): Promise<CoverageReport> {
  const report = await coverageReport(root, ids);
  const dir = join(root, "var", "evals");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "coverage.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

async function walk(dir: string, root: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIR.has(entry.name)) continue;
    if (entry.name.startsWith(".") && entry.name !== ".pi") continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(abs, root, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isSecretName(entry.name) || LOCKS.has(entry.name) || !EXTS.has(extname(entry.name))) continue;
    let real = abs;
    try {
      real = await realpath(abs);
    } catch {
      continue;
    }
    const rel = relative(root, real).split(sep).join("/");
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || isEvalDoc(rel)) continue;
    out.push(rel);
  }
}

function isEvalDoc(rel: string): boolean {
  return /^evals\/[a-z0-9-]+\/(?:expected\.md|chat\.md|sources\.json)$/.test(rel);
}

function repoFile(root: string, input: string): string | undefined {
  if (input !== input.trim() || input === "" || input.includes("\0") || input.includes("\\")) return undefined;
  if (input.startsWith("/") || input.split("/").includes("..") || input.split("/").includes(".")) return undefined;
  const abs = resolve(root, input);
  const rel = relative(root, abs).split(sep).join("/");
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel;
}

async function storedVerdict(root: string, id: string): Promise<string> {
  try {
    const raw = JSON.parse(await readFile(join(root, "var", "evals", id, "result.json"), "utf8")) as {
      verdict?: unknown;
    };
    if (raw.verdict === "pass" || raw.verdict === "fail" || raw.verdict === "unfinished") return raw.verdict;
  } catch {
    // A missing result has not run.
  }
  return "not-run";
}
