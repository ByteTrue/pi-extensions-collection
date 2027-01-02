# Host API

Extensions target the current Pi release. CI installs `@earendil-works/pi-coding-agent@latest` and `@earendil-works/pi-tui@latest` on every run, whatever `package-lock.json` resolved (`.github/workflows/ci.yml`). Run `npm update @earendil-works/pi-coding-agent @earendil-works/pi-tui` after a Pi release to move the lockfile forward; plain `npm install` keeps the locked version.

## Read the host source

Installed releases live at `~/.pi/agent/install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/dist` (pick the newest version directory when verifying live host behavior). When `node_modules/` is present in this checkout (fresh worktrees omit it), the locked host packages also live under `node_modules/@earendil-works/`:

- Declarations: `pi-coding-agent/dist/index.d.ts` and `pi-coding-agent/dist/**/*.d.ts`
- Implementation: `pi-coding-agent/dist/**/*.js`, plus `pi-agent-core/dist/**/*.js` for the agent/tool execution loop (`runToolCall`, `createErrorToolResult`)
- Extension docs & examples: `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md` and `node_modules/@earendil-works/pi-coding-agent/examples/`

List matching files before reading them: `grep -rl <pattern> <dist>`. A `grep -rn <pattern> <dist> | head` returns whole bundle lines, because `dist/bundle/chunks/*.js` hold hundreds of kilobytes on one line. Add `--exclude-dir=bundle --exclude-dir=bun` when you need the matching lines.

## Fetch a host-ecosystem repo at a ref

Reach for this when a change touches what an RPC host reads — a run directory's `status.json`, the `subagent-notify` custom message, or their notice header lines — and the contract must be checked against pi-subagents, PASEO or BySpace as they are at a release. Their installed CLIs are compiled binaries, so read source at the ref on GitHub:

- Prefer `gh api` (works cleanly in Windows PowerShell without shell-pipeline hangs):
  - File body: `gh api 'repos/<org>/<repo>/contents/<path>?ref=<tag>' -H 'Accept: application/vnd.github.raw'`
  - Directory listing: `gh api 'repos/<org>/<repo>/contents/<path>?ref=<tag>' --jq '[.[] | {name, type}]'`
- Fallback raw URLs (`curl`):
  - File at a tag or commit: `https://raw.githubusercontent.com/<org>/<repo>/refs/tags/<tag>/<path>`; a branch needs `refs/heads/<branch>` (a bare branch name after the last `/` returns 404).
  - On Windows, Git Bash's `/tmp` and Node's `C:\tmp` are different directories: pipe `curl` directly rather than writing a file from one and reading it from the other.
- Quote the ref (tag or commit SHA) in notes and reviews; these repos move within days.

## Custom TUI dialogs

`ctx.ui.custom(factory, options)` is the only stateful dialog surface. The host builds a fresh `ctx.ui.select` selector per call and always starts it on the first row, so a dialog whose highlight or state has to survive a repaint owns a component instead. Modes other than `tui` have no custom UI; keep a `ctx.ui.select` path for them.

- `factory(tui, theme, keybindings, done)` returns a `Component` (`render(width)`, `handleInput?(data)`, `invalidate()`). `done(result)` settles the call idempotently, disposes the component, and hides an overlay.
- Pass `options.blocked` (`{ kind: "question", message: <first title line> }`) for a dialog that waits on the user. The host's built-in selector reports it; a custom component stays silent without it.
- Mouse events are relative to the component that receives them, and pi-tui re-bases a child's `y` per rendered line, so forwarding `handleMouse` from a wrapper with a header hits the wrong row. The host's own selector is keyboard-only.
- Paint with the injected `theme`. pi-coding-agent's theme helpers (`getSelectListTheme()`) read a module-level singleton that a second copy of the package never initialises.
- `SelectList` renders one truncated line per item and has no multi-select: keep the selection state in the extension, rebuild the list on change, and call `setSelectedIndex` to hold the highlight.
- `render(width)` gets a width and never a height. In an overlay, content taller than `maxHeight` is truncated at the bottom, so slice and scroll inside the component.

## Session replacement

Pi awaits `session_shutdown` before invalidating the old extension runtime on reload, new session, resume, fork, and quit. Replacement loads a new extension instance. Captured old `ctx` and session-bound `pi` APIs then throw when accessed; optional chaining only checks whether an object exists.

Clear session-bound references during shutdown, and use a fresh context for replacement-session work (`withSession` for command-driven replacement).

For lifecycle tests, make the harness invalidate context access after awaiting shutdown handlers.

## Headless child sessions

