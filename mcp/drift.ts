import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const VERSION = /^[0-9A-Za-z.+-]+$/;
const SHA = /^[a-f0-9]{40}$/;
const SAFE_NAME = /^(?:tiny\/)?(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const CACHE_MS = 6 * 60 * 60 * 1000;
const COMMANDS = ["portless", "agent-browser", "pi"] as const;

const PACKAGES: Record<(typeof COMMANDS)[number], string> = {
  portless: "portless",
  "agent-browser": "agent-browser",
  pi: "@earendil-works/pi-coding-agent",
};

export type DriftItem = {
  name: string;
  installed: string;
  latest: string;
  update: "manual" | "check";
};

export type DriftDeps = {
  root: string;
  now: () => number;
  fetch: typeof fetch;
  commandVersion: (command: string) => Promise<string | undefined>;
  stamp: () => Promise<string | undefined>;
};

type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type JobResult = { item?: DriftItem; failed?: boolean };

function registryLatest(name: string): string {
  const encoded = name.startsWith("@") ? name.replace("/", "%2f") : name;
  return `https://registry.npmjs.org/${encoded}/latest`;
}

function acceptVersion(value: unknown): string | undefined {
  return typeof value === "string" && VERSION.test(value) ? value : undefined;
}

function noteFor(item: DriftItem): string | undefined {
  if (!SAFE_NAME.test(item.name)) return undefined;
  if (!VERSION.test(item.installed) || !VERSION.test(item.latest)) return undefined;
  if (item.installed === item.latest) return undefined;
  if (item.update !== "manual" && item.update !== "check") return undefined;
  const how =
    item.update === "manual"
      ? "The update is manual."
      : "The update is automatic on the next state_check.";
  return `${item.name} is ${item.installed}. Latest stable is ${item.latest}. ${how}`;
}

function warningText(items: DriftItem[]): string {
  return items
    .map(noteFor)
    .filter((line): line is string => Boolean(line))
    .join(" ");
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

function packagePins(manifest: Manifest): { name: string; range: string }[] {
  const pins: { name: string; range: string }[] = [];
  for (const group of [manifest.dependencies, manifest.devDependencies]) {
    if (!group) continue;
    for (const [name, range] of Object.entries(group)) {
      if (name.startsWith("@types/") || typeof range !== "string") continue;
      if (!SAFE_NAME.test(name)) continue;
      pins.push({ name, range });
    }
  }
  return pins;
}

async function installedOf(root: string, name: string, range: string): Promise<string | undefined> {
  const parsed = (await readJson(join(root, "node_modules", name, "package.json"))) as
    | { version?: unknown }
    | undefined;
  return acceptVersion(parsed?.version) ?? (VERSION.test(range) ? range : undefined);
}

async function latestVersion(fetchImpl: typeof fetch, url: string): Promise<string | undefined> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": "agent" },
    redirect: "follow",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error("registry");
  const body = (await response.json()) as { version?: unknown };
  return acceptVersion(body.version);
}

async function githubSha(fetchImpl: typeof fetch, repo: string): Promise<string | undefined> {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/commits/main`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "agent" },
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) return undefined;
  const body = (await response.json()) as { sha?: unknown };
  return typeof body.sha === "string" && SHA.test(body.sha) ? body.sha : undefined;
}

function cachedItems(value: unknown, now: number): DriftItem[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as { at?: unknown; items?: unknown };
  if (typeof row.at !== "number" || row.at > now || now - row.at >= CACHE_MS) return undefined;
  if (!Array.isArray(row.items)) return undefined;
  const items: DriftItem[] = [];
  for (const item of row.items) {
    if (!item || typeof item !== "object") return undefined;
    const candidate = item as DriftItem;
    if (!noteFor(candidate)) return undefined;
    items.push({
      name: candidate.name,
      installed: candidate.installed,
      latest: candidate.latest,
      update: candidate.update,
    });
  }
  return items;
}

/** Compare installed packages with latest stable. A network failure skips that pin. */
export async function sessionWarning(deps: DriftDeps): Promise<string> {
  const cachePath = join(deps.root, "var/drift.json");
  const cached = cachedItems(await readJson(cachePath), deps.now());
  if (cached) return warningText(cached);

  const jobs: Promise<JobResult>[] = [];
  const manifests = [
    { root: deps.root, label: (name: string) => name },
    { root: join(deps.root, "templates/tiny"), label: (name: string) => `tiny/${name}` },
  ];
  for (const manifest of manifests) {
    const parsed = (await readJson(join(manifest.root, "package.json"))) as Manifest | undefined;
    if (!parsed) continue;
    for (const pin of packagePins(parsed)) {
      const installed = await installedOf(manifest.root, pin.name, pin.range);
      const name = manifest.label(pin.name);
      if (!installed || !SAFE_NAME.test(name)) continue;
      jobs.push(
        (async (): Promise<JobResult> => {
          try {
            const latest = await latestVersion(deps.fetch, registryLatest(pin.name));
            if (!latest || latest === installed) return {};
            return { item: { name, installed, latest, update: "manual" } };
          } catch {
            return { failed: true };
          }
        })(),
      );
    }
  }

  for (const command of COMMANDS) {
    jobs.push(
      (async (): Promise<JobResult> => {
        try {
          const installed = await deps.commandVersion(command);
          if (!installed) return {};
          const latest = await latestVersion(deps.fetch, registryLatest(PACKAGES[command]));
          if (!latest || latest === installed) return {};
          return { item: { name: command, installed, latest, update: "manual" } };
        } catch {
          return { failed: true };
        }
      })(),
    );
  }

  const remote = (await readJson(join(deps.root, "skills/remote.json"))) as
    | Record<string, { repo?: unknown; ref?: unknown }>
    | undefined;
  if (remote && typeof remote === "object") {
    for (const [name, entry] of Object.entries(remote)) {
      if (!entry || typeof entry.repo !== "string" || typeof entry.ref !== "string") continue;
      if (entry.ref === "main" || !SAFE_NAME.test(name)) continue;
      if (!/^(?:vercel-labs\/[A-Za-z0-9._-]+|statelyai\/skills)$/.test(entry.repo)) continue;
      if (!VERSION.test(entry.ref)) continue;
      const repo = entry.repo;
      const installed = entry.ref;
      jobs.push(
        (async (): Promise<JobResult> => {
          try {
            const sha = await githubSha(deps.fetch, repo);
            if (!sha) return { failed: true };
            if (sha === installed) return {};
            return { item: { name, installed, latest: sha, update: "manual" } };
          } catch {
            return { failed: true };
          }
        })(),
      );
    }
  }

  const stamped = await deps.stamp().catch(() => undefined);
  if (stamped && SHA.test(stamped)) {
    jobs.push(
      (async (): Promise<JobResult> => {
        try {
          const sha = await githubSha(deps.fetch, "statelyai/skills");
          if (!sha) return { failed: true };
          if (sha === stamped) return {};
          return {
            item: {
              name: "stately-checker",
              installed: stamped.slice(0, 12),
              latest: sha.slice(0, 12),
              update: "check",
            },
          };
        } catch {
          return { failed: true };
        }
      })(),
    );
  }

  const results = await Promise.all(jobs);
  const items = results.flatMap((result) => (result.item && noteFor(result.item) ? [result.item] : []));
  items.sort((a, b) => a.name.localeCompare(b.name));
  if (!results.some((result) => result.failed)) {
    await mkdir(join(deps.root, "var"), { recursive: true });
    await writeFile(cachePath, `${JSON.stringify({ at: deps.now(), items })}\n`);
  }
  return warningText(items);
}

/** Installed CLI version. Unknown commands are not run. */
export async function commandVersion(command: string): Promise<string | undefined> {
  if (command !== "portless" && command !== "agent-browser" && command !== "pi") return undefined;
  const proc = Bun.spawn([command, "--version"], { stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), 2000);
  try {
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    return text.match(/\d+\.\d+[0-9A-Za-z.+-]*/)?.[0];
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Commit recorded by the Stately checker download. Absent until the first check. */
export async function checkerStamp(): Promise<string | undefined> {
  try {
    const text = (await readFile(join(homedir(), ".cache/stately/agent-scripts/sha"), "utf8")).trim();
    return SHA.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}
