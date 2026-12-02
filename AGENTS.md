# AGENTS.md

## Setup agent from scratch

This repository starts as `README.md` and this file. Build the runtime those setup commands expect. Do not add sections to this file. Do not add prose to `README.md`.

### Result

```text
package.json
bun.lock
.gitignore
.pi/mcp.json
.pi/settings.json
.pi/APPEND_SYSTEM.md
.pi/extensions/guard.ts
.pi/skills/handoff/SKILL.md
.pi/skills/servers/SKILL.md
mcp/server.ts
mcp/jail.ts
mcp/portless.ts
mcp/server.test.ts
gui/server.ts
gui/index.html
```

`package.json` is a Bun project, `"type": "module"`, with scripts `mcp` (`bun mcp/server.ts`), `gui` (`bun gui/server.ts`), and `check` (`bun test`). Dependencies are `@modelcontextprotocol/sdk` and `unkernel`. Dev dependency is `@types/bun` if the tests need it. `.gitignore` ignores `node_modules/`, `var/`, and `bun.lock` is committed.

### Rules the runtime enforces

The human has one control: a text box that streams a Pi reply. Pi is started with `--no-builtin-tools`, `--tools mcp__agent__*`, and `--approve`, model `deepseek/deepseek-flash`, thinking `low`, session directory `var/sessions`. The tool allowlist keeps only this repo's MCP server, so a user-level MCP server is not declared.

Built-in `bash`, `powershell`, `read`, `grep`, `find`, and `ls` stay unavailable. `.pi/settings.json` sets `"defaultTools": []`. `.pi/extensions/guard.ts` blocks those tool names on `tool_call` even if a later flag turns them back on. `edit` and `write` are blocked the same way. File changes go through MCP.

Every MCP path is resolved against the process working directory. A path that escapes it, or that is absolute outside it, is an error. `git_add` refuses `.env`, `auth.json`, `*.pem`, and `id_*` private-key names.

Work moves between agents as commits on one local branch. The commit message is the handoff. The next agent calls `git_log` and `git_show` before it writes.

Local apps are Portless names. An agent starts one with `server_start`, opens it with `server_url`, and sees every running service with `servers_list`. Those tools return a name and an `https` URL. They do not accept a port, a command, or a tunnel flag. `server_start` runs `portless run --name <name> --script <script>` for a `package.json` script that listens on `PORT` and `HOST`. A script that contains a port, a localhost address, or `--lan` is an error. Names `mlx`, `llama`, `flagseeker`, `portless`, and `localhost` are reserved. `server_stop` stops only a server this agent started.

### MCP

`.pi/mcp.json` registers server `agent`: command `bun`, args `["mcp/server.ts"]`, exposure `direct`, description `Git handoff, files inside this repo, and named local servers. No shell.`

`mcp/server.ts` speaks MCP over stdio with `@modelcontextprotocol/sdk` (`McpServer`, `StdioServerTransport`). It logs nothing to stdout. Tools:

| Tool | Input | Behavior |
| --- | --- | --- |
| `read_skill` | `name` | Read `.pi/skills/<name>/SKILL.md`. `name` is a single path segment. |
| `read_file` | `path` | Read a text file inside the working directory, at most 256 KiB. |
| `write_file` | `path`, `content` | Create or replace a file inside the working directory, at most 256 KiB. Parent directories may be created inside the working directory. |
| `edit_file` | `path`, `old`, `new` | Replace one exact occurrence of `old` with `new`. Error if the count is not 1. |
| `git_status` | none | `git status --short` and the current branch. |
| `git_log` | `max` optional, default 20, cap 50 | `git log --oneline --decorate -n <max>`. |
| `git_show` | `rev` | `git show --stat --format=fuller <rev> --`. `rev` is one revision argument. A value that is empty or starts with `-` is an error. |
| `git_diff` | `rev` optional | `git diff`, or `git diff <rev> --`. The same revision rule applies when `rev` is set. |
| `git_branch` | `name` | Create and check out a new local branch. `name` matches `^[A-Za-z0-9._/-]+$` and has no `..`. |
| `git_checkout` | `name` | Check out an existing local branch. Same name rule. |
| `git_add` | `paths` | `git add --` those paths, after the jail and the secret-name refusal. |
| `git_commit` | `message` | `git commit -m <message>` with `message` as one argument. Error when there is nothing to commit. |
| `guest_exec` | `argv` | Boot a fresh unkernel Alpine guest with `createKernel` from `unkernel/node`: `memoryMiB` 256, `fetchDistro("alpine")`, no `net`, no mounts. `vm.exec(argv[0], argv.slice(1))`, then `vm.stop()`. `argv` has 1 to 8 strings, no spaces required, each at most 200 characters. Return exit code, stdout, and stderr. On failure, return the error text. |
| `servers_list` | none | Running Portless routes as `{ name, url }`. `url` is `https://<name>.localhost` with no port. |
| `server_url` | `name` | The https URL of a running server. Error when it is not running. |
| `server_start` | `name`, `script` | `portless run --name <name> --script <script>`. `script` is a `package.json` script name. Error for a reserved name, a missing script, or a script that binds a port. If that name is already running, return its URL and do not start a second process. |
| `server_stop` | `name` | Stop a server recorded by `server_start`. Error for any other process. |

