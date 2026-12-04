# AGENTS.md

## Setup agent from scratch

This repository starts as `README.md` and this file. Build the runtime those setup commands expect. Do not add sections to this file. The README explains the project, the public browser page, use cases, setup, and the generated eval list.

### Result

```text
package.json
bun.lock
.gitignore
.pi/mcp.json
.pi/settings.json
.pi/APPEND_SYSTEM.md
.pi/extensions/guard.ts
.pi/extensions/fallback.ts
skills/handoff/SKILL.md
skills/servers/SKILL.md
skills/tiny/SKILL.md
skills/state/SKILL.md
skills/remote.json
mcp/server.ts
mcp/jail.ts
mcp/portless.ts
mcp/skills.ts
mcp/state.ts
mcp/errors.ts
mcp/drift.ts
gui/server.ts
gui/spawn.ts
gui/index.html
konsistent.json
templates/tiny/
```

`package.json` is a Bun project, `"type": "module"`, with scripts `mcp` (`bun mcp/server.ts`), `gui` (`bun gui/server.ts`), `pages` (`bun gui/pages.ts`), `tiny` (`bun templates/tiny/server.ts`), and `check` (`konsistent`). Dependencies are `@modelcontextprotocol/sdk`, `unkernel`, and `@vercel/error`. Dev dependencies are `@types/bun` and `konsistent`. `.gitignore` ignores `node_modules/`, `var/`, and `docs/`, and `bun.lock` is committed.

### Rules the runtime enforces

The human has one control: a text box that streams a Pi reply. Pi is started with `--no-builtin-tools`, `--no-skills`, `--no-context-files`, `--tools mcp__agent__*,mcp__browser__*`, and `--approve`, model `deepseek/deepseek-flash-fb`, thinking `high`, session directory `var/sessions`. The tool allowlist keeps this repo's MCP servers, so a user-level MCP server is not declared. `.pi/skills` is not a location. Skills are `list_skills`, then `read_skill`.

Built-in `bash`, `powershell`, `read`, `grep`, `find`, and `ls` stay unavailable. `.pi/settings.json` sets `"defaultTools": []`. `.pi/extensions/guard.ts` blocks those tool names on `tool_call` even if a later flag turns them back on. `edit` and `write` are blocked the same way. File changes go through MCP.

Every MCP path is resolved against the process working directory. A path that escapes it, or that is absolute outside it, is an error. `git_add` refuses `.env`, `auth.json`, `*.pem`, and `id_*` private-key names.

Work moves between agents as commits on one local branch. The commit message is the handoff. The next agent calls `git_log` and `git_show` before it writes.

Local apps are Portless names. An agent starts one with `server_start`, opens it with `server_url`, and sees every running service with `servers_list`. Those tools return a name and an `https` URL. They do not accept a port, a command, or a tunnel flag. `server_start` runs `portless run --name <name> --script <script>` for a `package.json` script that listens on `PORT` and `HOST`. A script that contains a port, a localhost address, or `--lan` is an error. Names `mlx`, `llama`, `flagseeker`, `portless`, and `localhost` are reserved. `server_stop` stops only a server this agent started.

### MCP

`.pi/mcp.json` registers server `agent`: command `bun`, args `["mcp/server.ts"]`, exposure `direct`, description `Git handoff, files inside this repo, named local servers, state checks, and UI preferences. No shell.` It also registers server `browser`: command `agent-browser`, args `["mcp", "--tools", "core,react"]`, exposure `direct`.

`mcp/server.ts` speaks MCP over stdio with `@modelcontextprotocol/sdk` (`McpServer`, `StdioServerTransport`). It logs nothing to stdout. Tools:

