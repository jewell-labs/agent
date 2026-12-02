import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hasCode } from "@vercel/error";
import { actualFlow, traceHolds } from "../evals/flow.js";
import { chatSpawnArgs } from "../gui/spawn.js";
import { publicText } from "./errors.js";
import { resolveInside, isSecretName } from "./jail.js";
import { checkServerName, refuseBoundScript, scriptBindsPort, startArgs, toPublicRoutes } from "./portless.js";

const ALL_TOOLS = [
  "list_skills",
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
  "state_check",
  "state_save",
  "state_read",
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
    expect(textOf(readResult)).toContain("path_escapes");
    expect(textOf(readResult)).not.toContain("127.0.0.1");

    const state = (await client.callTool({
      name: "state_check",
      arguments: { spec: "../Door.tla" },
    })) as CallResult;
    expect(state.isError).toBe(true);
    expect(textOf(state)).toContain("path_escapes");
    expect(textOf(state)).not.toContain("127.0.0.1");

    const named = (await client.callTool({
      name: "state_save",
      arguments: { name: "player", graph: "var/nope.json" },
    })) as CallResult;
    expect(named.isError).toBe(true);
    expect(textOf(named)).toContain("state_name");
    expect(textOf(named)).not.toMatch(/localhost:\d/);

    const writeResult = (await client.callTool({
      name: "write_file",
      arguments: { path: "../secret", content: "x" },
    })) as CallResult;
    expect(writeResult.isError).toBe(true);
  });

  test("read_skill returns the light form, then one section", async () => {
    const light = (await client.callTool({
      name: "read_skill",
      arguments: { name: "handoff" },
    })) as CallResult;
    expect(light.isError).toBeFalsy();
    const lightText = textOf(light);
    expect(lightText).toContain("handoff");
    expect(lightText).toContain("## Commit the red test");
    expect(lightText).not.toContain("Leave the implementation for that agent.");

    const section = (await client.callTool({
      name: "read_skill",
      arguments: { name: "handoff", section: "Commit the red test" },
    })) as CallResult;
    expect(section.isError).toBeFalsy();
    expect(textOf(section)).toContain("Leave the implementation for that agent.");
    expect(textOf(section)).not.toContain("## Read the branch");

    const missing = (await client.callTool({
      name: "read_skill",
      arguments: { name: "missing-skill" },
    })) as CallResult;
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("skill_unknown");

    const state = (await client.callTool({
      name: "read_skill",
      arguments: { name: "state" },
    })) as CallResult;
    expect(state.isError).toBeFalsy();
    expect(textOf(state)).toContain("## Check");
    expect(textOf(state)).not.toContain("Replay a broken trace");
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
    expect(textOf(show)).toContain("revision_invalid");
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
    let bound: unknown;
    try {
      refuseBoundScript("bun --port 3000");
    } catch (error) {
      bound = error;
    }
    expect(hasCode(bound, "script_binds_port")).toBe(true);
    expect(publicText(bound)).not.toContain("3000");
    expect(publicText(bound)).not.toMatch(/localhost:\d/);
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
    expect(textOf(start)).toContain("server_name_reserved");
    expect(textOf(start)).not.toMatch(/localhost:\d/);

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

  test("the tiny script does not bind a port", async () => {
    const tiny = JSON.parse(await Bun.file("templates/tiny/package.json").text()) as {
      scripts: { dev: string };
    };
    const root = JSON.parse(await Bun.file("package.json").text()) as {
      scripts: { tiny: string; check: string };
    };
    expect(tiny.scripts.dev).toBe("bun server.ts");
    expect(root.scripts.tiny).toBe("bun templates/tiny/server.ts");
    expect(root.scripts.check).toBe("bun test && konsistent");
    expect(`${tiny.scripts.dev}\n${root.scripts.tiny}`).not.toMatch(/localhost:\d|--port/);
  });

  test("browser MCP and the chat spawn stay off Pi skill directories", async () => {
    const args = chatSpawnArgs("hello", false);
    expect(args).toContain("--no-skills");
    expect(args).toContain("--no-context-files");
    expect(args).not.toContain("--skill");
    expect(args).not.toContain("--append-system-prompt");
    expect(args).toContain("mcp__agent__*,mcp__browser__*");
    expect(args.join(" ")).not.toContain("mcp__stately__");
    const note = "portless is 0.1.0. Latest stable is 0.2.0. The update is manual.";
    const warned = chatSpawnArgs("hello", true, note);
    const first = warned.indexOf("--append-system-prompt");
    expect(warned[first + 1]).toBe(".pi/APPEND_SYSTEM.md");
    expect(warned[first + 2]).toBe("--append-system-prompt");
    expect(warned[first + 3]).toBe(note);
    expect(warned.indexOf("--")).toBeGreaterThan(first);
    expect(chatSpawnArgs("hello", false, ".pi/APPEND_SYSTEM.md")).not.toContain("--append-system-prompt");
    const mcp = JSON.parse(await Bun.file(".pi/mcp.json").text()) as {
      mcpServers: { browser: { args: string[] } };
    };
    expect(mcp.mcpServers.browser.args).toEqual(["mcp", "--tools", "core,react"]);
    expect(mcp.mcpServers.browser.args.join(",")).not.toContain("all");
  });

  test("the tiny catalog is read with the same tools", async () => {
    const skill = (await client.callTool({
      name: "read_skill",
      arguments: { name: "tiny", section: "Catalog" },
    })) as CallResult;
    const spec = (await client.callTool({
      name: "read_file",
      arguments: { path: "templates/tiny/spec.json" },
    })) as CallResult;
    expect(skill.isError).toBeFalsy();
    expect(spec.isError).toBeFalsy();
    const flow = actualFlow({ skill: textOf(skill), specText: textOf(spec) });
    expect(traceHolds(flow)).toBe(true);
    expect(flow).not.toMatch(/127\.0\.0\.1|localhost:\d/);
  });

  test("konsistent passes, and fails when .pi/skills is present", async () => {
    const bin = `${process.cwd()}/node_modules/.bin/konsistent`;
    const run = () =>
      Bun.spawn([bin], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" }).exited;
    expect(await run()).toBe(0);
    await mkdir(".pi/skills", { recursive: true });
    try {
      expect(await run()).not.toBe(0);
    } finally {
      await rm(".pi/skills", { recursive: true, force: true });
    }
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