Git and the guest are started with `Bun.spawn` of a fixed argv, or the unkernel API. There is no shell string.

`.pi/APPEND_SYSTEM.md` states the rules in a few sentences: use only the `agent` MCP tools, keep paths inside the working directory, start and open local servers only with the server tools, never bind a port or return a localhost address, and hand off with `git_commit` after `git_log` and `git_show` of the branch.

`.pi/skills/servers/SKILL.md` frontmatter `name: servers` and a description that says to use it when starting, opening, or listing local apps. The body says to read it with `read_skill`, use `servers_list`, `server_url`, and `server_start`, listen on `PORT` and `HOST`, and not write a port or a localhost address.

`.pi/skills/handoff/SKILL.md` frontmatter `name: handoff` and a description that says to use it when continuing work on a branch. The body says: read this skill with `read_skill`, read the branch with `git_log` and `git_show`, add a failing test first, commit that red test with a message that names the next agent, and leave the implementation for that agent.

### GUI

`gui/index.html` is one page: a transcript, one text field, one send button. No other controls.

`gui/server.ts` listens on `HOST` and `PORT` from the environment and exits when `PORT` is missing. It does not choose a port and it does not print a loopback address. The human starts it with `portless run --name agent -- bun run gui` and opens the URL from `portless get agent`. `GET /` serves the page. `POST /api/chat` accepts `{ "message": string }` and responds with `text/event-stream`. It spawns Pi from the repository root:

```text
pi --mode json -p --approve --no-builtin-tools --tools mcp__agent__* --model deepseek/deepseek-flash --thinking low --session-dir var/sessions --continue -- <message>
```

The first request of a process omits `--continue` when `var/sessions` has no session yet. Stdout is JSONL. Forward `assistantMessageEvent` records whose type is `text_delta` as SSE `data:` lines of the delta. On `agent_settled`, send `data: [done]` and end. Pi stderr is not shown in the page.

### Checks

`mcp/server.test.ts` imports the jail from `mcp/jail.ts` and also speaks to the server over stdio.

- A path of `../` or an absolute path outside the working directory is rejected by `read_file` and `write_file`.
- `read_skill` with `handoff` returns the skill body.
- `git_log` includes a commit subject.
- `tools/list` names every tool above and does not name `bash` or `read`.
- `git_add` of `.env` is an error.
- `guest_exec` of `["uname", "-m"]` returns `aarch64` when the unkernel package can fetch Alpine. If the fetch fails offline, the test asserts the error text mentions Alpine or the network, and does not fail the suite for that reason.
- `servers_list` returns names and `https` URLs and does not contain a loopback host or a port.
- `server_start` rejects the reserved name `mlx` and a script that is not in `package.json`.
- `server_stop` of `mlx` is an error.

`bun test` is the check. Fix failures before the handoff commit.

### Handoff

When `bun test` passes, commit the new files. Do not commit `node_modules/` or `var/`. The commit message is the handoff: what landed, the GUI command, and that `bun test` passed.