A child agent session (`subagent`, `PI_SUBAGENT_CHILD=1`) runs `pi --mode rpc`, so inside it `ctx.hasUI` is `true` and `ctx.mode` is `"rpc"`. Dialog calls do not throw there: `ctx.ui.select` / `confirm` / `input` / `editor` emit an `extension_ui_request` line on the child's stdout and wait for an `extension_ui_response` on its stdin. Only the launcher can answer, and Pi's RPC mode keeps an unanswered dialog pending until an abort signal or the dialog's own timeout settles it. A dialog always sits inside a tool call, and a run's stall watchdog is paused while a tool call is pending, so one unanswered dialog blocks the child until a wall-clock budget ends the run — or forever without one. `--mode json` binds no UI context, so `ctx.hasUI` is `false` there and a `!ctx.hasUI` guard fires instead, but the tool is still exposed.

Hosts that do answer dialogs also run `--mode rpc`, so `ctx.mode` cannot tell a headless child from a live host, and the extension API has no mode or context at registration time.

- Detect a child through the environment: `process.env.PI_SUBAGENT_CHILD === "1"`. A tool that must not run in a child returns before `pi.registerTool` (ask-user and subagent do), and an execute path that can still be reached answers with an error result instead of opening a dialog.
- Fire-and-forget UI methods (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are emitted as `extension_ui_request` events with an id as well; `ctx.ui.custom()` returns `undefined` in RPC.
- A launcher that drives a child over RPC has to answer every `extension_ui_request` with `{"type":"extension_ui_response","id":<id>,"cancelled":true}`. `cancelled` settles `select` / `input` / `editor` with `undefined` and `confirm` with `false`, and Pi drops a response to an id it is not waiting on. `subagent` dismisses every request from its children (`dismissExtensionUiRequest` in `subagent/subagent.ts`).

## Compaction & provider overrides

`ctx.compact()` begins with `await this.abort()` and `await this.waitForIdle()`, so calling it inside `turn_end`, `agent_end`, `before_agent_start`, or `agent_before_settle` aborts or deadlocks the active run. Per-model thresholds belong in Pi's `compaction.modelOverrides` (`reserveTokens`), not in `pi.registerProvider()` model replacements or lowered `contextWindow` values; see `docs/adr/0008-drop-auto-compact-extension.md`.

## Runtime loop & accounting contracts

- **Normalized `Usage.input`**: across `@earendil-works/pi-ai` provider adapters, `usage.input` already excludes `cacheRead` and `cacheWrite` (`totalTokens = input + output + cacheRead + cacheWrite`). Non-cached token accounting is `input + cacheWrite + output`; never subtract `cacheRead` from `input`.
- **`turn_end` precedes auto-retry and overflow compaction**: `turn_end` with `outcome: "error"` fires before `_handlePostAgentRun` performs built-in retry or context-overflow compaction. Defer terminal/paused error state transitions to `agent_before_settle` (`outcome: "error"`) so recovered retries do not halt long-running extensions.
- **`before_agent_start` runs once per `_startRun()`**: `agent_before_settle` returning `{ continue: true }` calls `agent.continue()` without re-firing `before_agent_start`. Extensions that mutate state mid-run or rely on `continue: true` loops must also carry updated context in continuation messages rather than relying solely on `before_agent_start` sections.
- **Print/JSON mode exits when a slash command returns**: `runPrintMode` (`-p` / `--mode json`) disposes the runtime immediately after `session.prompt()` resolves, whereas `pi.sendMessage(..., { triggerTurn: true })` is fire-and-forget. When a slash command triggers an idle turn in `"print"` or `"json"` mode, `await ctx.waitForIdle()` before returning.
- **Blocking UI prompts keep `ctx.isIdle() === true`**: while `ctx.ui.select` / `confirm` / `input` / `editor` / `custom` is awaiting input, `ctx.isIdle()` stays `true` and `ctx.hasPendingMessages()` stays `false`. Background timers and idle schedulers must ref-count `ui_prompt_start` / `ui_prompt_end` so they never dispatch a turn behind an open dialog.
- **RPC `ctx.ui.setStatus` does not deduplicate**: every call emits a new `extension_ui_request` line on stdout. Periodic status updates must cache the last string and call `setStatus` only when the text changes.
- **Forked sessions copy parent custom entries (`--fork` uses `reason: "startup"`)**: both in-process `/fork` and CLI `pi --fork` copy the parent branch's `custom` entries into a new session with a new `sessionId`, and CLI `--fork` emits `session_start` with `reason: "startup"` rather than `"fork"`. Session-bound persisted state that must not carry into forks must record `sessionId` and ignore entries from other sessions.
