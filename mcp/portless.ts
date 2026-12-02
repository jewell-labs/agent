import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { resolveInside } from "./jail.js";

const RESERVED = new Set(["mlx", "llama", "flagseeker", "portless", "localhost"]);

export type PublicRoute = { name: string; url: string };

type ListedRoute = PublicRoute & { pid: number };

type OwnedServer = { name: string; pid: number; parentPid: number };

/**
 * A server name is one to four DNS labels. Reserved names stay with their owners.
 */
export function checkServerName(name: string): void {
  const labels = name.split(".");
  if (labels.length < 1 || labels.length > 4) {
    throw new Error("Invalid server name");
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || RESERVED.has(label)) {
      throw new Error(RESERVED.has(label) ? "That name is already owned" : "Invalid server name");
    }
  }
}

/** A package.json script name. Not a command and not a path. */
export function checkScriptName(script: string): void {
  if (!/^[A-Za-z][A-Za-z0-9:_-]{0,40}$/.test(script)) {
    throw new Error("Invalid script");
  }
}

/** True when a package script chooses a port or a public tunnel. */
export function scriptBindsPort(command: string): boolean {
  return /localhost:\d+|127\.0\.0\.1:\d+|0\.0\.0\.0:\d+|--port(?:\s|=|$)|--app-port\b|--lan\b|--tailscale\b|--funnel\b|--ngrok\b|--cloudflare\b/.test(
    command,
  );
}

/** The only argv the start tool may spawn. Portless assigns the port. */
export function startArgs(name: string, script: string): string[] {
  checkServerName(name);
  checkScriptName(script);
  return ["portless", "run", "--name", name, "--script", script];
}

export function toPublicRoutes(raw: string): PublicRoute[] {
  const parsed = JSON.parse(raw) as { routes?: { hostname?: string; url?: string }[] };
  const routes: PublicRoute[] = [];
  for (const route of parsed.routes ?? []) {
    const hostname = route.hostname ?? "";
    const url = route.url ?? "";
    if (!hostname.endsWith(".localhost")) continue;
    const name = hostname.slice(0, -".localhost".length);
    if (!/^[a-z0-9.-]+$/.test(name)) continue;
    if (!/^https:\/\/[a-z0-9.-]+$/.test(url)) continue;
    routes.push({ name, url });
  }
  return routes;
}

function redact(text: string): string {
  return text
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?/gi, "[local]")
    .replace(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+\b/gi, "[local]")
    .replace(/\bport\s+\d+\b/gi, "port [assigned]");
}

async function runCaptured(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout, stderr };
}

async function listRoutes(): Promise<ListedRoute[]> {
  const result = await runCaptured(["portless", "list", "--json"]);
  if (result.code !== 0) {
    throw new Error(redact(result.stderr || result.stdout || "portless list failed"));
  }
  const parsed = JSON.parse(result.stdout) as {
    routes?: { hostname?: string; url?: string; pid?: number }[];
  };
  const routes: ListedRoute[] = [];
  for (const route of toPublicRoutes(JSON.stringify({ routes: parsed.routes ?? [] }))) {
    const raw = (parsed.routes ?? []).find((item) => item.url === route.url);
    routes.push({ ...route, pid: raw?.pid ?? 0 });
  }
  return routes;
}

function matches(routeName: string, requested: string): boolean {
  return routeName === requested || routeName.endsWith(`.${requested}`);
}

export async function listServers(): Promise<PublicRoute[]> {
  const routes = await listRoutes();
  return routes.map(({ name, url }) => ({ name, url }));
}

export async function serverUrl(name: string): Promise<PublicRoute[]> {
  checkServerName(name);
  const found = (await listRoutes()).filter((route) => matches(route.name, name));
  if (found.length === 0) {
    throw new Error("That server is not running");
  }
  return found.map(({ name: routeName, url }) => ({ name: routeName, url }));
}

async function readScripts(): Promise<Record<string, string>> {
  const raw = await readFile(resolveInside("package.json"), "utf8");
  const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
  return pkg.scripts ?? {};
}

async function urlAnswers(url: string): Promise<boolean> {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(url)) return false;
  const proc = Bun.spawn(["curl", "-fsS", "-o", "/dev/null", "--max-time", "2", url], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await proc.exited) === 0;
}

function statePath(name: string): string {
  return resolveInside(`var/servers/${name}.json`);
}

export async function startServer(name: string, script: string): Promise<PublicRoute> {
  const args = startArgs(name, script);
  const scripts = await readScripts();
  const command = scripts[script];
  if (typeof command !== "string") {
    throw new Error("That script is not in package.json");
  }
  if (scriptBindsPort(command)) {
    throw new Error("That script binds a port");
  }
  const existing = (await listRoutes()).filter((route) => matches(route.name, name));
  if (existing.length > 0) {
    return { name: existing[0].name, url: existing[0].url };
  }

  const proc = Bun.spawn(args, {
    cwd: process.cwd(),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  proc.unref();
  const parentPid = proc.pid;

  const deadline = Date.now() + 30_000;
  try {
    while (Date.now() < deadline) {
      const found = (await listRoutes()).find((route) => matches(route.name, name));
      if (found && (await urlAnswers(found.url))) {
        const owned: OwnedServer = { name: found.name, pid: found.pid, parentPid };
        await mkdir(resolveInside("var/servers"), { recursive: true });
        await writeFile(statePath(name), JSON.stringify(owned), { mode: 0o600 });
        return { name: found.name, url: found.url };
      }
      await Bun.sleep(300);
    }
  } catch (error) {
    if (parentPid > 100) {
      try {
        process.kill(parentPid, "SIGTERM");
      } catch {
        // The child has already exited.
      }
    }
    throw error;
  }
  if (parentPid > 100) {
    try {
      process.kill(parentPid, "SIGTERM");
    } catch {
      // The child has already exited.
    }
  }
  throw new Error("server did not become ready");
}

export async function stopServer(name: string): Promise<string> {
  checkServerName(name);
  let owned: OwnedServer;
  try {
    owned = JSON.parse(await readFile(statePath(name), "utf8")) as OwnedServer;
  } catch {
    throw new Error("This agent did not start that server");
  }
  const route = (await listRoutes()).find((item) => item.name === owned.name && item.pid === owned.pid);
  if (!route || owned.pid < 100) {
    throw new Error("That server is not the one this agent started");
  }
  if (owned.parentPid > 100) {
    try {
      process.kill(owned.parentPid, "SIGTERM");
    } catch {
      // The parent has already exited.
    }
  }
  try {
    process.kill(owned.pid, "SIGTERM");
  } catch {
    // The route process has already exited.
  }
  await unlink(statePath(name)).catch(() => undefined);
  return `Stopped ${owned.name}`;
}
