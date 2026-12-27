# subagent

Lightweight, high-performance Subagent runner for [Pi coding agent](https://pi.dev).

Spawns focused child agents in isolated sessions for delegating tasks, code reviews, or investigations. Every call returns at once; the parent agent keeps working (or ends its turn) and the result arrives as a new message — a report over about 40,000 characters arrives as a path to read. Live progress, token & cost tracking sit in the status bar and `subagent_status`. One call = one subagent; to run several at once, the model makes multiple `subagent` calls in the same message. `agent` and `description` are required — there is no anonymous child.

## Features

- **⚡️ Zero Bloat & Minimal Context**: Four small tool schemas replace heavy multi-thousand-token multi-agent frameworks.
- **🎭 opencode's Subagent Roles, Built In**: `general` (multi-step work with the child's default toolset) and `explore` (read-only search specialist; `read, bash, grep, find, ls`) with opencode's trigger sentence for each, and `explore`'s rules restated plainly. They ship as ordinary agent documents in `agents/` — copy one into `.pi/agents/` or `~/.pi/agent/agents/` to customise it.
- **🎯 Explicit Role Required**: every call names a role from the roster, so the child's prompt, model, thinking level and tool selection come from a Markdown document you can read and edit. A missing or unknown role is rejected with the list of available roles.
- **📋 Workspace-aware Role Roster**: before each agent run, the system prompt receives the current workspace roster as its own `subagent-roles` section — built-in, global and trusted-project roles, with project descriptions included only when that project is trusted. It is patched section by section rather than replacing the prompt, so the cached prefix survives, and it is the only list: the tool description carries no roster, so nothing can go stale beside it.
- **🛡️ Runaway Guardrails**: No default turn or wall-clock budget — a child runs until it settles. The only default guard is a 10-minute stall watchdog (silence, counting streamed deltas and tool events, paused while a tool executes). Turn, wall-clock and stall budgets are opt-in strictly in role Markdown frontmatter (never per call); a budget hit is a resumable failure, not a dead end ([ADR 0002](../docs/adr/0002-budget-per-async-run.md), [ADR 0007](../docs/adr/0007-role-only-subagent-budgets-and-tools.md)).
- **🚫 No Dialogs in a Child**: a child runs headless (`pi --mode rpc`), where an extension's dialog (`ctx.ui.select`, `confirm`, `input`, `editor`) would wait forever for an answer only the parent could give. The launcher dismisses every `extension_ui_request` from a child as cancelled, so such a call returns at once with no answer (`undefined`; `false` for `confirm`) instead of blocking the run until its budget ends.
- **🔄 Continuation of a Settled Task**: a child that stopped at a role budget or stall limit (or completed) is continued through a Continuation Message (`subagent_steer` or `/subagent steer` to the settled task), which starts a new run of the same child session using the role's current configuration and a fresh budget — also after a Pi restart, when the previous process left the run interrupted. When Pi exposes the parent session file, recovery must match that exact file; a task from another file cannot be viewed, stopped, steered, or continued, even if its session ID matches. The `/subagent` task browser lists recoverable interrupted tasks from that exact file after a restart so the parent can inspect and explicitly continue one. Startup does not send a completion notice or resume interrupted work automatically. An interrupted run or in-memory task created before the extension recorded its parent's session file cannot be recovered from a host that exposes one. A cross-process lock prevents concurrent writers through this extension.
- **🌳 Isolated Worktrees for Parallel Writers**: `isolation: "worktree"` runs the child in a temporary git worktree created from the parent session's HEAD, so several children can write to one repository without sharing a checkout ([ADR 0005](../docs/adr/0005-subagent-isolated-worktree.md)). A worktree that cannot be created fails the call; the child never runs unisolated. When the task settles, its work is preserved on a `pi-agent-<task-id>` branch that the completion notice names with its `git merge` command, and the worktree is removed — unless the work could not be preserved or Git refuses to remove it, in which case the worktree is kept and the notice says where and why. Startup recovery removes empty residue, or non-empty residue that is an unchanged subset of the recorded pre-removal content manifest (or matches its content fingerprint), after Git has unregistered it and once it is older than `cleanupPeriodDays` (Pi setting, default 30 days, minimum 1). Set `cleanupPeriodDays` in `~/.pi/agent/settings.json` or project settings to change the period; added or changed contents, unreadable settings, and non-empty legacy records stay available for inspection. `print`/`json` sessions skip the proactive sweep (ADR 0013). Each startup scan summarizes retained worktrees in one native Pi warning notification; it is not added to session history and does not trigger an agent turn. An Isolated Worktree limits only the child working directory; shell access can still reach paths outside it. A continuation of a task that left work in its worktree is refused; one that left none continues in the parent's checkout.
- **🚫 Unknown Parameters Are Refused**: a parameter this tool does not declare fails the call and the error lists the valid ones, instead of being dropped silently.
- **🚀 Always Non-blocking**: The tool call returns a task id immediately; the parent turn is never held. The complete output joins the next completion batch, which requests one model continuation.
- **🎛️ Full Control Loop**: `subagent_status` checks a task (status, activity, recent tools, session log path); `subagent_steer` adds mid-run guidance without interrupting the current tool; `subagent_stop` stops one. All actions use the parent session file as the boundary when Pi exposes it, and otherwise use the parent session ID.
- **📊 Live Status & Task Menu (`/subagent`)**: Footer shows running tasks (`sub:N · <role> <elapsed>`); run `/subagent` to browse tasks, `/subagent steer <id> <message>` to guide one, or `/subagent stop <id>` to stop one.
- **🧹 Process Cleanup**: each child is launched in its own process group and killed as a group (with repeated SIGKILL escalation while the group survives, even after the group leader exits); a run settles even if a grandchild keeps the child's stdio pipes open, releasing its session lease. Journals record owner/child PIDs and start times so a reused PID is not mistaken for the original process. On session shutdown the extension kills active child groups and cascades into the child's own detached Background Tasks (matched by owner PID and start time); an unconfirmed background kill keeps the journal and retries on an unref timer. Process-exit hooks signal active groups and cascade best-effort (POSIX synchronous signals, Windows detached taskkill), leaving unconfirmed journals for the next-start reaper. Every `session_start` retries orphan cleanup for owners that died or kills that were not confirmed.
- **💬 Conversational Role Setup (`/subagent-config`)**: Run `/subagent-config` (or `/subagent-config <request>`) to configure built-in roles (`explore`, `general`) or create/edit custom role Markdown files in `~/.pi/agent/agents/` or `.pi/agents/`. Without arguments the agent first shows what is configured and what can be changed, then waits for you to describe the change in plain language; with arguments it applies the change directly.

