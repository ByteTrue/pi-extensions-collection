# subagent

Lightweight, high-performance Subagent runner for [Pi coding agent](https://pi.dev).

Spawns focused child agents in isolated sessions for delegating tasks, code reviews, or investigations. Every call returns at once; the parent agent keeps working (or ends its turn) and the full result arrives as a new message. Live progress, token & cost tracking sit in the status bar and `subagent_status`. One call = one subagent; to run several at once, the model makes multiple `subagent` calls in the same message. `agent` and `description` are required — there is no anonymous child.

## Features

- **⚡️ Zero Bloat & Minimal Context**: Four small tool schemas replace heavy multi-thousand-token multi-agent frameworks.
- **🎭 opencode's Subagent Roles, Built In**: `general` (multi-step work with the child's default toolset) and `explore` (read-only search specialist; `read, bash, grep, find, ls`) with opencode's own trigger sentences and prompts. They ship as ordinary agent documents in `agents/` — copy one into `.pi/agents/` or `~/.pi/agent/agents/` to customise it.
- **🎯 Explicit Role Required**: every call names a role from the roster, so the child's prompt, model, thinking level and tool selection come from a Markdown document you can read and edit. A missing or unknown role is rejected with the list of available roles.
- **📋 Workspace-aware Role Roster**: the tool description lists built-in and global roles. Before each agent run, the system prompt receives the current workspace roster, including project descriptions only when that project is trusted.
- **🛡️ Runaway Guardrails**: Package default 40-minute timeout and 100-turn limit prevent infinite loops or burning quota. Both are configurable per role in Markdown frontmatter or per call; 0 and negative values fall back to the default.
- **🔄 Pi-native Session Resumption**: paused or completed children can be resumed by their original parent session and workspace. A cross-process lock prevents concurrent writers through this extension.
- **🚀 Always Non-blocking**: The tool call returns a task id immediately; the parent turn is never held. The complete output joins the next completion batch, which requests one model continuation.
- **🎛️ Full Control Loop**: `subagent_status` checks a task (status, activity, recent tools, session log path); `subagent_steer` adds mid-run guidance without interrupting the current tool; `subagent_stop` stops one. All are session-scoped.
- **📊 Live Status & Task Menu (`/subagent`)**: Footer shows running tasks (`sub:N · <role> <elapsed>`); run `/subagent` to browse tasks, `/subagent steer <id> <message>` to guide one, or `/subagent stop <id>` to stop one.
- **💬 Conversational Role Setup (`/subagent-config`)**: Run `/subagent-config` (or `/subagent-config <request>`) to configure built-in roles (`explore`, `general`) or create/edit custom role Markdown files in `~/.pi/agent/agents/` or `.pi/agents/`.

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

- **Model & Thinking Resolution**: Role document frontmatter (`model`, `thinking`) > Parent session's current model & thinking level > Child Pi process default.
- **Budget Resolution**: Tool call parameter (`maxTurns`, `timeoutMs`) > Role document frontmatter > Package defaults (**100 turns / 40 minutes**).
- **Tool Resolution**: Tool call parameter (`tools`) > Role document frontmatter (`tools`) > Child Pi default tools. When the parent has `codemode` active, `codemode` is prepended to any non-empty explicit tool list. An explicit `tools: []` passes `--no-tools`.

## Tool Reference

### `subagent`

Delegate ONE task to an isolated child agent session. The call always returns at once with a task id and child sessionID; the result arrives later as a `subagent-notify` message containing `<subagent sessionID state description>`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `task` | `string` | **Yes** | The task instruction / prompt. |
| `agent` | `string` | **Yes** | Role name from the current roster (`general`, `explore`, or any global / trusted-project `.md` role). |
| `description` | `string` | **Yes** | Short 3-5 word label. Titles the child session and the completion notice. |
| `tools` | `string[]` | No | Optional active tool selection. `[]` starts the child with `--no-tools`; omit to use role/default tools. |
| `cwd` | `string` | No | Optional working directory, resolved relative to the parent session workspace. |
| `resume` | `string` | No | Resume a previous stopped child by its `sub_` session id, from the original parent session and child `cwd`. |
| `timeoutMs` | `number` | No | Timeout in ms (default: role document or 2400000 = 40 minutes). |
| `maxTurns` | `number` | No | Turn limit before pausing (default: role document or 100). |

### `subagent_status`

Check one subagent task by id: status, elapsed time, current activity (running tool, turns, token/cost, model), recent tool calls, and the child session log path.

### `subagent_steer`

Send one running task additional guidance by task id. The parent-facing message is wrapped as mid-run orchestrator guidance and sent through Pi's native RPC `steer` command. Pi applies it at the next safe point: steering does **not** abort the current assistant turn or tool, restart the child, or extend its timeout/turn budget.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | `string` | **Yes** | Task id returned by `subagent` (not the child session id). |
| `message` | `string` | **Yes** | Non-empty guidance for the running child. |

The interactive equivalent is `/subagent steer <id> <message>`. Steering is scoped to the parent session and is rejected after the child settles, stops, or completes; resume a completed child instead. Messages to one child are sent serially.

Each wire message includes an internal steering reference so receipts remain separate even when two messages have identical guidance. Receipts distinguish **delivered** (the child emitted the corresponding user `message_end` within 3 seconds), **handled** (an input handler consumed it), and **queued** (Pi accepted the RPC command but delivery was not observed within 3 seconds). `queued` does not claim the model read or followed the guidance. The extension does not automatically retry, restart, or recover a task after a steering failure.

### `subagent_stop`

Stop a running subagent task by id. Idempotent and session-scoped.

## License

MIT
