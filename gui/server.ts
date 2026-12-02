import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";

const SESSION_DIR = "var/sessions";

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

function chatResponse(message: string): Response {
  const args = [
    "--mode",
    "json",
    "-p",
    "--approve",
    "--no-builtin-tools",
    "--tools",
    "mcp__agent__*",
    "--model",
    "deepseek/deepseek-flash",
    "--thinking",
    "low",
    "--session-dir",
    SESSION_DIR,
  ];
  if (hasSessions()) {
    args.push("--continue");
  }
  args.push("--", message);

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
              if (
                record.type === "message_update" &&
                record.assistantMessageEvent?.type === "text_delta"
              ) {
                controller.enqueue(
                  encoder.encode(`data: ${record.assistantMessageEvent.delta}\n\n`),
                );
              } else if (record.type === "agent_settled") {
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

const server = Bun.serve({
  hostname,
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") {
      const html = await readFile(join(process.cwd(), "gui", "index.html"), "utf8");
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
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
      return chatResponse(message);
    }
    return new Response("not found", { status: 404 });
  },
});

console.log("gui listening");
