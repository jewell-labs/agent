import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveInside, isSecretName } from "./jail.js";
import { checkServerName, scriptBindsPort, startArgs, toPublicRoutes } from "./portless.js";

const ALL_TOOLS = [
  "read_skill",
  "read_file",
  "write_file",
  "edit_file",
  "git_status",
  "git_log",
  "git_show",
  "git_diff",
  "git_branch",
  "git_checkout",
  "git_add",
  "git_commit",
  "guest_exec",
  "servers_list",
  "server_url",
  "server_start",
  "server_stop",
];

type CallResult = {
  content: { type: string; text?: string }[];
  isError?: boolean;
};

function textOf(result: CallResult): string {
  return result.content[0]?.text ?? "";
}

describe("agent MCP server", () => {
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    transport = new StdioClientTransport({
      command: "bun",
      args: ["mcp/server.ts"],
      cwd: process.cwd(),
      stderr: "pipe",
    });
    client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client.close();
  });

  test("jail rejects ../ and absolute paths outside the working directory", () => {
    expect(() => resolveInside("../secret")).toThrow();
    expect(() => resolveInside("/etc/passwd")).toThrow();
    expect(resolveInside("mcp/server.ts")).toBe(`${process.cwd()}/mcp/server.ts`);
  });

  test("isSecretName flags secrets", () => {
    expect(isSecretName(".env")).toBe(true);
    expect(isSecretName("auth.json")).toBe(true);
    expect(isSecretName("key.pem")).toBe(true);
    expect(isSecretName("id_rsa")).toBe(true);
    expect(isSecretName("README.md")).toBe(false);
  });

  test("read_file and write_file reject paths that escape the working directory", async () => {
    const readResult = (await client.callTool({
      name: "read_file",
      arguments: { path: "../secret" },
    })) as CallResult;
    expect(readResult.isError).toBe(true);

    const writeResult = (await client.callTool({
      name: "write_file",
      arguments: { path: "../secret", content: "x" },
    })) as CallResult;
    expect(writeResult.isError).toBe(true);
  });

  test("read_skill with handoff returns the skill body", async () => {
    const result = (await client.callTool({
      name: "read_skill",
      arguments: { name: "handoff" },
    })) as CallResult;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("name: handoff");
  });

  test("git_log includes a commit subject", async () => {
    const result = (await client.callTool({
      name: "git_log",
      arguments: { max: 5 },
    })) as CallResult;
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("docs: add the setup sheet");
  });

  test("tools/list names every tool above and does not name bash or read", async () => {
    const result = await client.listTools();
    const names = result.tools.map((tool) => tool.name);
    for (const expected of ALL_TOOLS) {
      expect(names).toContain(expected);
    }
    expect(names).not.toContain("bash");
    expect(names).not.toContain("read");
  });

  test("git_show and git_diff reject option-like revisions", async () => {
    const showTarget = "/tmp/agent-git-show-probe.txt";
    const diffTarget = "/tmp/agent-git-diff-probe.txt";
    const show = (await client.callTool({
      name: "git_show",
      arguments: { rev: `--output=${showTarget}` },
    })) as CallResult;
    const diff = (await client.callTool({
      name: "git_diff",
      arguments: { rev: `--output=${diffTarget}` },
    })) as CallResult;
    expect(show.isError).toBe(true);
    expect(diff.isError).toBe(true);
    expect(await Bun.file(showTarget).exists()).toBe(false);
    expect(await Bun.file(diffTarget).exists()).toBe(false);

    const head = (await client.callTool({
      name: "git_show",
      arguments: { rev: "HEAD" },
    })) as CallResult;
    expect(head.isError).toBeFalsy();
    expect(textOf(head)).toContain("commit ");
  });

  test("portless names and start argv never choose a port", () => {
    expect(startArgs("agent", "gui")).toEqual(["portless", "run", "--name", "agent", "--script", "gui"]);
    expect(() => checkServerName("mlx")).toThrow();
    expect(() => checkServerName("flagseeker")).toThrow();
    expect(() => startArgs("agent", "dev --port 3000")).toThrow();
    expect(scriptBindsPort("bun --port 3000")).toBe(true);
    expect(scriptBindsPort("http://localhost:4173")).toBe(true);
    expect(scriptBindsPort("bun gui/server.ts")).toBe(false);
    const listed = toPublicRoutes(
      JSON.stringify({
        routes: [
          { hostname: "mlx.localhost", url: "https://mlx.localhost", port: 4905, pid: 1 },
          { hostname: "bad.localhost", url: "http://127.0.0.1:9", port: 9 },
        ],
      }),
    );
    expect(listed).toEqual([{ name: "mlx", url: "https://mlx.localhost" }]);
    expect(JSON.stringify(listed)).not.toContain("4905");
    expect(JSON.stringify(listed)).not.toContain("127.0.0.1");
  });

  test("servers_list returns names and https URLs", async () => {
    const result = (await client.callTool({ name: "servers_list", arguments: {} })) as CallResult;
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    const routes = JSON.parse(text) as { name: string; url: string }[];
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.url).toMatch(/^https:\/\/[a-z0-9.-]+$/);
    }
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toMatch(/localhost:\d/);
  });

  test("server_start and server_stop refuse owned names and unknown servers", async () => {
    const start = (await client.callTool({
      name: "server_start",
      arguments: { name: "mlx", script: "gui" },
    })) as CallResult;
    expect(start.isError).toBe(true);

    const missing = (await client.callTool({
      name: "server_start",
      arguments: { name: "agent", script: "missing" },
    })) as CallResult;
    expect(missing.isError).toBe(true);

    const stop = (await client.callTool({
      name: "server_stop",
      arguments: { name: "mlx" },
    })) as CallResult;
    expect(stop.isError).toBe(true);
    expect(textOf(stop)).not.toMatch(/:\d{2,5}/);
  });

  test("git_add of .env is an error", async () => {
    const result = (await client.callTool({
      name: "git_add",
      arguments: { paths: [".env"] },
    })) as CallResult;
    expect(result.isError).toBe(true);
  });

  test(
    "guest_exec of uname -m returns aarch64, or an offline error mentioning Alpine or the network",
    async () => {
      const result = (await client.callTool({
        name: "guest_exec",
        arguments: { argv: ["uname", "-m"] },
      })) as CallResult;
      const text = textOf(result);
      if (result.isError) {
        expect(text.toLowerCase()).toMatch(/alpine|network/);
      } else {
        const parsed = JSON.parse(text) as { stdout: string; exitCode: number };
        expect(parsed.exitCode).toBe(0);
        expect(parsed.stdout.trim()).toBe("aarch64");
      }
    },
    180000,
  );
});
