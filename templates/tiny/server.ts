import { createMcpHandler } from "mcp-handler";
import { button } from "@ui-sdk/core/button";
import { renderPage, spec } from "./catalog.js";

const port = Number(process.env.PORT);
const hostname = process.env.HOST || "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT is required");
  process.exit(1);
}

if (typeof button !== "function") {
  throw new Error("button behavior missing");
}

const buttonType = "button" as const;
const page = renderPage(spec, buttonType);
const status = spec.elements.status.props.text;

const mcp = createMcpHandler(
  (mcpServer) => {
    mcpServer.registerTool(
      "app_status",
      { description: "Report the tiny page status line." },
      async () => ({ content: [{ type: "text", text: status }] }),
    );
  },
  { serverInfo: { name: "tiny", version: "1.0.0" } },
  { streamableHttpEndpoint: "/mcp", disableSse: true, verboseLogs: false },
);

Bun.serve({
  hostname,
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") {
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/mcp") {
      return mcp(req);
    }
    return new Response("not found", { status: 404 });
  },
});

console.log("tiny listening");
