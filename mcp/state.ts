import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isVercelError } from "@vercel/error";
import { agentError, CODES, redact, type AgentCode } from "./errors.js";

/** The checker stops here. A longer run is not a request this tool accepts. */
export const CHECK_SECONDS = 30;

const NAME_RE = /^agent-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type StateRunner = (input: {
  spec: string;
  config: string;
  out: string;
  timeoutSeconds: number;
}) => Promise<{ exitCode: number; stderr: string }>;

export type StagedChange = { status: "change" | "delete"; path: string; from?: string };

export type GitView = {
  staged: () => Promise<StagedChange[]>;
  show: (rev: "HEAD" | "INDEX", path: string) => Promise<string | undefined>;
};

export type StudioClient = {
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
};

export type StateDeps = {
  root: string;
  fetch: typeof fetch;
  runner: StateRunner;
  studio: StudioClient;
  git: GitView;
};

type RuleRow = { name: string; outcome: string };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function insideRoot(root: string, input: string): string {
  if (input.length === 0 || input.startsWith("-")) {
    throw agentError("path_escapes");
  }
  const abs = resolve(root, input);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw agentError("path_escapes");
  }
  return abs;
}

function scrub(text: string): string {
  return redact(text)
    .replace(/\/(?:Users|private|tmp|var)\/[^\s"']+/g, "[path]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

function stripComments(config: string): string {
  return config
    .split("\n")
    .map((line) => {
      const mark = line.indexOf("\\*");
      return mark < 0 ? line : line.slice(0, mark);
    })
    .join("\n");
}

/** INVARIANT and PROPERTY names TLC is asked to decide. */
export function ruleNames(config: string): string[] {
  const names: string[] = [];
  for (const match of stripComments(config).matchAll(
    /^(?:INVARIANT|INVARIANTS|PROPERTY|PROPERTIES)\b(.*)$/gm,
  )) {
    for (const name of match[1].split(/\s+/)) {
      if (IDENT.test(name)) names.push(name);
    }
  }
  return names;
}

/** Integer CONSTANT assignments. A smaller later value is a weaker model. */
export function integerBounds(config: string): Map<string, number> {
  const bounds = new Map<string, number>();
  for (const match of stripComments(config).matchAll(
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|<-)\s*(-?\d+)\b/g,
  )) {
    bounds.set(match[1], Number(match[2]));
  }
  return bounds;
}

function named(code: AgentCode, names: string[]): never {
  const shown = names.filter((name) => IDENT.test(name)).slice(0, 8);
  const base = CODES[code].replace(/\.$/, "");
  throw agentError(code, shown.length ? `${base}: ${shown.join(", ")}.` : CODES[code]);
}

/** Refuse a config that deletes a rule or shrinks an integer constant. */
export function compareConfig(previous: string | undefined, next: string): void {
  const nextRules = ruleNames(next);
  if (nextRules.length === 0) throw agentError("state_invariant_missing");
  if (previous === undefined) return;
  const lost = ruleNames(previous).filter((name) => !nextRules.includes(name));
  if (lost.length) named("state_invariant_dropped", lost);
  const nextBounds = integerBounds(next);
  const shrunk: string[] = [];
  for (const [name, value] of integerBounds(previous)) {
    const later = nextBounds.get(name);
    if (later === undefined || later < value) shrunk.push(name);
  }
  if (shrunk.length) named("state_bounds", shrunk);
}

function rowsOf(result: unknown): RuleRow[] {
  if (!result || typeof result !== "object") return [];
  const rules = (result as { rules?: unknown }).rules;
  if (!Array.isArray(rules)) return [];
  return rules.map((rule, index) => {
    const row = rule as { name?: string; id?: string; outcome?: string; status?: string };
    return {
      name: typeof row.name === "string" ? row.name : typeof row.id === "string" ? row.id : `rule-${index}`,
      outcome: row.outcome ?? row.status ?? "",
    };
  });
}

/** A finished hold or counterexample. A timeout or an undecided rule is not a pass. */
export function classifyResult(result: unknown): { verdict: "holds" | "broken"; rules: RuleRow[] } {
  const rules = rowsOf(result);
  const complete = (result as { checker?: { complete?: boolean } } | null)?.checker?.complete;
  const decided = rules.length > 0 && rules.every((rule) => rule.outcome === "holds" || rule.outcome === "broken");
  if (complete === false || !decided) throw agentError("state_not_checked");
  const verdict = rules.some((rule) => rule.outcome === "broken") ? "broken" : "holds";
  return { verdict, rules };
}

function traceOf(result: unknown): string | undefined {
  const examples = (result as { counterexamples?: unknown } | null)?.counterexamples;
  if (!Array.isArray(examples) || examples.length === 0) return undefined;
  const text = scrub(JSON.stringify(examples[0]));
  return text.length ? text : undefined;
}

function receiptPath(root: string, specHash: string, configHash: string): string {
  return join(root, "var/state-receipts", `${specHash}-${configHash}.json`);
}

async function writeReceipt(
  root: string,
  specHash: string,
  configHash: string,
  verdict: "holds" | "broken",
): Promise<void> {
  const path = receiptPath(root, specHash, configHash);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ verdict })}\n`);
}

async function hasReceipt(root: string, specHash: string, configHash: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(receiptPath(root, specHash, configHash), "utf8")) as {
      verdict?: string;
    };
    return parsed.verdict === "holds" || parsed.verdict === "broken";
  } catch {
    return false;
  }
}

function pairKey(path: string): string | undefined {
  if (path.endsWith(".tla")) return path.slice(0, -4);
  if (path.endsWith(".cfg")) return path.slice(0, -4);
  return undefined;
}

/**
 * A staged specification needs a finished check of the bytes about to be committed,
 * and those bytes may not weaken the rules or the integer bounds.
 */
export async function assertStateCommit(deps: StateDeps): Promise<void> {
  const staged = await deps.git.staged();
  const specs = staged.filter((change) => pairKey(change.path));
  if (specs.length === 0) return;
  for (const change of specs) {
    if (change.status === "delete") throw agentError("state_invariant_dropped");
  }
  const keys = new Set(specs.map((change) => pairKey(change.path) as string));
  const stagedPaths = new Set(staged.map((change) => change.path));
  for (const key of keys) {
    const tlaPath = `${key}.tla`;
    const cfgPath = `${key}.cfg`;
    const spec = stagedPaths.has(tlaPath)
      ? await deps.git.show("INDEX", tlaPath)
      : await deps.git.show("HEAD", tlaPath);
    const config = stagedPaths.has(cfgPath)
      ? await deps.git.show("INDEX", cfgPath)
      : await deps.git.show("HEAD", cfgPath);
    if (spec === undefined || config === undefined) throw agentError("state_spec");
    let previous: string | undefined = config;
    if (stagedPaths.has(cfgPath)) {
      previous = await deps.git.show("HEAD", cfgPath);
      if (previous === undefined) {
        const from = specs.find((change) => change.path === cfgPath)?.from;
        if (from) previous = await deps.git.show("HEAD", from);
      }
    }
    compareConfig(previous, config);
    if (!(await hasReceipt(deps.root, sha256(spec), sha256(config)))) {
      throw agentError("state_not_checked");
    }
  }
}

async function readRequired(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw agentError("state_spec");
  }
}

export async function stateCheck(
  deps: StateDeps,
  input: { spec: string; config?: string },
): Promise<string> {
  if (!input.spec.endsWith(".tla")) throw agentError("state_spec");
  const specAbs = insideRoot(deps.root, input.spec);
  const configRel = input.config ?? input.spec.replace(/\.tla$/, ".cfg");
  if (!configRel.endsWith(".cfg")) throw agentError("state_spec");
  const configAbs = insideRoot(deps.root, configRel);
  const spec = await readRequired(specAbs);
  const config = await readRequired(configAbs);
  const specRel = relative(deps.root, specAbs);
  const cfgRel = relative(deps.root, configAbs);
  compareConfig(await deps.git.show("HEAD", cfgRel), config);
  const out = join(deps.root, "var/state-runs", randomUUID());
  await mkdir(dirname(out), { recursive: true });
  let stderr = "";
  try {
    const run = await deps.runner({
      spec: specAbs,
      config: configAbs,
      out,
      timeoutSeconds: CHECK_SECONDS,
    });
    stderr = run.stderr;
  } catch (error) {
    if (isVercelError(error)) throw error;
    const detail = scrub(error instanceof Error ? error.message : "");
    if (detail) throw agentError("state_spec", detail);
    throw agentError("state_spec");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(out, "check-result.json"), "utf8"));
  } catch {
    const detail = scrub(stderr);
    if (detail) throw agentError("state_spec", detail);
    throw agentError("state_not_checked");
  }
  const classified = classifyResult(parsed);
  await writeReceipt(deps.root, sha256(spec), sha256(config), classified.verdict);
  const body: Record<string, unknown> = {
    verdict: classified.verdict,
    rules: classified.rules,
    note: "A hold is a finite check. It is not a proof of the application.",
  };
  const graph = join(out, "graph.json");
  try {
    await readFile(graph);
    body.graph = relative(deps.root, graph);
  } catch {
    // A finished check can lack a diagram. The verdict still stands.
  }
  const trace = classified.verdict === "broken" ? traceOf(parsed) : undefined;
  if (trace) body.trace = trace;
  return JSON.stringify(body);
}

function assertModelName(name: string): void {
  if (!NAME_RE.test(name) || name.length > 48) throw agentError("state_name");
}

function studioPath(listed: unknown, name: string): string | undefined {
  const machines = (listed as { machines?: unknown } | null)?.machines;
  if (!Array.isArray(machines)) return undefined;
  const wanted = `${name}.json`;
  for (const machine of machines) {
    const source = machine as { source?: { path?: string }; path?: string };
    const path = source.source?.path ?? source.path;
    if (typeof path !== "string" || path.includes("..") || path.startsWith("/")) continue;
    if (path === wanted || path.endsWith(`/${wanted}`)) return path;
  }
  return undefined;
}

export async function stateSave(
  deps: StateDeps,
  input: { name: string; graph: string },
): Promise<string> {
  assertModelName(input.name);
  const graphAbs = insideRoot(deps.root, input.graph);
  const rel = relative(deps.root, graphAbs);
  if (!rel.startsWith(`var/state-runs/`)) throw agentError("state_spec");
  const raw = await readRequired(graphAbs);
  if (Buffer.byteLength(raw, "utf8") > 2 * 1024 * 1024) throw agentError("state_spec");
  let graph: unknown;
  try {
    graph = JSON.parse(raw);
  } catch {
    throw agentError("state_spec");
  }
  classifyResult(JSON.parse(await readRequired(join(dirname(graphAbs), "check-result.json"))));
  await deps.studio.call("save_stately_check_result", { name: input.name, graph });
  return JSON.stringify({ name: input.name, saved: true });
}

export async function stateRead(deps: StateDeps, input: { name: string }): Promise<string> {
  assertModelName(input.name);
  const path = studioPath(await deps.studio.call("list_machines", {}), input.name);
  if (!path) throw agentError("state_unavailable");
  const model = await deps.studio.call("get_machine", { path });
  const text = redact(JSON.stringify(model)).replace(/\/(?:Users|private|tmp)\/[^\s"']+/g, "[path]");
  if (Buffer.byteLength(text, "utf8") > 256 * 1024) throw agentError("state_spec");
  return text;
}

function safeGitPath(path: string | undefined): string | undefined {
  if (!path || path.startsWith("-") || path.startsWith("/") || path.includes("..") || path.includes("\\")) {
    return undefined;
  }
  return path;
}

/** `git diff --name-status` lines. A rename keeps the old path so the commit gate can see it. */
export function parseStatus(text: string): StagedChange[] {
  const changes: StagedChange[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    const renamed = status.startsWith("R") || status.startsWith("C");
    const path = safeGitPath(renamed ? parts[parts.length - 1] : parts[1]);
    if (!path) continue;
    const from = renamed ? safeGitPath(parts[1]) : undefined;
    changes.push({
      status: status.startsWith("D") ? "delete" : "change",
      path,
      ...(from ? { from } : {}),
    });
  }
  return changes;
}

async function gitText(root: string, args: string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { code, stdout };
}

export function repoGit(root: string): GitView {
  return {
    staged: async () => {
      const result = await gitText(root, ["diff", "--cached", "--name-status"]);
      if (result.code !== 0) throw agentError("state_spec");
      return parseStatus(result.stdout);
    },
    show: async (rev, path) => {
      const spec = rev === "INDEX" ? `:${path}` : `${rev}:${path}`;
      const result = await gitText(root, ["show", spec]);
      if (result.code !== 0) return undefined;
      return result.stdout;
    },
  };
}

let scriptPromise: Promise<string> | undefined;

async function ensureScripts(fetchImpl: typeof fetch): Promise<string> {
  const cache = join(homedir(), ".cache/stately/agent-scripts");
  const stampPath = join(cache, "sha");
  await mkdir(cache, { recursive: true });
  let sha = "";
  try {
    const response = await fetchImpl("https://api.github.com/repos/statelyai/skills/commits/main", {
      headers: { accept: "application/vnd.github+json", "user-agent": "agent" },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok) {
      const body = (await response.json()) as { sha?: string };
      if (body.sha && /^[a-f0-9]{40}$/.test(body.sha)) sha = body.sha;
    }
  } catch {
    sha = "";
  }
  let stamped = "";
  try {
    stamped = (await readFile(stampPath, "utf8")).trim();
  } catch {
    stamped = "";
  }
  const entryOf = (commit: string) =>
    join(cache, commit, "skills/stately/scripts/stately-check.mjs");
  if (sha && stamped === sha) {
    try {
      await readFile(entryOf(sha));
      return entryOf(sha);
    } catch {
      // The stamp outlived the files. Download again.
    }
  }
  if (!sha && stamped) {
    try {
      await readFile(entryOf(stamped));
      return entryOf(stamped);
    } catch {
      throw agentError("state_unavailable");
    }
  }
  if (!sha) throw agentError("state_unavailable");
  const response = await fetchImpl("https://codeload.github.com/statelyai/skills/tar.gz/refs/heads/main", {
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw agentError("state_unavailable");
  const archive = join(cache, "src.tar.gz");
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  const listed = Bun.spawn(["tar", "-tzf", archive], { stdout: "pipe", stderr: "ignore" });
  const names = await new Response(listed.stdout).text();
  if ((await listed.exited) !== 0) throw agentError("state_unavailable");
  const entry = names.split("\n").find((name) => name.endsWith("/skills/stately/scripts/stately-check.mjs"));
  if (!entry) throw agentError("state_unavailable");
  const prefix = entry.slice(0, entry.indexOf("/skills/stately/scripts/stately-check.mjs"));
  const dest = join(cache, sha);
  await mkdir(dest, { recursive: true });
  const extracted = Bun.spawn(["tar", "-xzf", archive, "-C", dest, "--strip-components=1", prefix], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await extracted.exited) !== 0) throw agentError("state_unavailable");
  await writeFile(stampPath, `${sha}\n`);
  return entryOf(sha);
}

export function defaultRunner(fetchImpl: typeof fetch): StateRunner {
  return async (input) => {
    if (!scriptPromise) {
      scriptPromise = ensureScripts(fetchImpl).catch((error: unknown) => {
        scriptPromise = undefined;
        throw error;
      });
    }
    const entry = await scriptPromise;
    const proc = Bun.spawn(
      [
        "bun",
        entry,
        "check",
        input.spec,
        "--config",
        input.config,
        "--out",
        input.out,
        "--timeout",
        String(CHECK_SECONDS),
        "--json",
        "--offline",
      ],
      // The checker also prints the run on stdout. An unread pipe fills and stalls the 30 second limit.
      { stdout: "ignore", stderr: "pipe", stdin: "ignore" },
    );
    const killer = setTimeout(() => proc.kill(), (CHECK_SECONDS + 15) * 1000);
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    clearTimeout(killer);
    return { exitCode, stderr };
  };
}

async function studioUrl(): Promise<string | undefined> {
  const fromEnv = process.env.STATELY_MCP_URL;
  if (typeof fromEnv === "string" && /^https?:\/\//.test(fromEnv)) return fromEnv;
  try {
    const parsed = JSON.parse(await readFile(join(homedir(), ".pi/agent/mcp.json"), "utf8")) as {
      mcpServers?: { stately?: { url?: string } };
    };
    const url = parsed.mcpServers?.stately?.url;
    if (typeof url === "string" && /^https?:\/\//.test(url)) return url;
  } catch {
    return undefined;
  }
  return undefined;
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  const line = raw
    .split("\n")
    .filter((item) => item.startsWith("data:"))
    .map((item) => item.slice(5).trim())
    .find((item) => item.startsWith("{"));
  try {
    return JSON.parse(line ?? raw);
  } catch {
    throw agentError("state_unavailable");
  }
}

export function defaultStudio(): StudioClient {
  return {
    call: async (name, args) => {
      const url = await studioUrl();
      if (!url) throw agentError("state_unavailable");
      try {
        await postJson(url, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "agent", version: "1.0.0" },
          },
        });
        const payload = (await postJson(url, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        })) as {
          result?: { isError?: boolean; content?: { text?: string }[] };
          error?: unknown;
        };
        if (payload.error || payload.result?.isError) throw agentError("state_unavailable");
        const text = payload.result?.content?.find((item) => item.text)?.text ?? "";
        if (/capability_disabled/.test(text)) throw agentError("state_unavailable");
        try {
          return JSON.parse(text);
        } catch {
          return { text: scrub(text) };
        }
      } catch (error) {
        if ((error as { code?: string }).code === "state_unavailable") throw error;
        throw agentError("state_unavailable");
      }
    },
  };
}

export function serverStateDeps(root: string): StateDeps {
  return {
    root,
    fetch,
    runner: defaultRunner(fetch),
    studio: defaultStudio(),
    git: repoGit(root),
  };
}