| Tool | Input | Behavior |
| --- | --- | --- |
| `list_skills` | none | Server skills under `skills/<name>/SKILL.md` and remote refs in `skills/remote.json`. Each entry is `name`, `source` (`server` or `remote`), and the frontmatter `description`. |
| `read_skill` | `name`, optional `section`, optional `path` | No `section` and no `path`: description and heading outline, at most 2 KiB, with no section body. `section`: that heading's body. `path`: one file under the skill directory. A remote read fetches `https://raw.githubusercontent.com/<repo>/<ref>/<path>` for a `vercel-labs` repo or `statelyai/skills` declared in `skills/remote.json`. `ref` is `main`. |
| `read_file` | `path` | Read a text file inside the working directory, at most 256 KiB. |
| `read_preferences` | none | Read `USER_PREFERENCES.md`. The page keeps the same document in the browser and syncs it. The result is the markdown. |
| `update_preferences` | `content` | Replace `USER_PREFERENCES.md`. The next page load uses it. `content` is text, at most 8 KiB. It is not a secret store. |
| `write_file` | `path`, `content` | Create or replace a file inside the working directory, at most 256 KiB. Parent directories may be created inside the working directory. |
| `edit_file` | `path`, `old`, `new` | Replace one exact occurrence of `old` with `new`. Error if the count is not 1. |
| `git_status` | none | `git status --short` and the current branch. |
| `git_log` | `max` optional, default 20, cap 50 | `git log --oneline --decorate -n <max>`. |
| `git_show` | `rev` | `git show --stat --format=fuller <rev> --`. `rev` is one revision argument. A value that is empty or starts with `-` is an error. |
| `git_diff` | `rev` optional | `git diff`, or `git diff <rev> --`. The same revision rule applies when `rev` is set. |
| `git_branch` | `name` | Create and check out a new local branch. `name` matches `^[A-Za-z0-9._/-]+$` and has no `..`. |
| `git_checkout` | `name` | Check out an existing local branch. Same name rule. |
| `git_add` | `paths` | `git add --` those paths, after the jail and the secret-name refusal. |
| `state_check` | `spec`, optional `config` | Check a `.tla` file with the Stately checker for at most 30 seconds. `config` defaults to the `.cfg` beside it. A finished result is `holds` or `broken`. A timeout or an undecided rule is an error. The config must name an invariant, must keep every invariant and property already in the committed config, and must not shrink an integer constant. |
| `state_save` | `name`, `graph` | Save a finished check graph from `var/state-runs/` to the local Stately studio. `name` matches `agent-` plus lowercase words. The result is the name and `saved: true`. |
| `state_read` | `name` | Read a model saved under that name. Links are removed. |
| `git_commit` | `message` | `git commit -m <message>` with `message` as one argument. Error when there is nothing to commit. A staged `.tla` or `.cfg` needs a finished `state_check` of those bytes, and the config may not drop a rule or shrink an integer constant. |
| `guest_exec` | `argv` | When the task names a guest. App pages use `server_start`. Boot a fresh unkernel Alpine guest with `createKernel` from `unkernel/node`: `memoryMiB` 256, `fetchDistro("alpine")`, no `net`, no mounts. `vm.exec(argv[0], argv.slice(1))`, then `vm.stop()`. `argv` has 1 to 8 strings, no spaces required, each at most 200 characters. Return exit code, stdout, and stderr. On failure, return the error text. |
| `servers_list` | none | Running Portless routes as `{ name, url }`. `url` is `https://<name>.localhost` with no port. |
| `server_url` | `name` | The https URL of a running server. Error when it is not running. |
| `server_start` | `name`, `script` | `portless run --name <name> --script <script>`. `script` is a `package.json` script name. Error for a reserved name, a missing script, or a script that binds a port. If that name is already running, return its URL and do not start a second process. |
| `server_stop` | `name` | Stop a server recorded by `server_start`. Error for any other process. |

Git and the guest are started with `Bun.spawn` of a fixed argv, or the unkernel API. There is no shell string.

`.pi/APPEND_SYSTEM.md` states the rules in a few sentences: use the `agent` and `browser` MCP tools, keep paths inside the working directory, take skills from `list_skills` then `read_skill`, treat `.pi/skills` as not a location, start and open local servers only with the server tools, open the https URL with the browser tools, never bind a port or return a localhost address, use `guest_exec` only when the task names a guest, read the `state` skill and run `state_check` before a state change, leave the application's framework in place, treat `stately` as a bug-kind reference, and hand off with `git_commit` after `git_log` and `git_show` of the branch. Remote skills follow `main`. Installed packages stay until a person updates them. A session note names any package behind latest stable. UI preferences are `read_preferences` and `update_preferences`, and that document is not a secret store.

`skills/servers/SKILL.md` frontmatter `name: servers` and a description that says to use it when starting, opening, or listing local apps. The body says to use `servers_list`, `server_url`, and `server_start`, listen on `PORT` and `HOST`, not write a port or a localhost address, and open the https URL with the browser tools.

`skills/handoff/SKILL.md` frontmatter `name: handoff` and a description that says to use it when continuing work on a branch. The body says: read this skill with `read_skill`, read the branch with `git_log` and `git_show`, prove the change with an eval under `evals/`, and do not add a test file.

### GUI

`gui/index.html` is one page: a transcript, one text field, one send button. No other controls. On load the page reads `USER_PREFERENCES.md`, the chat model streams one sentence, and the decision model chooses Heading and Note from that document. Those catalog items render above the transcript.

`gui/server.ts` listens on `HOST` and `PORT` from the environment and exits when `PORT` is missing. It does not choose a port and it does not print a loopback address. The human starts it with `portless run --name agent -- bun run gui` and opens the URL from `portless get agent`. The public page is `https://jewell-labs.github.io/agent/`. `GET /` serves the page. `POST /api/chat` accepts `{ "message": string }` and responds with `text/event-stream`. It spawns Pi from the repository root:

```text
pi --mode json -p --approve --no-builtin-tools --no-skills --no-context-files --tools mcp__agent__*,mcp__browser__* --model deepseek/deepseek-flash-fb --thinking high --session-dir var/sessions --continue -- <message>
```

When a package is behind latest stable, the spawn also passes `--append-system-prompt .pi/APPEND_SYSTEM.md` and a second `--append-system-prompt` with the session note. An empty note does not pass that flag. The wait for the note is at most 5 seconds. The first request of a process omits `--continue` when `var/sessions` has no session yet. Stdout is JSONL. Forward `assistantMessageEvent` records whose type is `text_delta` as SSE `data:` lines of the delta. On `agent_settled`, send `data: [done]` and end. Pi stderr is not shown in the page.

### Checks

There is no test suite. `konsistent` is the check. A behavior proof is an eval under `evals/`. A pass is written into the README evals section. The graded diagram is `expected.md`. `sources.json` beside it attaches every mermaid node to repo files and the symbols in those files. A run writes `var/evals/coverage.json`: the files a passing eval covered, the first-party files it did not, and the coverage counts. Fix a failing eval before the handoff commit.

### Handoff

When the eval passes, commit the new files. Do not commit `node_modules/` or `var/`. The commit message is the handoff: what landed, the GUI command, and that the eval passed.
