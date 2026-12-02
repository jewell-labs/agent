---
name: state
description: Use before changing a status, protocol, queue, or lifecycle, and before committing a TLA+ specification.
---

# State

## Procedure

On this host the tools are `state_check`, `state_save`, and `state_read`. Leave the application's framework in place. Bug kinds are a second `read_skill` of `stately` with path `references/state-bugs.md`.

## Check

Call `state_check` with `spec` set to a `.tla` file inside the working directory. `config` is the `.cfg` beside it when omitted. The run lasts at most 30 seconds. A finished result is `holds` or `broken`. A timeout or a rule left undecided is an error, and it is not a pass. Keep every `INVARIANT` and `PROPERTY` name. A later config may not shrink an integer constant. A hold covers the finite constants in that config. Replay a broken trace through the application's own entry points before calling the code fixed.

## Commit

`git_commit` accepts a staged `.tla` or `.cfg` only after `state_check` has finished on those exact bytes, and only when the config still has every invariant and property and has not shrunk an integer constant.

## Studio

`state_save` stores the graph from a finished check under a name that starts with `agent-` and returns that name. `state_read` returns the graph.
