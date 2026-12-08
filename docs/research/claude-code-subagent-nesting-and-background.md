# Claude Code subagents: nesting and background commands

- Status: research note (facts only, no decision)
- Date: 2026-12-08
- Scope: whether a Claude Code subagent can spawn its own subagents, whether it can run background shell commands and who can see or stop them, how a subagent's tool access is declared, and the other subagent behaviours that matter when comparing harnesses.
- Method: primary sources only — Claude Code's official docs (fetched as Markdown from `code.claude.com`, which serves every page at `<page>.md`), the `anthropics/claude-code` CHANGELOG (head version **2.1.339** at fetch time), and `anthropics/claude-code` GitHub issues read with `gh` (maintainer replies quoted with dates). Everything was fetched on 2026-12-08. `platform.claude.com` is blocked from this network region ("App unavailable in region"), so the Agent SDK pages were read from the `code.claude.com/docs/en/agent-sdk/…` mirror.

Terms follow `GLOSSARY.md`: a **Subagent Task** is a child session delegated by a parent; a **Steer Message** redirects a running child; an **Async Run** is a background **Subagent Task** published for external hosts.

Version context: every DOCUMENTED claim below belongs to the docs as published on 2026-12-08 and to CHANGELOG entries up to **2.1.339**. Claude Code changes subagent behaviour often (see the 2.1.172 → 2.1.217 → 2.1.219 sequence in section 1), so each fact carries its version where one exists.

## Answer in brief

