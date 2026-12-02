import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveInside, isSecretName } from "./jail.js";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { createKernel, fetchDistro } from "unkernel/node";
import { listServers, serverUrl, startServer, stopServer } from "./portless.js";

const MAX_BYTES = 256 * 1024;

const server = new McpServer({ name: "agent", version: "1.0.0" });

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(content: string): ToolResult {
  return { content: [{ type: "text", text: content }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

async function readTextFile(absPath: string): Promise<string> {
  let st;
  try {
    st = await stat(absPath);
  } catch {
    throw new Error(`No such file: ${absPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Not a file: ${absPath}`);
  }
  if (st.size > MAX_BYTES) {
    throw new Error("File is larger than 256 KiB");
  }
  return await readFile(absPath, "utf8");
}

type GitResult = { stdout: string; stderr: string; code: number };

async function runGit(args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { stdout, stderr, code };
}

function checkBranchName(name: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.includes("..")) {
    throw new Error(`Invalid branch name: ${name}`);
  }
}

function checkRevision(rev: string): void {
  if (rev.length === 0 || rev.startsWith("-") || /[\0\n\r]/.test(rev)) {
    throw new Error("Invalid revision");
  }
}

server.registerTool(
  "read_skill",
  {
    description: "Read the body of a skill from .pi/skills/<name>/SKILL.md.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      const name = args.name;
      if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) {
        return fail(`Invalid skill name: ${name}`);
      }
      const abs = resolveInside(`.pi/skills/${name}/SKILL.md`);
      return ok(await readTextFile(abs));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "read_file",
  {
    description: "Read a text file inside the working directory, at most 256 KiB.",
    inputSchema: { path: z.string() },
  },
  async (args) => {
    try {
      const abs = resolveInside(args.path);
      return ok(await readTextFile(abs));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "write_file",
  {
    description: "Create or replace a file inside the working directory, at most 256 KiB.",
    inputSchema: { path: z.string(), content: z.string() },
  },
  async (args) => {
    try {
      const abs = resolveInside(args.path);
      if (Buffer.byteLength(args.content, "utf8") > MAX_BYTES) {
        return fail("Content is larger than 256 KiB");
      }
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, args.content, "utf8");
      return ok(`Wrote ${args.path}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "edit_file",
  {
    description: "Replace one exact occurrence of `old` with `new` in a file.",
    inputSchema: { path: z.string(), old: z.string(), new: z.string() },
  },
  async (args) => {
    try {
      const abs = resolveInside(args.path);
      const original = await readTextFile(abs);
      if (args.old.length === 0) {
        return fail("`old` must not be empty");
      }
      let count = 0;
      let idx = 0;
      while ((idx = original.indexOf(args.old, idx)) !== -1) {
        count += 1;
        idx += args.old.length;
      }
      if (count !== 1) {
        return fail(`Expected exactly one occurrence of \`old\`, found ${count}`);
      }
      await writeFile(abs, original.replace(args.old, args.new), "utf8");
      return ok(`Edited ${args.path}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_status",
  {
    description: "Show the current branch and `git status --short`.",
  },
  async () => {
    try {
      const [status, branch] = await Promise.all([
        runGit(["status", "--short"]),
        runGit(["branch", "--show-current"]),
      ]);
      const branchName = branch.stdout.trim() || "(detached)";
      return ok(`branch: ${branchName}\n${status.stdout}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_log",
  {
    description: "Show recent commits with `git log --oneline --decorate`.",
    inputSchema: { max: z.number().int().min(1).max(50).optional() },
  },
  async (args) => {
    try {
      const max = args.max ?? 20;
      const result = await runGit(["log", "--oneline", "--decorate", "-n", String(max)]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_show",
  {
    description: "Show a commit with `git show --stat --format=fuller <rev>`.",
    inputSchema: { rev: z.string() },
  },
  async (args) => {
    try {
      checkRevision(args.rev);
      const result = await runGit(["show", "--stat", "--format=fuller", args.rev, "--"]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_diff",
  {
    description: "Show `git diff`, or `git diff <rev>` when a revision is given.",
    inputSchema: { rev: z.string().optional() },
  },
  async (args) => {
    try {
      if (args.rev !== undefined) checkRevision(args.rev);
      const result = await runGit(args.rev ? ["diff", args.rev, "--"] : ["diff"]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_branch",
  {
    description: "Create and check out a new local branch.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      checkBranchName(args.name);
      const result = await runGit(["checkout", "-b", args.name]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout || `Checked out new branch ${args.name}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_checkout",
  {
    description: "Check out an existing local branch.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      checkBranchName(args.name);
      const result = await runGit(["checkout", args.name]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout || `Checked out ${args.name}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_add",
  {
    description: "Stage paths with `git add --` after the path jail and secret-name refusal.",
    inputSchema: { paths: z.array(z.string()) },
  },
  async (args) => {
    try {
      const paths = args.paths;
      if (!Array.isArray(paths) || paths.length === 0) {
        return fail("paths must be a non-empty array");
      }
      for (const p of paths) {
        resolveInside(p);
        if (isSecretName(p)) {
          return fail(`Refusing to stage secret file: ${p}`);
        }
      }
      const result = await runGit(["add", "--", ...paths]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout || `Staged ${paths.join(", ")}`);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "git_commit",
  {
    description: "Commit staged changes with `git commit -m <message>`.",
    inputSchema: { message: z.string() },
  },
  async (args) => {
    try {
      const result = await runGit(["commit", "-m", args.message]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout || "Committed");
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "guest_exec",
  {
    description: "Run an argv inside a fresh Alpine unkernel guest and return its exit code, stdout, and stderr.",
    inputSchema: { argv: z.array(z.string()) },
  },
  async (args) => {
    const argv = args.argv;
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 8) {
      return fail("argv must have between 1 and 8 strings");
    }
    for (const a of argv) {
      if (typeof a !== "string" || a.length > 200) {
        return fail("each argv entry must be a string of at most 200 characters");
      }
    }
    let vm;
    try {
      const distro = await fetchDistro("alpine");
      vm = await createKernel({ memoryMiB: 256, distro });
      const result = await vm.exec(argv[0], argv.slice(1));
      await vm.stop();
      return ok(
        JSON.stringify({
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        }),
      );
    } catch (e) {
      if (vm) {
        try {
          await vm.stop();
        } catch {
          // ignore
        }
      }
      const msg = e instanceof Error ? e.message : String(e);
      return fail(`guest_exec failed: ${msg}`);
    }
  },
);

server.registerTool(
  "servers_list",
  {
    description: "List running local servers as names and https URLs. No ports.",
  },
  async () => {
    try {
      return ok(JSON.stringify(await listServers()));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "server_url",
  {
    description: "Return the https URL for a running server name.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      return ok(JSON.stringify(await serverUrl(args.name)));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "server_start",
  {
    description:
      "Start a package.json script through Portless. The script name is not a command. Portless assigns the port.",
    inputSchema: { name: z.string(), script: z.string() },
  },
  async (args) => {
    try {
      return ok(JSON.stringify(await startServer(args.name, args.script)));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "server_stop",
  {
    description: "Stop a server this agent started.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      return ok(await stopServer(args.name));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
