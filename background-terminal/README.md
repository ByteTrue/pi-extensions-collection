<h1 align="center">background-terminal</h1>

<p align="center">Pure background execution: <code>background_run</code> starts a command, returns a task id immediately, and notifies you when it exits.</p>

> [!IMPORTANT]
> The optional 120s foreground shell default is **not part of this extension** — Pi ships with no foreground timeout, and this extension does not add one. The default lives in the separate [`bash-timeout`](../bash-timeout) extension, installed by the same package; disable that entry in `pi config` if you don't want it.

Pi's built-in `bash` stays the foreground executor — this extension never overrides or replaces it (on a timed-out `bash` error it only appends a `background_run` hint to the error text). It adds one standalone tool for the other half of the decision:

- **Need the command's output to continue?** Use `bash` — it blocks and returns the result.
- **Should it run hands-off (builds, test suites, dev servers, watch mode)?** Use `background_run` — it returns a task id immediately, and the Agent keeps working or ends its turn, and the command's exit arrives as a new message (exit code + bounded output tail) that starts the next turn. That notification is how the Agent waits. Waiting is a text reply with no tool call; a progress note sent alongside a `background_status` call does not end the turn, so every running `background_status` result repeats the reminder.

`background_run(command)`:

- **No lifetime cap** (aligned with opencode's background shell and [ADR 0007](../docs/adr/0007-role-only-subagent-budgets-and-tools.md)): the task runs until it exits, `background_kill` stops it, or the Pi session ends. Wrap the command with shell `timeout` (e.g. `timeout 300 <cmd>`) when a specific command must end after a bound. Per-call `timeout` is rejected because models routinely pass tight caps that kill long builds, tests, and dev servers.
- stdout/stderr stream live to an output file (path in the result), up to 50 MiB plus a truncation marker. When the file writer is full, both child pipes pause until it drains, so a slow disk slows the producer instead of accumulating an unbounded write queue. The Agent reads the log with Pi's built-in `read` only when needed; the recent-output preview continues updating after the file reaches its cap. An unchanged running preview is abbreviated on a repeat `background_status`. Reading the same page of an active task's log twice in one run adds a reminder to the next model request without changing the file contents or the tool result.
- In TUI/RPC sessions the exit notification fires normally. In `pi -p` the process exits with the turn, so a task started there dies before its exit can be reported — hands-off backgrounding belongs in interactive sessions (subagent children are killed by their own `session_shutdown`).

## Install

Part of this repo's git package:

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Restart Pi after installing or updating the package. Let running tasks finish before updating. Then ask naturally:

> Start the test suite running hands-off — get back to me when it finishes.

The Agent calls `background_run`, keeps working or waits, and reports the outcome when the exit notification arrives. Background commands and subagents share a completion dispatcher: queued results enter together at the next turn boundary, and each batch requests one model continuation. Idle completions have a 50 ms batching window. Source-specific cards and replay details remain available.

## Tools

| Tool | Required input | Result |
| --- | --- | --- |
| `background_run` | `command` | Task id, `status: running`, output file path, immediately; exit reported via a batched completion notice (no lifetime cap; `timeout` and other unknown parameters are refused) |
| `background_status` | `id` | Status, exit code, line count, output path, and recent output; every running result reminds the Agent to end its turn and wait for the notice |
| `background_kill` | `id` | Stops a running task; reports success after termination is confirmed, or an error after 5 seconds without confirmation |

`/background` lists running commands in TUI mode (`/background stop <id>` stops a specific task directly). In RPC mode (`ctx.mode === "rpc"`), `ctx.ui.setStatus("background-terminal", JSON.stringify(tasks))` publishes the active session's task roster (`[{ id, command, status, createdAt }]`) on `session_start` and on every task change, and `/background` refreshes that snapshot. **View output** opens a snapshot of the recent tail (last 50 lines, up to 4,000 characters), with terminal control sequences stripped and an omission marker when earlier output is excluded. It shows the full log path and the 50 MiB file limit; it never loads the whole log into the editor. Use `read` on that path for saved output. The log keeps its first 50 MiB while the preview keeps following the latest output.

No built-in tool is overridden, shadowed, or registered under a built-in name.

## Staying out of the built-ins' way

- The optional 120s default for Pi's built-in `bash` and `powershell` lives in the separate [`bash-timeout`](../bash-timeout) extension.
- The `background_run` path applies your `shellPath` / `shellCommandPrefix` settings (read through Pi's own `SettingsManager`, honoring project trust) and the same session environment the built-in tools set (`PI_*` variables plus the agent bin dir on `PATH`).
- Uninstalling removes exactly the three tools above and stops the `tool_result` timeout hint; no built-in tool definition or execution path was replaced.

Pi hands commands to Bash on Windows through the `PI_BASH_COMMAND` environment variable instead of argv (Cygwin command lines truncate at about 8 KB); `background_run` follows Pi's shell configuration, so that transport works as well as the argv one.

## Lifecycle

A task ends when:

- the command exits (the agent is woken with the outcome);
- `background_kill` stops it (reported as `killed`); or
- the owning Pi session shuts down, or Pi receives SIGTERM/SIGHUP: the extension terminates its child process groups. Its shell executor also registers process-exit cleanup across reloads, and retries a kill that is not confirmed rather than forgetting the task. **SIGKILL and hard crashes cannot run cleanup.** Each task writes a journal (owner Pi PID and start time, parent session id and session file when available, plus child `.pid` and start time); every `session_start` runs `reapOrphans`, terminates children whose owner Pi process is gone (noticing a reused owner PID by its start time) and reports each one to the session that started it as a `killed` completion notice. A journal written before the session id was recorded has nobody to report to and is reaped silently. The journal and PID file go; the output log stays, because it is the only record of what the command printed and the notice points at it, and reaping resets the log's age so the orphan sweep will not take it. Until that session start the task can keep running; no portable OS primitive kills it at the moment of SIGKILL. A command that daemonizes itself still escapes, same as built-in bash. When a Subagent child is stopped or discovered dead, its own detached Background Tasks are stopped through their journals (matched by owner PID and start time) before the child's process group is killed; an unconfirmed background kill keeps the journal for a retry. Process-exit hooks signal the cascade synchronously on POSIX and spawn detached taskkill on Windows; any unconfirmed sync kill leaves the journal for the next-start reaper.

Manual stops and `background_kill` wait up to 5 seconds for termination to be confirmed and report a `killed` notice. An unconfirmed stop returns an error and leaves the task tracked. Session cleanup is silent because the session is ending. Tasks survive `/reload` inside the same session, but they do not survive Pi exiting. Reload flushes any completions buffered while the agent was busy before returning, and a process-global queue covers the old/new runtime handoff and retries after `sendMessage` failures. Metadata cleanup failures cannot suppress a completion notice. A completed task saves a bounded notice under `<agentDir>/completion-notices` before delivery. Only a completion that covers exactly one task is saved: a batch that groups several tasks is delivered from memory and has no saved copy. Reopening the original parent session restores pending notices after a process restart, deduplicated against the memory queue. Pending notices retain their output logs through session cleanup. The host provides no durable delivery receipt, so a crash during delivery can still cause a repeated or lost notice. Disk write failures are reported and leave the in-memory retry available; tasks that crash before completion is recorded have no saved notice.

Completion notices are wrapped in a `<shell id state command>` tag; the body carries a bounded output tail (last 50 lines or 4,000 characters, with ANSI/control sequences stripped), the exit code or error, and the full output file path. Each completion message is capped at 50,000 characters. Overflow switches to ID/state/path summaries and splits them across as many messages as needed, so every task remains discoverable. Summary `details` contains only minimal terminal fields and output paths, never output tails. Formatting switches to summaries incrementally instead of joining the whole batch first. Output write failures stop the producer and are shown as `failed`; a zero command exit cannot hide a failed log write. In Pi's TUI, completion messages default to a one-line summary; Ctrl+O expands the full notice. `state` is pi's task state (`completed`, `failed`, `killed`), a superset of opencode's `completed`/`error`/`cancelled`. The same provider registry is exposed to `goal` (wait while shells run) and `subagent` (list still-running work in its completion notice). Busy sessions receive notices through the steering queue at the next turn boundary, including during a goal loop. Only the last card in a batch requests a continuation; earlier cards enter the same model context without requesting separate turns. The latest 100 tasks by settlement time are retained after notification; running and unnotified tasks are never evicted by this history limit. Evicted tasks' output files remain readable until real session shutdown and are protected from orphan sweeps, then are cleaned up with the rest of the session output.

Output is stored under `$TMPDIR/background-terminal/` (created with mode `0700`). Real session shutdown removes delivered tasks’ logs and preserves logs with pending completion notices. Each task writes `bg_*.journal.json` and `.pid` beside its log for the next-start reaper; the journal and PID file are removed when the task settles, is killed, or is reaped. A fresh journal without a PID gets a 10-second startup grace period. On POSIX the reaper kills the process group; on Windows it records the native Windows PID from `/proc/<pid>/winpid` and uses `taskkill.exe /T /F` to terminate the tree. A kill is confirmed by checking the process is gone; unconfirmed session cleanup keeps the task tracked and retries instead of dropping it. Records carry approximate process start times so a reused PID is not mistaken for the original owner or child. Output files retain the first 50 MiB plus a marker when further bytes are dropped; the task and recent-output preview keep running. Tasks are isolated by the owning session file when Pi exposes it, and otherwise by session id. Legacy journals and in-memory tasks that were created before parent session files were recorded cannot be assigned safely after an upgrade; a host that exposes session files fails closed for those records, so their task details or completion notices may be unavailable in that upgraded process/session. If Pi crashes, stale logs older than 7 days without an active task or live journal are swept the next time the extension loads.

Recovery runs asynchronously on every session start (deduplicated while a pass is running). The `execFile` probes and Windows termination commands have a 5-second timeout; liveness checks through `process.kill(pid, 0)` are synchronous and have none, and identity checks memoise repeated queries within one pass. Timers and the UI event loop remain responsive while recovery is pending. A large set of distinct stale processes can still delay completion of session startup. Strict Windows descendant lifetime guarantees would require host support such as Job Objects. The extension uses its own small pause/resume shell executor because the host’s output callback cannot await a disk drain; shell discovery and settings still come from Pi.

## Deliberate limits

- Pure background: no foreground wait, no inline output (that is `bash`'s job)
- No override of any built-in tool, and no foreground shell timeout hook (see the [`bash-timeout`](../bash-timeout) extension for the optional 120s default)
- No PTY or interactive stdin
- No custom `cwd` or environment input
- No configurable defaults (no task lifetime cap / 50 MiB output cap); per-call `timeout` is rejected — use `background_kill` or shell `timeout` inside the command
- No daemon, tmux dependency, Web UI, or running-task persistence across Pi exits
- With native Windows Pi, `background_run` requires Git for Windows Bash, MSYS2 Bash, or Cygwin Bash exposing `/proc/<pid>/winpid`, plus the system Windows PowerShell for process identity queries. Native PowerShell/cmd and WSL-backed shells are not supported command shells for this wrapper
- No output pagination in tool results—`read` handles large output

## Development

```bash
npm --workspace background-terminal test
npm --workspace background-terminal run typecheck
```