- **DOCUMENTED — Yes, subagents nest.** "By default, a subagent can spawn subagents of its own, up to three layers below the main conversation. At the depth limit, Claude Code withholds the `Agent` tool from every subagent except a fork" (https://code.claude.com/docs/en/sub-agents#let-subagents-spawn-their-own-subagents). The limit is `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` (default 3, `1` turns nesting off).
- **DOCUMENTED — "Subagents cannot spawn subagents" is not a current statement, and never was a permanent one.** Nesting arrived in v2.1.172 (5 levels), was switched **off by default** in v2.1.217–v2.1.218, and was restored to a default of 3 in v2.1.219 (CHANGELOG; maintainer confirmation in issue #80083).
- **DOCUMENTED — The Agent tool is the nesting primitive, and it is a normal inheritable tool.** "In a subagent definition, listing `Agent` in `tools` lets that subagent spawn subagents of its own while the depth limit allows it"; omitting `Agent` stops that subagent from spawning at all (sub-agents#restrict-which-subagents-can-be-spawned). The tool was named `Task` before v2.1.63 and `Task(...)` still works as an alias.
- **DOCUMENTED — A subagent can background shell commands.** `run_in_background: true` on Bash/PowerShell works inside a subagent; a background subagent keeps `Bash`, `PowerShell`, `Monitor` and `TaskStop` (sub-agents#available-tools), and "A background subagent can leave a background Bash or PowerShell command running past the end of its turn" (sub-agents#tools-permissions-and-results-of-background-subagents).
- **DOCUMENTED — What happens to those shells depends on whether the subagent is foreground or background.** "A command that a foreground subagent started stops when that subagent's run ends, whether it finished, failed, or was interrupted. A command that the main conversation or a background subagent started keeps running after a final response" (https://code.claude.com/docs/en/tools-reference#when-a-background-command-stops).
- **DOCUMENTED + REPORTED — The parent can stop a subagent's *agents* but not reliably its *shells*.** TaskStop "also accepts … a named background agent by agent ID or name" and its error "lists the running background agents … including agents that another agent spawned" (tools-reference; CHANGELOG 2.1.203). A Claude Code team member wrote on 2026-11-24: "Claude should be able to find and stop agents started by its subagents as of 2.1.203. That doesn't cover shell commands a finished subagent left running." (issue #74133). Several open issues report orphaned subagent shells (REPORTED).
- **DOCUMENTED — There is no BashOutput / KillShell / KillBash tool in current Claude Code.** The current surface is `run_in_background` + `Read` on the output file + `/tasks` + `TaskStop`. `BashOutputTool` existed and was removed in v2.0.64 ("Unshipped AgentOutputTool and BashOutputTool, in favor of a new unified TaskOutputTool"); `TaskOutput` was deprecated in 2.1.83 and **removed in 2.1.277**. `KillShell`/`KillBash` appear nowhere in the CHANGELOG (UNKNOWN whether they ever existed under those names).
- **DOCUMENTED — Tool scoping is per-subagent frontmatter plus two harness filters.** `tools` / `disallowedTools` in the agent's frontmatter (`disallowedTools` applied first), MCP tools inherited from the main conversation, and a background-run filter that "removes most" built-in tools "whether inherited or listed in the `tools` field". Backgrounding is a *parameter* of Bash, not a separate tool, so it cannot be denied per subagent while keeping Bash — only globally, with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`.

## 1. Nesting

### 1.1 Can a subagent spawn subagents?

**DOCUMENTED.** https://code.claude.com/docs/en/sub-agents#let-subagents-spawn-their-own-subagents (accessed 2026-12-08):

> By default, a subagent can spawn subagents of its own, up to three layers below the main conversation. At the depth limit, Claude Code withholds the `Agent` tool from every subagent except a fork, so a subagent at the limit does its delegated work itself and returns one summary. A fork at the limit keeps `Agent` in its inherited tool list, but the tool returns an error instead of spawning.

> To change the limit, set CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH to the number of subagent layers you want below your main conversation. … Set `1` to turn nesting off.

**DOCUMENTED** (https://code.claude.com/docs/en/env-vars): `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` — "Number of subagent layers allowed below the main conversation (default: 3) … In v2.1.217 through v2.1.218, the default was 1, so a subagent couldn't spawn its own unless you raised the limit; v2.1.219 raised the default to 3. Accepts a positive whole number in plain digits; anything else is ignored, so the limit can be adjusted but not removed. Requires Claude Code v2.1.217 or later."

**DOCUMENTED** (Agent SDK, https://code.claude.com/docs/en/agent-sdk/subagents#cap-subagent-depth-concurrency-and-spend): "a subagent can spawn subagents of its own, so one prompt can grow into a tree of agents", capped by depth (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` passed through the SDK `env` option), concurrency and `maxBudgetUsd`.

### 1.2 Is the Task/Agent tool available inside a subagent?

**DOCUMENTED.** Yes, unless the subagent is at the depth limit or the definition withholds it:

- sub-agents#available-tools — the first filter removes `Agent` "when the subagent is at the depth limit; in a fork the tool stays listed but returns an error instead of spawning".
- sub-agents#restrict-which-subagents-can-be-spawned — "In a subagent definition, listing `Agent` in `tools` lets that subagent spawn subagents of its own while the depth limit allows it, but any type list inside the parentheses is ignored." … "If you omit `Agent` from the `tools` list entirely, the agent can't spawn any subagents with the Agent tool."
- Naming: "In version 2.1.63, the Task tool was renamed to Agent. Existing `Task(...)` references in settings and agent definitions still work as aliases." In the SDK stream the tool "appears as `"Agent"` in `tool_use` blocks but as `"Task"` in the `system:init` tools list. Before Claude Code v2.1.63, `tool_use` blocks also named it `"Task"`" (agent-sdk/subagents#invoke-subagents).
- **DOCUMENTED** — background subagents are not stripped of `Agent` by the background filter: "The second filter applies to subagents running in the background. `Agent` and `ExitPlanMode` follow the first filter's conditions wherever the subagent runs." (sub-agents#available-tools). So the background keep-list simply does not enumerate `Agent`; depth, not backgrounding, decides.

### 1.3 Version history of the depth limit (CHANGELOG, verbatim)

- **2.1.172** — "Sub-agents can now spawn their own sub-agents (up to 5 levels deep)".
- **2.1.181** — "Fixed foreground subagents spawning unbounded nested chains; they now respect the same 5-level depth limit as background subagents".
- **2.1.187** — "Fixed subagent depth tracking: resumed subagents now restore their original spawn depth, and forked subagents now count toward the depth cap".
- **2.1.212** — "Added a per-session cap on subagent spawns (default 200, override with CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION) to stop runaway delegation loops; `/clear` resets the budget".
- **2.1.217** — "Changed subagents to no longer spawn nested subagents by default; set CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH to allow deeper nesting".
- **2.1.219** — "Subagents can now spawn nested subagents up to depth 3 by default (was 1); set CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1 to disable nesting".
- **2.1.224** — "Removed the 200-subagent-per-session spawn cap; long-running sessions no longer refuse new agents (concurrency and depth limits still apply)".
- **2.1.219** — "Added nested subagent forwarding in stream-json: subagents spawned at depth-2+ now appear when `--forward-subagent-text` is set, keyed by their spawning Agent `tool_use` id".
- **2.1.259** — "Improved nested background subagent results to be saved in the parent subagent's transcript, so resumed subagents keep them and shared transcripts show the delivery".
- **2.1.302** — "a subagent's own Agent calls in `claude -p`, the Agent SDK, the desktop app and VS Code now run in the foreground by default".
- **2.1.33** — "Added support for restricting which sub-agents can be spawned via `Task(agent_type)` syntax in agent "tools" frontmatter"; **2.1.186** — "Fixed `Agent(type)` deny rules and `Agent(x,y)` allowed-types restrictions not being enforced for named subagent spawns".

**REPORTED (maintainer).** Issue #80083 (opened 2026-07-22, closed 2026-08-16), where the reporter quoted the then-current docs — "As of Claude Code v2.1.172, a subagent can spawn its own subagents" / "A subagent at depth five doesn't receive the Agent tool and can't spawn further. The limit is fixed and not configurable." — was answered by `bcherny` (COLLABORATOR) on 2026-08-16: "the section has been rewritten … now documents `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, how depth is counted, how to turn nesting off, and the version history (nesting on by default up to five layers through v2.1.216, default of one in v2.1.217–v2.1.218, default of three from v2.1.219)."

**REPORTED (maintainer).** Issue #84974 ("`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` does not disable nesting on 2.1.225"), answered by `bcherny` on 2026-08-17 after testing 2.1.227 and 2.1.233: "the level-1 subagent had no `Agent` tool, and its attempted call failed with `No such tool available: Agent`. So on 2.1.233 the setting works as documented".

### 1.4 Who waits for a nested subagent

**DOCUMENTED** (sub-agents#let-subagents-spawn-their-own-subagents):

> By default the spawning subagent waits for each nested subagent's report:
> * **Interactive terminal session**: only the top-level subagent's summary returns to you, because a subagent that launches background subagents waits for their results before it finishes.
> * **`claude -p` and the Agent SDK**: the spawning subagent waits only for a foreground nested subagent. A background nested subagent reports to your main conversation if it outlasts the spawning subagent.

**DOCUMENTED** — the terminal shows the tree: "Claude Code shows nested subagents as a tree in the subagent panel below the prompt input and marks each row that still has descendants in the panel with a `(+N)` count of them."

**REPORTED** — routing of nested completion notifications has been a recurring bug class, and the maintainer answers are older than the current docs: on #75043 `bcherny` wrote on 2026-08-17 "**Notification routing (your failure 2): confirmed, still reproduces on 2.1.233.** A background child's completion notification is delivered to the top-level conversation, not the orchestrator that spawned it, and the orchestrator is not auto-resumed". Related open issues: #86963 (2026-08-15), #81438 (2026-07-26), #108513 (2026-11-09), #111841 (2026-11-23), #111951 (2026-11-24); closed: #86485, #90463, #79934, #69824.

### 1.5 Concurrency and per-session caps

**DOCUMENTED** (sub-agents#concurrent-subagent-limit): "By default, at least 20 subagents can run at once in a session. At the limit, spawning another with the Agent tool fails with `Concurrent subagent limit reached`, and the error tells Claude not to retry." … "There's no limit on the total number of subagents Claude can spawn over a session." A `/subtask` fork "takes a slot while it runs and is never blocked by the limit"; "Resuming a subagent that already finished takes a fresh slot without checking the limit". `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` "can adjust the cap but can't disable it" (env-vars); "Sessions with ultracode active are exempt from the limit". `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` is "Removed in v2.1.224 and now a no-op".

### 1.6 Nesting caveats found in issues (REPORTED)

- **#90038** (opened 2026-08-27, closed as stale 2026-10-26, **no maintainer reply**): the reporter read the 2.1.247 binary and found the depth resolved as env var → remote GrowthBook flag `tengu_hazel_trellis` → hardcoded `3`, i.e. "the effective value can change without a release". Treat as unconfirmed.
- **#92259** (2026-09-05, closed as stale 2026-11-23, no maintainer reply): `tools: Agent(inner)` inside a subagent definition does not restrict which types that subagent may spawn — now **DOCUMENTED** as intended behaviour ("any type list inside the parentheses is ignored").
- **#80036** (2026-07-22, closed as stale 2026-11-11): reported that a fresh `general-purpose`/`claude` subagent came back with no Agent tool at all; the reporter later withdrew the conclusion (2026-08-25).
- Runaway recursion / fan-out reports: #68110, #68619, #69578, #72732 (closed), #73829 (closed), #74035 (closed, OOM), #113510. The 2.1.212 per-session cap and 2.1.217/2.1.219 depth defaults are the responses.
- **#95138** (open, 2026-09-17): "Stopping a background agent does not stop the agents it spawned, and neither the stop result nor the task-notification mentions them".
- Forks: "A fork can't spawn further forks." (sub-agents#fork-the-current-conversation).

## 2. Background commands

### 2.1 Can a subagent run a command in the background?

**DOCUMENTED.** https://code.claude.com/docs/en/tools-reference#background-commands:

> For long-running processes such as dev servers or watch builds, Claude can set `run_in_background: true` to start the command as a background task and continue working while it runs. List and stop background tasks with `/tasks`. After you stop one there, or from a connected client such as the desktop app, Claude moves on instead of waiting for it. If a subagent started the command, it's that subagent that moves on.

**DOCUMENTED** — the tools a background subagent keeps include the shell tools (sub-agents#available-tools): `Bash`, `PowerShell`, `Monitor`, `TaskStop` (plus `Read`, `Grep`, `Glob`, `LSP`, `Edit`, `Write`, `NotebookEdit`, `WebFetch`, `WebSearch`, `TodoWrite`, `Skill`, `ToolSearch`, `EnterWorktree`, `ExitWorktree`, `SendMessage`, `Artifact`, `ListPlugins`, `ListSkills`, `SearchPlugins`, `SearchSkills`, `REPL`, every MCP tool, and `SubagentHandback`).

**DOCUMENTED** — global kill switch (https://code.claude.com/docs/en/env-vars): `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` — "Set to `1` to remove the `run_in_background` parameter from the Bash, PowerShell, and subagent tools and to turn off the Ctrl+B shortcut and background runs of forked skills. Claude Code then also stops moving subagents, long MCP tool calls, and timed-out shell commands to the background automatically. MCP tasks and the Monitor tool still run in the background."

**Ctrl+B.** **DOCUMENTED** (https://code.claude.com/docs/en/interactive-mode#how-backgrounding-works): "Press `Ctrl+B` to move a regular Bash tool invocation to the background. Tmux users must press `Ctrl+B` twice due to tmux's prefix key." The page does not say whether Ctrl+B applies to a command a subagent started. **REPORTED**: #109120 (open, 2026-11-11) — "`backgroundTasks(toolUseId)` and Ctrl+B can't move a `context: fork` skill's subagent".

### 2.2 BashOutput / KillShell / KillBash

**DOCUMENTED** — none of these names exist in the current tool surface. `tools-reference.md`'s tool table has `Bash`, `PowerShell`, `Monitor`, `TaskStop`, `Agent`, and no `BashOutput`/`KillShell`/`KillBash`; a grep of `sub-agents.md`, `tools-reference.md` and `interactive-mode.md` returns zero hits for all three names.

**DOCUMENTED** — the history, from the CHANGELOG:

- **2.0.64** — "Unshipped AgentOutputTool and BashOutputTool, in favor of a new unified TaskOutputTool".
- **2.1.83** — "Deprecated `TaskOutput` tool in favor of using `Read` on the background task's output file path".
- **2.1.277** — "Removed the deprecated TaskOutput tool; Claude reads a background task's output file with Read instead, and the `taskOutputMaxChars` setting and `TASK_MAX_OUTPUT_LENGTH` no longer have any effect".
- **2.1.261** — "Added `bashOutputMaxChars` and `taskOutputMaxChars` settings …" (inline output cap, superseded for tasks by 2.1.277).
- **TaskStop** (tools-reference): "Stops a running background task by ID. It also accepts an agent-team teammate or a named background agent by agent ID or name. When no task matches the ID, the error lists the running background agents by ID and description, including agents that another agent spawned."

**UNKNOWN** — `KillShell` and `KillBash` never appear in the CHANGELOG (case-insensitive grep over all 454 version blocks, 0.2.21 … 2.1.339). Whether Claude Code ever shipped tools under those names is not established by the sources read; `TaskStop` is the current stop primitive.

### 2.3 Are a subagent's background shells visible/manageable from the parent?

**DOCUMENTED** — agents, yes: CHANGELOG **2.1.203** — "Fixed `TaskStop` and `TaskOutput` failing to find background agents spawned by another agent — errors now list running agents by id and description"; **2.1.326** — "Fixed the agent rows under the prompt showing an agent as busy after its turn ended: the row now says what it is waiting on, and `/tasks` names the subagent behind each background command"; **2.1.319** — "Fixed `/clear` killing running commands of background agents, teammates and workflows that keep running".

**REPORTED (maintainer)** — issue #74133 ("Orphaned background sub-agents spawned by another agent are invisible/uncontrollable from the main loop", opened 2026-07-04, still open), comment by `franklee-ant` (COLLABORATOR) on **2026-11-24**: "Hey I'm with the Claude Code team. Claude should be able to find and stop agents started by its subagents as of 2.1.203. That doesn't cover shell commands a finished subagent left running. If it still says it can't find an agent, let me know."

**REPORTED (maintainer)** — issue #73829 (closed 2026-08-17), `bcherny`: "I retried this on 2.1.233 (Linux): a background agent spawned its own nested background agent, the intermediate agent finished, and the top-level session could still find and stop the grandchild via `TaskStop` — no `No task found with ID`."

**REPORTED** — shell attribution in the UI has been a feature request: #105514 (open, stale, 2026-10-27) — "The Background tasks list and the Shell details screen don't say which agent started a background shell … Today the only way to find out is to search each agent's transcript for the tool call that started the shell." #108592 (open) asks for a read-only built-in listing everything the session still has running.

### 2.4 What happens to a subagent's background shells when it finishes?

**DOCUMENTED** (tools-reference#when-a-background-command-stops):

> A command that a foreground subagent started stops when that subagent's run ends, whether it finished, failed, or was interrupted. A command that the main conversation or a background subagent started keeps running after a final response, until it exits, is stopped, or reaches its time limit.

> When you run Claude Code in non-interactive mode with the `-p` flag, it can wait after the result for a command that the main conversation started. When that `-p` run exits, Claude Code stops the commands that a background subagent started.

**DOCUMENTED** (sub-agents#tools-permissions-and-results-of-background-subagents): "A background subagent can leave a background Bash or PowerShell command running past the end of its turn. When that command ends, Claude Code sends the subagent a notification."

**DOCUMENTED** (interactive-mode#how-backgrounding-works): "Background tasks are automatically cleaned up when Claude Code exits. On macOS and Linux, when you stop a background task from `/tasks` or Claude Code stops it at exit, processes that detached from the task's shell, such as ones started under `setsid` or `timeout`, stop too"; "Background tasks are automatically terminated if output exceeds 5GB"; "A background command that a foreground subagent started ends when that subagent's run ends".

**DOCUMENTED** — time limits (tools-reference#time-limit-for-background-commands): "A command that Claude starts in the background gets 30 minutes, or the `timeout` Claude passes with `run_in_background`, up to a maximum of 2 hours"; a command moved to the background gets 30 minutes from the move; in a `-p` run whose prompt is passed as text "both defaults are 10 minutes instead of 30". "A local session you work in from a terminal, the desktop app, or the VS Code extension has no time limit on background commands." "The time limit requires Claude Code v2.1.285 or later. Before v2.1.288, it applied in every session." Stop notice: `Background command "<description>" was stopped after reaching its background time limit`.

**DOCUMENTED** — auto-backgrounding: "In an interactive session, a background subagent's command can move after 3 minutes, before its timeout" (tools-reference#foreground-commands-that-move-to-the-background); CHANGELOG **2.1.318** — "Changed background subagents to move a shell command to the background after 3 minutes on all providers, so the prompt cache doesn't expire while it runs"; `CLAUDE_AUTO_BACKGROUND_TASKS=1` — "a subagent moves to the background after running for approximately two minutes" (env-vars).

**DOCUMENTED** — headless exit (https://code.claude.com/docs/en/headless#background-tasks-at-exit): "After Claude finishes its turn and stdin has closed, a `claude -p` run can stay open to wait for background work that Claude started." … "Unless a background command that the main conversation started is still running, Claude Code stops whatever is still running after 10 minutes of continuous idle waiting by default and drops its partial result." (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` overrides.) "**Background subagents and workflows**: the run stays open until each one finishes or the 10-minute cap ends the wait." Bare mode (`--bare`): "**Background tasks**: Claude can't run background commands or background subagents".

**REPORTED** — orphaned shells are a live complaint class, all still open unless noted: #93889 (2026-09-12, "Subagents' background Bash tasks outlive the subagent; orphaned polling loops run for an hour with no way for the parent to stop them"), #111646 (2026-11-22, "Processes started by subagents and Workflow stage agents outlive them on TaskStop, return and session archive"), #103658 (2026-10-20, workflow stop leaves subagent shells running), #109754 (2026-11-14, interactive sessions never stop commands moved to the background by background subagents), #108551 (2026-11-09, subagent exit orphans its process tree), #101012 (Windows: TaskStop leaves Git Bash children), #95242, #92593. Fixed-in-changelog counterparts: **2.1.73** "Fixed background bash processes spawned by subagents not being cleaned up when the agent exits"; **2.1.144** "Fixed background Bash tasks spawned by subagents staying "Running" in SDK task panels after the process exits"; **2.1.243** "Fixed background subagents not waking when their last background Bash task completes"; **2.1.257** "Fixed stopping a background subagent leaving its monitors running"; **2.1.337** "Fixed background subagents that had stopped to wait on a Monitor watch not waking in the terminal when the watch ended".

**DOCUMENTED** — hooks see them: CHANGELOG **2.1.145** — "Stop and SubagentStop hook input now includes `background_tasks` and `session_crons` fields"; **2.1.145** also added `agent_id` / `parent_agent_id` OTEL attributes so "background subagent spans nest under the dispatching Agent tool span".

## 3. Tool scoping

### 3.1 How a subagent's tools are declared

**DOCUMENTED** (sub-agents#frontmatter-reference and #available-tools):

- `tools` — "Tools the subagent can use, as a comma-separated string such as `Read, Grep, Bash` or a YAML list. Inherits every tool available to subagents if omitted. If no entry in the list resolves to a tool, the subagent usually fails to launch with an error naming the entries."
- `disallowedTools` — "Tools to deny, removed from inherited or specified list. Same format as `tools`. An entry with a specifier, such as `Bash(git push *)`, still removes the whole tool".
- Resolution order: "If both are set, `disallowedTools` is applied first, then `tools` is resolved against the remaining pool. A tool listed in both is removed."
- Default set: "Subagents inherit the built-in tools and MCP tools available in the main conversation, narrowed by two filters. The first removes a short list of tools from every subagent. The second reduces the built-in tool set for subagents that run in the background, which is the default." Forks "skip both filters and receive their parent conversation's exact tool pool."
- First filter (always removed, even if listed in `tools`): `Agent` (at the depth limit), `AskUserQuestion`, `EndConversation`, `EnterPlanMode`, `ExitPlanMode` (unless `permissionMode: plan`), `propose_skills`, `ScheduleWakeup`, `WaitForMcpServers`, `Workflow`.
- Background filter: "Don't rely on other built-in tools in a background subagent: Claude Code removes most of them, whether inherited or listed in the `tools` field." `ListAgents` "a foreground subagent inherits it in sessions where cross-session messaging is enabled, and a background subagent doesn't keep it". "Before v2.1.280, background subagents couldn't use `LSP`."
- MCP granularity: `tools: mcp__github__*` (whole server), `disallowedTools: mcp__github` or `mcp__github__*` (one server), `disallowedTools: mcp__*` (every MCP tool).
- Command-level denial: "A `disallowedTools` entry with a specifier, such as `Bash(git push *)`, still removes the whole tool from the subagent, not only the matching commands. To keep Bash and block specific commands, add a Bash deny rule … to `permissions.deny` in your settings. The rule applies to the main conversation and to subagents."
- Agent tool behaviour (tools-reference#agent-tool-behavior): "**Neither field set**: the subagent inherits every tool available to subagents. **`tools` only**: the subagent gets the listed tools. With `memory` enabled, it also gets Read, Write, and Edit. **`disallowedTools` only**: the subagent can't use the listed tools. **Both set**: `disallowedTools` takes precedence." … "In every case, the resolved set is limited to the tools available to subagents: a tool that isn't available to subagents is never granted, even when listed in `tools`." … "Launching the subagent doesn't itself prompt for permission. Claude Code checks the subagent's own tool calls against your permission rules as it runs."
- SDK equivalent (agent-sdk/subagents#agentdefinition-configuration): `AgentDefinition.tools` — "Array of tool names available to this agent; listing one doesn't pre-approve it. If omitted, inherits every tool available to subagents"; `disallowedTools` accepts `mcp__server` / `mcp__server__*` / `mcp__*`.

### 3.2 Can the Task/Agent tool be granted or denied per subagent?

**DOCUMENTED** — yes, three ways:

- Per definition: list `Agent` in `tools` (allowed while depth allows) or omit it / add it to `disallowedTools` ("To keep one subagent from spawning while nesting is on, such as a reviewer that should stay read-only, omit `Agent` from its `tools` list or add it to `disallowedTools`").
- Session-wide deny: `permissions.deny: ["Agent(Explore)", "Agent(my-custom-agent)"]`, or `Agent` to stop all Agent-tool spawning; `claude --disallowedTools "Agent(Explore)"`; `CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS=1` (v2.1.198+); `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1` in `-p`/SDK.
- Type allowlists are **not** per-subagent: "The `Agent(agent_type)` allowlist syntax applies only to an agent running as the main thread with `claude --agent`" (see also issue #92259).

### 3.3 Can background bash be granted or denied per subagent?

**DOCUMENTED** — the tool (`Bash` / `PowerShell`) can, the backgrounding cannot:

- `Bash` is grantable/deniable per subagent like any tool; background subagents keep it by default.
- `run_in_background` is a **parameter** of Bash/PowerShell (and of the subagent tools), not a tool, so there is no per-subagent "no backgrounding" switch in the docs read. The only documented switch is global: `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` "remove[s] the `run_in_background` parameter from the Bash, PowerShell, and subagent tools and … turn[s] off the Ctrl+B shortcut".
- **UNKNOWN** — no per-subagent or per-agent setting for backgrounding (analogous to `background: true` for the subagent itself) was found in `sub-agents.md`, `settings-reference` (not read in full), `env-vars.md` or the SDK subagents page.

### 3.4 Other tool-scoping facts

**DOCUMENTED** — `mcpServers` frontmatter: inline servers are "connected when the subagent starts … disconnected when the last agent using them finishes"; by-name references "share the parent session's connection"; plugin subagents ignore `hooks`, `mcpServers` and `permissionMode`; managed MCP policies apply to every subagent; `--strict-mcp-config` does not filter inline `--agents` / SDK `agents` servers (CHANGELOG 2.1.153 fixed the opposite behaviour).

**DOCUMENTED** — built-ins: Explore and Plan "includes Bash and MCP tools; excludes Edit, Write, and NotebookEdit"; General-purpose has "every tool available to subagents"; `claude` is the catch-all and the default agent for a dispatched background session; `statusline-setup` (Sonnet), `claude-code-guide` (Haiku), `web-fetch` (Haiku). Agent-team teammates additionally keep `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`, `CronCreate`, `CronDelete`, `CronList`.

**REPORTED** — the tool descriptions a subagent sees can name tools it does not have: #111700 (open, 2026-11-22) — "Subagents (general-purpose, and custom agents with Bash in their tools) don't get Monitor or TaskStop, so they follow the instruction and fail: `Error: No such tool available: Monitor`", measured at 84 failures across ~3 000 transcripts. #112092 (open) asks for the Task tools in background subagents. #30280 (open since 2026-03-03) reports subagents not reliably inheriting MCP tools.

## 4. Other behaviour relevant to comparing harnesses

- **Context isolation (DOCUMENTED).** "Each subagent starts with a fresh, isolated context window. It doesn't see your conversation history, the skills you've already invoked, or the files Claude has already read." What it does get: its own system prompt, the Agent tool's prompt string, the CLAUDE.md hierarchy, a git-status snapshot, preloaded skills listed in `skills`, and a "Sibling roster" system reminder when its tools include `SendMessage`. Explore/Plan/web-fetch skip CLAUDE.md and git status. Never inherited: output style, main-conversation auto memory, and the parent's context-window size ("a subagent's context window is sized by its own model"). SDK table (agent-sdk/subagents#what-subagents-inherit) adds: "A subagent also inherits the main session's extended thinking configuration."
- **Forks (DOCUMENTED).** "A fork is a subagent that inherits the entire conversation so far instead of starting fresh" — same system prompt, tools, model and history, sharing the parent's prompt cache; forks skip both tool filters; "A fork can't spawn further forks"; fork mode is on by default (interactive terminal from v2.1.232, everywhere from v2.1.302), `CLAUDE_CODE_FORK_SUBAGENT=0` turns it off, `"Agent(fork)"` denies it.
- **Foreground vs background (DOCUMENTED).** "With nothing configured, a subagent other than `web-fetch` that Claude spawns from your main conversation starts in the background." CHANGELOG 2.1.198: "Subagents now run in the background by default, so Claude keeps working while they run and is notified when they finish (previously a gradual rollout)". Permission prompts from a background subagent surface in the main session (2.1.186). `background: true` frontmatter "keep[s] this subagent in the background even when Claude asks to wait for it". SDK: the Agent tool result carries `status: "async_launched"` and the report "arrives in a later turn"; a blocking call returns `status: "completed"`.
- **Permission modes (DOCUMENTED).** `permissionMode`: `default|acceptEdits|auto|dontAsk|bypassPermissions|plan` (`manual` aliases `default`). The main conversation's mode wins in several cases (bypassPermissions/acceptEdits/auto force the same mode on the subagent; plan mode keeps it in plan mode). CHANGELOG 2.1.212: "Deprecated the Task tool's `mode` parameter (now ignored); subagents inherit the parent session's permission mode by default". REPORTED open bugs: #83421, #108380, #111614 (bypassPermissions not propagating / still prompting).
- **Resume and steering (DOCUMENTED).** "Each subagent invocation creates a new instance rather than continuing an earlier one." "Resumed subagents retain their full conversation history, including all previous tool calls, results, and reasoning." Resume is `SendMessage` to an agent ID or name (CHANGELOG 2.1.77 removed the Agent tool's `resume` parameter); "A subagent treats messages from the agent that launched it as normal task direction, including mid-task course corrections … A message from an agent doesn't count as your approval for a pending permission prompt." A subagent stopped by the user (`x` in `/tasks`, SDK `stop_task`) does not auto-resume. SDK: the Agent tool result carries `agentId: <id>`; resume by passing `resume: sessionId` to a second `query()`; transcripts live at `~/.claude/projects/{project}/{sessionId}/subagents/agent-{agentId}.jsonl`, retained `cleanupPeriodDays` (30 days default), unaffected by main-conversation compaction, surviving session restart.
- **Model and effort per subagent (DOCUMENTED).** `model` frontmatter (`sonnet|opus|haiku|fable|full id|inherit`); a nested subagent defaults to "the model of its parent, the subagent that spawned it"; `CLAUDE_CODE_SUBAGENT_MODEL` / `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`; the Agent tool has `model` (restored in 2.1.72) and `effort` (added in 2.1.292) parameters.
- **Budgets and limits (DOCUMENTED).** `maxTurns` per subagent (partial output, resumable; v2.1.246+), `autoCompactWindow`, `maxBudgetUsd` ("Refuses to spawn more subagents, returning `Budget limit reached`, and stops background subagents that are still running"), stall watchdog `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` (default 600 000 ms).
- **Isolation (DOCUMENTED).** `isolation` frontmatter/Agent-tool parameter (worktree / remote); "When the main conversation itself runs isolated in a worktree, Claude Code applies the same checks to the session and to every subagent it spawns".
- **Output scanning (DOCUMENTED).** Since v2.1.210 Claude Code scans a subagent's final message for control-tag imitation, permission-configuration mentions and turn markers, neutralising some in place and prefixing a `[harness: ...]` marker line.
- **Process model (UNKNOWN).** No page read states whether an Agent-tool subagent runs in the same OS process as its parent. Indirect evidence only: the docs speak of "an in-process teammate" versus "separate-process teammates" (agent teams), and issue #81185 (closed) is titled "Agent teams: separate-process teammates honour a plugin agent's restricted `tools:`". Treat "same process" as unverified.
- **Description budget (DOCUMENTED).** Combined subagent descriptions over 15 000 tokens trigger a startup warning.

## 5. Unverified / not found

- Whether an Agent-tool subagent shares a process with its parent (see above) — searched `sub-agents.md`, `tools-reference.md`, `agent-sdk/subagents.md`, `headless.md`.
- Whether a subagent's background shell is *attributed* to that subagent in the parent's `/tasks` panel: the 2.1.326 changelog entry says `/tasks` "names the subagent behind each background command", but the `/commands` and `/tasks` pages were not read in full, and issue #105514 (open, stale) says attribution was missing in the Background tasks list and Shell details.
- `KillShell` / `KillBash`: zero hits in the CHANGELOG (454 version blocks) and in the three doc pages grepped. Whether those tool names ever existed in Claude Code is UNKNOWN; other harnesses use them.
- A per-subagent switch for backgrounding (the equivalent of `background: true` for commands) was not found; only the global `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`.
- The claim in #90038 that the default spawn depth can be changed by a remote feature flag (`tengu_hazel_trellis`) comes from one reporter's reading of the 2.1.247 binary; no maintainer confirmed or denied it (closed as stale).
- `platform.claude.com` was unreachable from this region, so the Agent SDK subagents page was read from `code.claude.com/docs/en/agent-sdk/subagents.md`; the TypeScript/Python `AgentDefinition` reference pages were not read directly (the field table on the subagents page was).
- The interactive-mode page does not say whether Ctrl+B can background a command started inside a subagent (issue #109120 reports it cannot for a `context: fork` skill's subagent).
- Nested-notification routing: the docs (2026-12-08) say a spawning subagent waits for its nested children, while the newest maintainer test found (2.1.233, 2026-08-17) still showed grandchild notifications going to the top-level session. Which behaviour holds on 2.1.339 was not verified.
- `settings-reference` and `/tasks` / `/commands` pages were not read; permission-rule details beyond `permissions.deny: ["Agent(...)"]` come from the sub-agents page.

## 6. Sources

All accessed 2026-12-08.

- Claude Code docs (Markdown twins of the HTML pages): https://code.claude.com/docs/en/sub-agents.md, https://code.claude.com/docs/en/tools-reference.md, https://code.claude.com/docs/en/interactive-mode.md, https://code.claude.com/docs/en/env-vars.md, https://code.claude.com/docs/en/headless.md, https://code.claude.com/docs/en/agent-sdk/subagents.md.
- CHANGELOG: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md (fetched as `/tmp/cc-changelog.md`, 1 576 483 bytes, 454 version blocks, 0.2.21 … 2.1.339).
- GitHub issues in `anthropics/claude-code` (via `gh`): #80083, #84974, #75043, #74133, #73829, #90038, #92259, #80036, #69824, #95138, #93889, #111646, #103658, #109754, #108551, #101012, #95242, #92593, #105514, #108592, #109120, #111700, #112092, #30280, #83421, #108380, #111614, #86963, #81438, #108513, #111841, #111951, #86485, #90463, #79934, #68110, #68619, #69578, #72732, #74035, #113510, #81185, #74219, #98643.

## 7. How to verify

Docs (each page is also served as Markdown by appending `.md`):

```
curl -s https://code.claude.com/docs/en/sub-agents.md      # nesting, background, tools, forks, resume
curl -s https://code.claude.com/docs/en/tools-reference.md # background commands, TaskStop, Agent tool behavior
curl -s https://code.claude.com/docs/en/interactive-mode.md#how-backgrounding-works
curl -s https://code.claude.com/docs/en/env-vars.md        # CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH et al.
curl -s https://code.claude.com/docs/en/headless.md        # background tasks at exit
curl -s https://code.claude.com/docs/en/agent-sdk/subagents.md
```

CHANGELOG:

```
curl -s https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md -o /tmp/cc-changelog.md
grep -n -i -E "nested sub-?agent|spawn depth|MAX_SUBAGENT_SPAWN_DEPTH" /tmp/cc-changelog.md
grep -n -i -E "background (bash|command|sub-?agent)|run_in_background|TaskStop|TaskOutput" /tmp/cc-changelog.md
grep -n -i -E "killshell|killbash|bashoutput" /tmp/cc-changelog.md   # expect: only the 2.0.64 BashOutputTool line
```

Issues (maintainer replies are the ones with `author_association` `MEMBER`/`COLLABORATOR`/`OWNER`):

```
gh issue list -R anthropics/claude-code --search "nested subagent" --state all --limit 25
gh issue list -R anthropics/claude-code --search "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH" --state all
gh issue list -R anthropics/claude-code --search "subagent background bash" --state all --limit 25
gh issue view 74133 -R anthropics/claude-code --json title,state,createdAt,closedAt,body,comments
gh api repos/anthropics/claude-code/issues/74133/comments --jq '.[] | select(.author_association!="NONE")'
gh issue view 80083 -R anthropics/claude-code --json comments   # depth history, maintainer reply
gh issue view 84974 -R anthropics/claude-code --json comments   # depth=1 verification on 2.1.233
gh issue view 75043 -R anthropics/claude-code --json comments   # nested notification routing
gh issue view 90038 -R anthropics/claude-code --json body       # remote feature flag claim (unconfirmed)
```

Live check on a current build (2.1.339+):

```
CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1 claude   # then ask the main session to spawn a subagent that lists its tools
CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 claude    # run_in_background disappears from Bash/PowerShell/subagent tools
```
