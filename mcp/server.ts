import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveInside, isSecretName } from "./jail.js";
import { agentError, publicText, redact } from "./errors.js";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { createKernel, fetchDistro } from "unkernel/node";
import { listServers, serverUrl, startServer, stopServer } from "./portless.js";
import { listSkills, readSkill } from "./skills.js";
import { readPreferences, updatePreferences } from "./preferences.js";
import { assertStateCommit, serverStateDeps, stateCheck, stateRead, stateSave } from "./state.js";

const MAX_BYTES = 256 * 1024;

const server = new McpServer({ name: "agent", version: "1.0.0" });

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(content: string): ToolResult {
  return { content: [{ type: "text", text: content }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function failCaught(error: unknown): ToolResult {
  const published = publicText(error);
  if (published) return fail(published);
  const message = error instanceof Error ? error.message : String(error);
  return fail(redact(message));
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
    throw agentError("revision_invalid");
  }
}

const skillDeps = { root: process.cwd(), fetch };
const stateDeps = serverStateDeps(process.cwd());

server.registerTool(
  "list_skills",
  {
    description:
      "List server skills and remote skill refs. Each entry is a name, a source, and a description.",
  },
  async () => {
    try {
      return ok(JSON.stringify(await listSkills(skillDeps)));
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "read_skill",
  {
    description:
      "Read a skill. Omit section and path for the description and heading outline. Pass section for one heading body, or path for one file under the skill.",
    inputSchema: {
      name: z.string(),
      section: z.string().optional(),
      path: z.string().optional(),
    },
  },
  async (args) => {
    try {
      return ok(await readSkill(skillDeps, args.name, { section: args.section, path: args.path }));
    } catch (e) {
      return failCaught(e);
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
      return failCaught(e);
    }
  },
);

server.registerTool(
  "read_preferences",
  {
    description:
      "Read USER_PREFERENCES.md. The page keeps the same document in the browser and syncs it here. It is UI preference text, not a secret store.",
  },
  async () => {
    try {
      return ok((await readPreferences(process.cwd())).text);
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "update_preferences",
  {
    description:
      "Replace USER_PREFERENCES.md. The next page load uses the new document. Content is text, at most 8 KiB. Do not put secrets in it.",
    inputSchema: { content: z.string() },
  },
  async (args) => {
    try {
      return ok(await updatePreferences(process.cwd(), args.content));
    } catch (e) {
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
    }
  },
);

server.registerTool(
  "state_check",
  {
    description:
      "Check a TLA+ specification with the Stately checker. The run stops at 30 seconds. A timeout or an undecided rule is not a pass. The config must keep every invariant and property and must not shrink an integer constant.",
    inputSchema: { spec: z.string(), config: z.string().optional() },
  },
  async (args) => {
    try {
      return ok(await stateCheck(stateDeps, args));
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "state_save",
  {
    description:
      "Save a finished check graph to the local Stately studio. name starts with agent-. Returns the name and saved true.",
    inputSchema: { name: z.string(), graph: z.string() },
  },
  async (args) => {
    try {
      return ok(await stateSave(stateDeps, args));
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "state_read",
  {
    description: "Read a model saved under that name. Links are removed.",
    inputSchema: { name: z.string() },
  },
  async (args) => {
    try {
      return ok(await stateRead(stateDeps, args));
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "git_commit",
  {
    description:
      "Commit staged changes with `git commit -m <message>`. A staged .tla or .cfg needs a finished state_check of those bytes.",
    inputSchema: { message: z.string() },
  },
  async (args) => {
    try {
      await assertStateCommit(stateDeps);
      const result = await runGit(["commit", "-m", args.message]);
      if (result.code !== 0) {
        return fail(result.stderr || result.stdout);
      }
      return ok(result.stdout || "Committed");
    } catch (e) {
      return failCaught(e);
    }
  },
);

server.registerTool(
  "guest_exec",
  {
    description:
      "Run an argv inside a fresh Alpine unkernel guest when the task names a guest. App pages use server_start. Returns the exit code, stdout, and stderr.",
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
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
      return failCaught(e);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