## Installation

Part of [`pi-extensions-collection`](https://github.com/ByteTrue/pi-extensions-collection):

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Or run the extension directly from a checkout:

```bash
pi -e /path/to/pi-extensions-collection/subagent/subagent.ts
```

## Role Configuration (`.md` Files)

Subagent roles are configured directly via Markdown files with YAML frontmatter:

- **Global roles**: `~/.pi/agent/agents/<role>.md` (or `$PI_CODING_AGENT_DIR/agents/<role>.md`)
- **Project roles** (loaded when project is trusted): `<project>/.pi/agents/<role>.md`
- **Built-in roles**: `subagent/agents/explore.md` and `subagent/agents/general.md` (create a same-named `explore.md` or `general.md` in global/project `agents/` to override specific frontmatter fields like `model` or `thinking` while keeping built-in defaults for omitted fields)

Supported frontmatter keys:

```markdown
---
description: Database migration auditor. Use it to inspect schema drift.
model: anthropic/claude-sonnet-4-5
thinking: high
tools: read, bash, grep, find, ls
maxTurns: 150
timeoutMs: 3600000
---

You are a database migration specialist...
```

- **Model & Thinking Resolution**: Model and thinking come from the role document frontmatter (`model`, `thinking`, or a `model:level` suffix), then from the parent session. The parent's thinking level is a per-model setting, so it is inherited only when the child runs the parent's own model - either inherited or named explicitly by the role. A role that picks a different model gets that model's default level unless it states one, and a level in the role document always wins.
- **Budget Resolution**: Role document frontmatter (`maxTurns`, `timeoutMs`, `stallTimeoutMs`) > defaults. There is **no default turn or wall-clock budget**; the only default is the stall watchdog (`stallTimeoutMs` = 10 minutes of silence). Per-call budget parameters are rejected because models routinely fill optional knobs with narrow caps or `stallTimeoutMs: 0`. Hitting a role budget or stall limit is a resumable failure: the partial output is kept and the task is continued with a Continuation Message (ADR 0002, ADR 0007).
- **Tool Resolution**: Role document frontmatter (`tools`) > Child Pi default tools. When the parent has `codemode` active, `codemode` is prepended to any non-empty explicit role tool list. An explicit empty `tools:` passes `--no-tools`. Per-call `tools` is rejected (ADR 0007).

## Tool Reference

### `subagent`

Delegate ONE task to an isolated child agent session. The call always returns at once with a task id and child sessionID; the result arrives later as a `subagent-notify` message containing `<subagent sessionID state description>`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `task` | `string` | **Yes** | The task instruction / prompt. |
| `agent` | `string` | **Yes** | Role name from the current roster (`general`, `explore`, or any global / trusted-project `.md` role). |
| `description` | `string` | **Yes** | Short 3-5 word label. Titles the child session and the completion notice. |
| `cwd` | `string` | No | Optional working directory, resolved relative to the parent session workspace. |
| `isolation` | `"off" \| "worktree"` | No | `"worktree"` runs the child in a temporary git worktree at the parent session's HEAD; `"off"` or omitted runs it in the parent's working directory. |

Any other parameter — including `tools`, `maxTurns`, `timeoutMs`, and `stallTimeoutMs` (all role-frontmatter only; ADR 0007) — is refused with an error pointing to the right surface. The launch result's `details` carry `id`, `status`, `agent`, `description`, `sessionId`, and `cwd` (the worktree under `isolation: "worktree"`), along with the async run pointer fields (`mode`, `runId`, `asyncId`, `asyncDir`, `results`); `sessionFile` is omitted on fresh launches before the child writes its log.

**Isolated worktree.** The worktree lives in the OS temp directory (`pi-agent-<task-id>-<suffix>`), starts detached at the parent session's HEAD, and the child begins at the same relative path inside it, so a package-scoped `cwd` stays scoped. The child's prompt names the worktree as an isolated copy and tells it to work only there. On every exit path — completion, failure, stop — uncommitted changes get a local-only `--no-verify` preservation commit, a branch `pi-agent-<task-id>` is created at the worktree's HEAD (suffixed if the name is taken), the completion notice ends with `git merge <branch>`, and the worktree is removed. If the work cannot be preserved, or git refuses to remove the worktree, the worktree is kept and the notice says where and why. A worktree is a copy: the child cannot see uncommitted changes in the main checkout, so do not use it to review a working-tree or staged diff. Git-ignored files such as `node_modules` are not in the worktree; the child installs what it needs.

### `subagent_status`

Check one subagent task by id: status, elapsed time, current activity (running tool, turns, token/cost, model), recent tool calls, and the child session log path.

### `subagent_steer`

Send one running task additional guidance by task id. The parent-facing message is wrapped as mid-run orchestrator guidance and sent through Pi's native RPC `steer` command. Pi applies it at the next safe point: steering does **not** abort the current assistant turn or tool, restart the child, or extend its timeout/turn budget.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | `string` | **Yes** | Task id returned by `subagent` (not the child session id). |
| `message` | `string` | **Yes** | Non-empty guidance for the running child. |

The interactive equivalent is `/subagent steer <id> <message>`. When Pi exposes a session file, access is scoped to that exact parent file; older interrupted runs whose sidecars do not record the file cannot be recovered from that host. The `/subagent` task browser lists recoverable interrupted runs for the current file after restart; choose one to inspect it, then send a Continuation Message explicitly if it should resume. Without a session file, access is scoped to the parent session ID. A task launched with `isolation: "worktree"` is never continued in a worktree: one whose worktree held work is refused (the work is on its branch), and one whose worktree was clean continues in the parent's checkout. A message to a task that already settled (completed, failed, or stopped at a role budget or stall limit) is a **Continuation Message**: it starts a new run of the same child session using the role's current frontmatter and a fresh budget, and returns launch-shaped `details` carrying the new task `id`, `agent`, `description` (prefixed once with `Continue `), existing `sessionFile`, and `revivedFrom`. Messages to one child are sent serially.

Each wire message includes an internal steering reference so receipts remain separate even when two messages have identical guidance. Receipts distinguish **delivered** (the child emitted the corresponding user `message_end` within 3 seconds), **handled** (an input handler consumed it), and **queued** (Pi accepted the RPC command but delivery was not observed within 3 seconds). `queued` does not claim the model read or followed the guidance. The extension does not automatically retry, restart, or recover a task after a steering failure.

### `subagent_stop`

Stop a running subagent task by id. Idempotent and scoped to the parent session file when Pi exposes one, or to the parent session ID otherwise.

## License

MIT
