import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { checkerStamp, commandVersion, sessionWarning } from "../mcp/drift.js";
import { readPreferences, writePreferences } from "../mcp/preferences.js";
import { normalizePreferenceText } from "./preferences.js";
import { evalResponse } from "../evals/run.js";
import { agentSettled, chatSpawnArgs, textDelta } from "./spawn.js";

const SESSION_DIR = "var/sessions";

/** Build the browser bundle once. Weights stay in the browser cache, not in this process. */
async function bundleAssets(): Promise<Map<string, Uint8Array>> {
  const result = await Bun.build({
    entrypoints: [join(process.cwd(), "gui/client.ts"), join(process.cwd(), "gui/worker.ts")],
    target: "browser",
    format: "esm",
    naming: "[name].[ext]",
  });
  if (!result.success) {
    console.error("gui bundle failed");
    process.exit(1);
  }
  const files = new Map<string, Uint8Array>();
  for (const output of result.outputs) {
    const name = output.path.split("/").pop() ?? "";
    if (name.endsWith(".js")) files.set(`/assets/${name}`, new Uint8Array(await output.arrayBuffer()));
  }
  if (!files.has("/assets/client.js") || !files.has("/assets/worker.js")) {
    console.error("gui bundle failed");
    process.exit(1);
  }
  return files;
}

const port = Number(process.env.PORT);
const hostname = process.env.HOST || "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT is required");
  process.exit(1);
}

/** True when var/sessions already holds at least one session file. */
function hasSessions(): boolean {
  if (!existsSync(SESSION_DIR)) return false;
  const stack: string[] = [SESSION_DIR];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push(join(dir, entry.name));
      } else if (entry.name.endsWith(".jsonl")) {
        return true;
      }
    }
  }
  return false;
}

async function chatResponse(message: string): Promise<Response> {
  const warning = await Promise.race([
    sessionWarning({
      root: process.cwd(),
      now: () => Date.now(),
      fetch: globalThis.fetch,
      commandVersion,
      stamp: checkerStamp,
    }).catch(() => ""),
    new Promise<string>((resolve) => {
      setTimeout(() => resolve(""), 5000);
    }),
  ]);
  const args = chatSpawnArgs(message, hasSessions(), warning);

  const proc = Bun.spawn(["pi", ...args], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "ignore",
  });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let settled = false;
      try {
        while (!settled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            if (!line.trim()) continue;
            try {
              const record = JSON.parse(line);
              const delta = textDelta(record);
              if (delta !== undefined) {
                controller.enqueue(encoder.encode(`data: ${delta}\n\n`));
              } else if (agentSettled(record)) {
                controller.enqueue(encoder.encode("data: [done]\n\n"));
                settled = true;
                break;
              }
            } catch {
              // Skip a line that is not JSON.
            }
          }
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      proc.kill();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

const assets = await bundleAssets();

const server = Bun.serve({
  hostname,
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && assets.has(url.pathname)) {
      const body = assets.get(url.pathname);
      return new Response(body, {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/") {
      const html = await readFile(join(process.cwd(), "gui", "index.html"), "utf8");
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/api/preferences") {
      if (req.method === "GET") {
        try {
          return Response.json(await readPreferences(process.cwd()));
        } catch {
          return new Response("Those preferences must be text, at most 8 KiB.", { status: 400 });
        }
      }
      if (req.method === "PUT") {
        const raw = await req.text();
        if (raw.length > 12000) return new Response("Preferences are too long.", { status: 400 });
        let body: { revision?: unknown; text?: unknown };
        try {
          body = JSON.parse(raw);
        } catch {
          return new Response("Preferences must be text.", { status: 400 });
        }
        let text: string;
        try {
          text = normalizePreferenceText(body.text);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Preferences must be text.";
          return new Response(message, { status: 400 });
        }
        const revision = body.revision;
        if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1 || revision > 1_000_000) {
          return new Response("That revision is not allowed.", { status: 400 });
        }
        const current = await readPreferences(process.cwd());
        if (revision <= current.revision) return Response.json(current);
        await writePreferences(process.cwd(), revision, text);
        return Response.json({ revision, text });
      }
    }
    const evalPage = await evalResponse(req, url);
    if (evalPage) return evalPage;
    if (req.method === "POST" && url.pathname === "/api/chat") {
      let body: { message?: unknown };
      try {
        body = await req.json();
      } catch {
        return new Response("invalid json", { status: 400 });
      }
      const message = typeof body.message === "string" ? body.message : "";
      if (message.trim() === "") {
        return new Response("message is required", { status: 400 });
      }
      return await chatResponse(message);
    }
    return new Response("not found", { status: 404 });
  },
});

console.log("gui listening");
