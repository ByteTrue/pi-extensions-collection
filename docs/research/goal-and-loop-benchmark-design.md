# Canonical `goal` and `loop` designs across AI coding-agent harnesses

- Status: research note (facts only, no decision)
- Date: 2026-12-25
- Scope: whether modern AI coding-agent harnesses converge on a single reference template for `goal` (completion-driven autonomous continuation) and `loop` (recurring / interval prompt execution) or treat them as distinct primitives; primary-source mechanics across Claude Code, OpenAI Codex, Geoffrey Huntley's Ralph Wiggum / Ralph Loop, Google Antigravity, Gemini CLI, GitHub Copilot CLI, Grok Build (ex-Cursor docs domain), OpenCode, Goose, and prominent Pi ecosystem packages; side-by-side design dimensions and primary-source evidence of cross-harness influence.
- Method: primary sources only. Official documentation read directly as Markdown or HTML (`code.claude.com/docs/llms.txt` and `code.claude.com/docs/en/*.md`, `learn.chatgpt.com/docs/llms.txt` and `learn.chatgpt.com/docs/*.md`, `developers.openai.com/codex/use-cases/follow-goals.md`, `antigravity.google/docs/commands/*.md` and `migration/claude-code.md`, `docs.github.com/en/copilot/...`, `docs.grok.com/build/...`, `ghuntley.com/ralph/`); first-party source code read directly via GitHub API (`openai/codex`, `anthropics/claude-plugins-official`, `gemini-cli-extensions/ralph`, `google-gemini/gemini-cli`, `anomalyco/opencode`, `aaif-goose/goose`, `snarktank/ralph`, `can1357/oh-my-pi`, `ilovepixelart/pi-code`, `Ladbaby/picc`, `tarnish233/pi-cc-loop`, `fitchmultz/pi-codex-goal`); package metadata from the npm registry search API (`registry.npmjs.org/-/v1/search`). Nothing was installed or executed. Note on HTTP redirects and transient errors: `https://cursor.com/docs` returned `HTTP/1.1 308 Permanent Redirect` to `https://docs.grok.com/build` on 2026-12-25; `raw.githubusercontent.com` intermittently returned HTTP 503 (`Backend.max_conn reached`), so affected repository files were read via `gh api repos/<owner>/<repo>/contents/<path>` instead; `gh api repos/openai/codex/releases?per_page=100` timed out with HTTP 504, so the Codex `/goal` release tag was fetched directly via `repos/openai/codex/releases/tags/rust-v0.128.0`. Everything was fetched on 2026-12-25.

Epistemic labels used throughout:
- **DOCUMENTED** — stated directly in first-party official documentation or release notes.
- **SOURCE** — verified directly in first-party repository source code, prompt templates, or hook scripts.
- **REPORTED** — stated by a third-party/community package README, npm description, or secondary author without independent execution.
- **Searched, nothing found** — searched in the named official docs or source tree without finding a matching built-in feature.

Version context as of 2026-12-25: Claude Code changelog inspected through v2.1.330+ (`/loop` introduced in **v2.1.71**, `/goal` in **v2.1.139**, 30-day `/loop` expiry in **v2.1.330**); `anthropics/claude-plugins-official` `ralph-loop` plugin **v1.0.1**; `openai/codex` `main` (pushed 2026-12-25; `/goal` introduced in **`rust-v0.128.0`**, published 2026-04-30); `google-gemini/gemini-cli` `main` and `gemini-cli-extensions/ralph` (pushed 2026-02-02); `anomalyco/opencode` `main` (pushed 2026-12-25); `aaif-goose/goose` `main` (pushed 2026-12-24); `snarktank/ralph` (pushed 2026-02-02).

## Answer in brief

- **DOCUMENTED / SOURCE — `goal` and `loop` are two distinct, standardized primitives across major 2026 coding-agent harnesses, alongside a third layer of out-of-session persistent automations.** Claude Code (`code.claude.com/docs/en/goal.md`, `scheduled-tasks.md`), Google Antigravity (`commands/goal.md`, `commands/schedule.md`, `commands/automation.md`), Grok Build (`docs.grok.com/build/modes-and-commands.md`, `features/background-tasks.md`), and GitHub Copilot CLI (`use-autopilot-mode`, `schedule-prompts`) all separate **condition/completion-driven continuation** (next turn starts immediately when the previous turn ends, until an objective is verified met) from **time/interval-driven scheduling** (next turn starts when a timer, cron expression, or self-paced wakeup fires).
- **DOCUMENTED / SOURCE — For `loop` (in-session recurring prompts), Claude Code's `/loop` is the clear de facto industry template.** Introduced in Claude Code v2.1.71 (`scheduled-tasks.md`), it established the `/loop [interval] <prompt>` syntax, optional omitted interval for model-chosen **self-paced** wakeups (`ScheduleWakeup`), `s`/`m`/`h`/`d` units, cron-backed tools (`CronCreate`/`CronList`/`CronDelete`), idle-only firing with no catch-up, and `--resume` restoration. GitHub Copilot CLI explicitly aliases `/loop` to its `/every` command and implements the same fixed-or-self-paced semantics (`schedule-prompts`); Grok Build exposes `/loop [interval] <prompt>` with fixed or agent-paced intervals (`background-tasks.md`); Google Antigravity's Claude Code migration guide maps `/loop [interval] [prompt]` directly to `/schedule` or `/automation` (`migration/claude-code.md`); and Pi ecosystem packages (`pi-cc-loop`, `picc-loop`, `@maheidem/pi-loop`, `@pi-agents/loop`) explicitly clone Claude Code's `/loop` and cron tools.
- **DOCUMENTED / SOURCE — For `goal` (autonomous completion-driven loops), there is NO single implementation template; instead, the industry converged on the `/goal` slash command backed by two distinct first-party architectures, both descended from Geoffrey Huntley's Ralph Loop (July 2025):**
  1. **Runtime-managed goal state + model-called completion tools (OpenAI Codex benchmark):** Landed in Codex `rust-v0.128.0` (2026-04-30; `codex-rs/ext/goal/`). Goal state is persisted in SQLite (`active`/`paused`/`blocked`/`usage_limited`/`budget_limited`/`complete`), managed via `/goal [edit|pause|resume|clear]` and three model tools (`goals::get_goal`, `goals::create_goal`, `goals::update_goal`). On thread idle, the runtime injects a structured continuation steering prompt with completion-audit and 3-turn blocked-audit rules, tracks token/time budgets in runtime code, and lets the worker model itself call `update_goal(status="complete"|"blocked")`. (On GPT-6.3 Astra, Codex also exposes **Persistent mode** `/persistent`, where the model iterates and rests natively within a turn.)
  2. **Session-scoped Stop hook + separate judge model (Claude Code benchmark):** Landed in Claude Code v2.1.139 (`goal.md`). Implemented as a session-scoped prompt-based `Stop` hook: after every turn with no background work running, a **separate small fast model** (no tool access, reading the transcript) returns one of three verdicts (`Not yet met`, `Met`, `Impossible`) plus a reason. Guarded by a consecutive no-tool block cap (default 8), background-work deferral with exponential-backoff idle check-ins (30m -> 1h -> 2h, capped at 3), and error classification (unrecoverable clears goal; transient retries 3x; rate/usage limit pauses).
  - **Adjacent first-party `/goal` implementations** sit along this spectrum: Google Antigravity's `/goal` uses a goal stop hook with evidence-based self-audit and background-task deferral (`commands/goal.md`); Grok Build's `/goal` uses after-round progress checks, self-audit, and multi-round stall-pause (`modes-and-commands.md`); GitHub Copilot CLI uses **Autopilot mode** (`/autopilot`, `Shift+Tab`, `--max-autopilot-continues`) rather than `/goal` (`use-autopilot-mode`).
  - **Fresh-context outer loop (original Ralph Wiggum lineage):** Geoffrey Huntley's `while :; do cat PROMPT.md | claude-code ; done` (`ghuntley.com/ralph/`) starts a **fresh context window every iteration** and stores all state on disk/git (`fix_plan.md`, `specs/*`, `AGENT.md`, or `prd.json` + `progress.txt` in `snarktank/ralph`). Goose's official Ralph Loop (`aaif-goose/goose`) adds cross-model worker/reviewer fresh sessions, and `gemini-cli-extensions/ralph` achieves fresh context inside a hook via `AfterAgent` returning `"clearContext": true`. By contrast, Anthropic's official `ralph-loop` plugin (`anthropics/claude-plugins-official/plugins/ralph-loop`) runs **in-session** via a `Stop` hook matching `<promise>TEXT</promise>` with `--max-iterations` — a design Huntley explicitly contrasts with his original fresh-context loop on `ghuntley.com/ralph/`.
- **Searched, nothing found — Core Gemini CLI (`google-gemini/gemini-cli`) and OpenCode (`anomalyco/opencode`) do not ship built-in `/goal` or `/loop` slash commands** in their inspected command directories; Gemini CLI delegates Ralph loops to the official org extension `gemini-cli-extensions/ralph`, and OpenCode documents cron execution via GitHub Actions `schedule` triggers.

---

## 1. Taxonomy: three separate concepts in modern harnesses

Across primary vendor documentation, "autonomous looping" has split into three clearly separated concepts. Mixing them was common in 2025 community scripts, but 2026 harnesses separate them explicitly:

| Concept | Canonical names | What triggers the next turn | What ends it | Typical context scope |
|---|---|---|---|---|
| **1. Completion-driven loop (`goal` / Ralph)** | `/goal` (Claude Code, Codex, Antigravity, Grok Build), `/autopilot` (Copilot CLI), `/ralph-loop` (plugin), outer `while` script (Ralph) | Previous turn finishes (immediately, unless deferred for running background work or rate-limit wait) | Goal/condition verified met (by worker tool call, separate judge model, `<promise>` string, or external verifier), judged impossible/blocked, budget/iteration cap hit, or user cancels/pauses | Same session (built-in `/goal`, Claude `ralph-loop` plugin) **or** fresh context per iteration + disk/git state (original Ralph, `snarktank/ralph`, Goose Ralph Loop, `gemini-cli-extensions/ralph`) |
| **2. In-session recurring / timed prompt (`loop` / `schedule`)** | `/loop` (Claude Code, Grok Build; alias in Copilot CLI), `/every` & `/after` (Copilot CLI), `/schedule` (Antigravity), in-chat scheduled task (Codex/ChatGPT) | Wall-clock interval, 5-field cron schedule, one-shot delay, or model-chosen self-paced delay (`ScheduleWakeup`) while session is open and idle | User cancels, one-shot fires once, TTL expires (e.g., 30 days in Claude Code), `MaxIterations` reached (Antigravity), or model declines to reschedule in self-paced mode | Current open session (conversation history persists across firings; restored on `--resume` in Claude Code & Copilot CLI) |
| **3. Persistent out-of-session automation** | Cloud/Desktop Scheduled Tasks (Claude Code, formerly Routines), Scheduled Tasks / Automations (Codex/ChatGPT, Copilot, Grok Build), `/automation` / sidecars (Antigravity), GitHub Actions `schedule` (OpenCode, Claude Code, Copilot) | Cron / RRULE schedule, webhook, API call, or app/GitHub event — **no open interactive session required** | User pauses/deletes automation | Usually fresh session/chat per run (optionally isolated git worktree locally; Antigravity App local automations default to same conversation per automation unless configured fresh) |

Claude Code's `goal.md` states the boundary directly (**DOCUMENTED**):
- `/goal`: next turn starts when the previous turn finishes (or an idle check-in / automatic retry comes due).
- `/loop`: next turn starts when a time interval elapses.
- Stop hook: next turn starts when the previous turn finishes, governed by user-defined script/prompt hooks in settings rather than a session-scoped shortcut.

---

## 2. Primary-source deep dives

### 2.1 Claude Code (Anthropic)

Sources: `code.claude.com/docs/en/goal.md`, `scheduled-tasks.md`, `hooks-guide.md`, `changelog.md`; `anthropics/claude-plugins-official/plugins/ralph-loop/*`.

#### A. Built-in `/goal` (**DOCUMENTED**)

Introduced in **v2.1.139** (`changelog.md`); documented in `goal.md`:

- **Mechanism:** Wrapper around a session-scoped **prompt-based `Stop` hook**. Whenever Claude finishes a turn, Claude Code sends the condition and conversation transcript to the configured **small fast model** (`ANTHROPIC_DEFAULT_HAIKU_MODEL` overrides it globally across small-model tasks). The evaluator has **no tool access** — it judges strictly from what Claude surfaced in the conversation.
- **Verdicts:** Three-way outcome with a short reason:
  - **Not yet met:** Claude starts another turn automatically, receiving the evaluator's reason as guidance.
  - **Met:** Clears the goal and records achievement (or `Goal ended by its own stop rule` if an inline limit clause such as `or stop after 20 turns` triggered).
  - **Impossible:** Clears the goal automatically and records a failed entry with the reason.
- **Command surface:** One active goal per session; setting a new one replaces the active one.
  - `/goal <condition>` — sets condition (documented at up to 4,000 chars in `goal.md`, raised to 8,000 chars in a later `changelog.md` entry) and starts a turn immediately with the condition as directive.
  - `/goal` — prints status: condition, elapsed time, turns evaluated, token spend, and most recent evaluator reason (or summary of last achieved/stopped goal).
  - `/goal clear` (aliases: `stop`, `off`, `reset`, `none`, `cancel`) — clears active goal. `/clear` also removes it.
  - Works in interactive CLI, `-p` non-interactive (`claude -p "/goal ..." --permission-mode auto`), Desktop, Web, and Remote Control.
- **Permissions separation:** `/goal` does not change permission mode; Anthropic documents pairing it with **auto mode** (`--permission-mode auto`) for unattended turns.
- **Stopping, stall, and error controls:**
  - **No-tool block cap:** Underlying Stop hook overrides after **8 consecutive blocks with no tool call in between** (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, `hooks-guide.md`); control returns to the user with the goal still set, resuming evaluation on the next user prompt.
  - **Unrecoverable turn errors clear the goal:** authentication failure (when CLI manages credentials), disk full on token refresh, exhausted credit balance, unrecoverable context overflow after auto-compact, unavailable model.
  - **Transient errors retry; limits pause (v2.1.269+):** network drops / overloaded servers retry automatically up to **3 times** before pausing; rate limits, usage limits, or turn-ending hooks pause the goal (auto-resuming if waiting for usage-limit reset).
  - **Inline limits:** Users bound duration/turns in natural language inside the condition (e.g., `or stop after 20 turns`).
- **Background work deferral & check-ins (v2.1.234 / v2.1.236 / v2.1.239 / v2.1.246):**
  - If a subagent or background shell command is running when a turn ends, evaluation is **skipped**; when the background work finishes, its result triggers a new turn and evaluation runs once no background work remains.
  - If background work keeps the goal waiting for **30 minutes** (`CLAUDE_CODE_GOAL_CHECKIN_MINUTES`, `0` disables check-ins and automatic retries), Claude Code injects a check-in listing running tasks and asking Claude to inspect output and fix/stop stuck ones. Subsequent check-ins back off **30m -> 1h -> every 2h** (capped at 4x initial interval).
  - In interactive sessions, idle check-ins fire autonomously even without a user prompt, capped at **3 idle check-ins per goal** between user prompts.
- **Persistence & observability:** Persists across `--continue`, `--resume`, and the `--resume` picker (v2.1.239+), resetting turn count and timer on resume. Shows `◎ /goal active` indicator, inline transcript verdicts (`Ctrl+O` for reason), and appears in `/tasks` (where `x` stops it). Disabled when `disableAllHooks: true`, `allowManagedHooksOnly`, or untrusted workspace.

#### B. Built-in `/loop` and cron tools (**DOCUMENTED**)

Introduced in **v2.1.71** (`changelog.md`); documented in `scheduled-tasks.md`:

- **Command surface (`/loop`, alias `/proactive`):** Bundled skill with three invocation modes:
  1. **Fixed interval:** `/loop 5m check the deploy` or `/loop check the deploy every 2 hours`. Units: `s`, `m`, `h`, `d`. Cron has 1-minute granularity (`s` rounds up to 1m; non-clean steps like `7m`/`90m` round to nearest clean cron step).
  2. **Self-paced (dynamic interval):** `/loop check whether CI passed...` (interval omitted). After each iteration, Claude chooses the next delay between **1 minute and 1 hour** based on what it observed, prints the delay and reason, and schedules it via the `ScheduleWakeup` tool. Claude can end the loop by calling `ScheduleWakeup` with `stop: true` or by ending a turn without rescheduling (`CLAUDE_CODE_LOOP_KEEPALIVE` adds one 20m fallback wakeup). When the `Monitor` tool is available, Claude may use streaming event monitoring instead of polling.
  3. **Bare `/loop` (or interval only):** Runs a built-in maintenance prompt (unfinished work -> current branch PR/CI/conflicts -> cleanup passes) OR user-supplied `.claude/loop.md` (project, precedence) / `~/.claude/loop.md` (user, re-read every iteration, 25,000-byte truncation cap).
- **Underlying tools:** `CronCreate` (5-field standard vixie-cron expression, prompt, recurring vs one-shot; 8-character job ID; up to **50 scheduled tasks per session**), `CronList` (IDs, schedules, jittered next run times as of v2.1.299+, prompts), `CronDelete` (by ID). Disabled via `CLAUDE_CODE_DISABLE_CRON=1`.
- **Scheduling semantics:**
  - **Idle-only, low priority, no catch-up:** Scheduler ticks every 1 second; due tasks enqueue at low priority and fire **only between turns** when Claude is idle. Missed fires while busy collapse to a single fire when idle.
  - **Jitter & prompt-cache alignment:** Recurring tasks start deterministically late by up to half the interval gap (capped at 30m) to avoid thundering herds — **except `*/5 * * * *` (`/loop 5m`), which fires at 4m45s** so it stays inside the 5-minute prompt-cache TTL. One-shot tasks on `:00` or `:30` fire up to 90s early.
  - **Expiry (TTL):** Recurring tasks auto-expire after **30 days** (raised from 7 days in **v2.1.330**), running once more then deleting themselves.
  - **Stopping:** Self-paced loops cancel on `Esc` (empty prompt) or `Ctrl+C` while idle (double `Ctrl+C` detaches from a background session without cancelling, v2.1.295+). Fixed-interval loops require asking Claude (`CronDelete`) or `/tasks` (`x`).
  - **Persistence & observability:** `CronCreate` tasks restore on `--resume`/`--continue` (excluding expired/past one-shots and `Exit and stop tasks`); `/usage` includes a per-loop breakdown; consecutive no-op wakeups fold to one terminal line; scheduled tasks appear in `/tasks`.
- **Out-of-session siblings:** Cloud scheduled tasks (`/schedule`, formerly `/routines`, min interval 1h, fresh clone, Auto mode default) and Desktop scheduled tasks (local files, min 1m via Claude / 1h via UI).

#### C. Official `ralph-loop` plugin (**SOURCE**)

Repository: `anthropics/claude-plugins-official`, path `plugins/ralph-loop/` (Apache-2.0, `plugin.json` v1.0.1).

- **Commands:** `/ralph-loop "<prompt>" [--max-iterations <n>] [--completion-promise "<text>"]` and `/cancel-ralph`.
- **State file:** `.claude/ralph-loop.local.md` (YAML frontmatter `active`, `iteration`, `session_id`, `max_iterations`, `completion_promise`, `started_at` + Markdown body containing the immutable prompt). Session-isolated via `session_id` check against `HOOK_INPUT.session_id`.
- **Execution mechanism (`hooks/hooks.json` + `hooks/stop-hook.sh`):**
  - Registers a command `Stop` hook.
  - Runs **inside the same Claude Code session** (does **not** clear context).
  - Parses the last 100 assistant JSONL lines from `transcript_path` to extract the final text block.
  - Checks `iteration >= max_iterations` (if `max_iterations > 0`), else checks literal string equality of the first `<promise>(.*?)</promise>` tag (whitespace-normalized via Perl) against `completion_promise`.
  - If not complete: increments `iteration` atomically and emits `{"decision": "block", "reason": "<same PROMPT>", "systemMessage": "🔄 Ralph iteration N | ..."}` to block exit and re-inject the same prompt.
  - README explicitly notes `--completion-promise` is exact single-string match only, so `--max-iterations` is the primary safety mechanism.

---

### 2.2 OpenAI Codex

Sources: `learn.chatgpt.com/docs/long-running-work.md`, `automations.md`, `developer-commands.md`, `developers.openai.com/codex/use-cases/follow-goals.md`; `openai/codex` source tree (`codex-rs/ext/goal/*`, `codex-rs/tools/src/goal_spec.rs`, `codex-rs/state/src/model/thread_goal.rs`, `codex-rs/tui/src/slash_command.rs`, release tag `rust-v0.128.0`).

#### A. Built-in `/goal` (**DOCUMENTED** + **SOURCE**)

Landed in **`rust-v0.128.0`** (published **2026-04-30**, PRs #18073–#18077 and #20082 by `@etraut-openai`: persistence foundation, app-server API, goal model tools, core runtime, TUI UX). Enabled via `[features] goals = true` (`codex features enable goals`).

- **State machine (`codex-rs/state/src/model/thread_goal.rs`):** Persisted per thread in SQLite (`ThreadGoal`):
  - Fields: `thread_id`, `goal_id`, `objective` (non-empty, max 4,000 chars), `status`, `token_budget: Option<i64>`, `tokens_used: i64`, `time_used_seconds: i64`, `created_at`, `updated_at`.
  - Six statuses (`ThreadGoalStatus`): `active`, `paused`, `blocked`, `usage_limited`, `budget_limited`, `complete` (where `budget_limited` and `complete` are terminal: `is_terminal()`).
- **Command surface (`developer-commands.md`, `follow-goals.md`, `slash_command.rs`):**
  - `/goal <objective>` (create), `/goal` (view), `/goal edit` (revise objective — triggers `objective_updated.md` steering item), `/goal pause`, `/goal resume`, `/goal clear`.
  - Available *during* an active task (`DuringTask::Run` in `slash_command.rs`).
- **Model-callable tools (`codex-rs/tools/src/goal_spec.rs`, `codex-rs/ext/goal/src/tool.rs`):**
  - `goals::get_goal` — returns current goal, status, token/time usage, remaining token budget.
  - `goals::create_goal(objective, token_budget?)` — only on explicit user/developer request; fails if an unfinished goal exists.
  - `goals::update_goal(status: "complete" | "blocked" | "paused")` — **no separate judge model**; the worker model itself transitions status under strict prompt-enforced audit rules:
    - `complete`: only after a requirement-by-requirement **Completion audit** against current authoritative state (files, commands, tests, artifacts; "must prove completion, not merely fail to find obvious remaining work").
    - `blocked`: only after the **same blocking condition repeats for at least 3 consecutive goal turns** (and resets to a fresh 3-turn audit if resumed).
    - `paused`: only on explicit user request, never on the agent's own initiative.
    - System-only transitions (`usage_limited`, `budget_limited`, resume) cannot be called by the model.
- **Runtime continuation & lifecycle (`codex-rs/ext/goal/src/extension.rs`, `runtime.rs`, `templates/goals/*.md`):**
  - Implemented as a native runtime extension (`GoalExtension`) subscribing to `on_thread_start`, `on_thread_resume`, `on_thread_idle`, `on_turn_start`, `on_turn_stop`, `on_turn_abort`, `on_turn_error`, `on_token_usage`, `on_tool_finish`.
  - **Continuation trigger:** On `on_thread_idle`, `runtime.continue_if_idle()` checks whether a goal is active and not deferred (`has_thread_goal_continuation_deferral`), then injects `templates/goals/continuation.md` (with budget counters, no-progress classification, verified-wait rules for live handles/processes, fidelity guardrails, completion audit, and 3-turn blocked audit).
  - **Mid-turn budget enforcement:** Accounts token and elapsed-time usage on every `on_tool_finish` and `on_turn_stop` (rolling subagent usage up to `root_accounting_state`). When `token_budget` is hit mid-turn, marks the goal `budget_limited` and injects `templates/goals/budget_limit.md` via `inject_active_turn_steering` telling the model to wrap up cleanly (`budget_limited` takes precedence over `paused`).
  - **Error & empty-response stops:** `ActiveGoalStopReason` stops an active goal on `TurnError` (non-retryable or retries exhausted -> blocks goal), `UsageLimit`, repeated `ExecutionUnavailable`, or repeated `EmptyResponse`.
  - **Plan mode interaction:** `on_turn_start` clears turn-goal tracking during `ModeKind::Plan`.
  - **Subagent interaction:** `on_thread_start` hides goal tools from `SubAgentSource::Review` and attributes subagent accounting back to the parent/root thread's `GoalAccountingState`.

#### B. Persistent mode (`/persistent`) (**DOCUMENTED** + **SOURCE**)

Documented in `learn.chatgpt.com/docs/long-running-work.md`; `SlashCommand::Persistent` present in `codex-rs/tui/src/slash_command.rs`:

- Available in the ChatGPT desktop app (infinity `∞` toggle on GPT-6.3 Astra) and via `/persistent` (on supported models, `/goal` also activates Persistent mode with no separate goal object to manage).
- OpenAI explicitly contrasts it with the original `/goal`: *"The original `/goal` workflow relied on reminders between turns to resume unfinished work. In Persistent mode, Codex can act on feedback about one feature and continue with the rest of the migration in the same turn."*
- Includes a **Resting** state: Codex can keep a task open waiting for new external input (e.g., review comments), consuming zero model tokens while resting, then wake up to check and act.

#### C. Scheduled tasks / Automations (and absence of CLI `/loop`) (**DOCUMENTED** + **SOURCE**)

- **Searched, nothing found (Codex CLI `/loop`):** `codex-rs/tui/src/slash_command.rs` and `developer-commands.md` contain **no `/loop`, `/cron`, or `/schedule` slash command** in Codex CLI. `automations.md` states explicitly under the `cli` tab: *"Codex CLI doesn't provide the Scheduled management interface. Use ChatGPT web or the desktop app to create and manage scheduled tasks."*
- **ChatGPT Desktop App & Web Scheduled Tasks (`automations.md`):**
  - Supports **standalone scheduled tasks** (new chat per run, findings appear in a **Scheduled** inbox; local Git projects can run in the main checkout or an isolated background **worktree**; supports custom schedules and RFC 5545 `RRULE`, e.g. `RRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0`; runs with `approval_policy = "never"` unless disallowed by `requirements.toml`).
  - Supports **in-chat scheduled tasks** ("Schedule a task inside a chat"): minute-based intervals or daily/weekly schedules that return to the **same chat with its existing context** for polling long-running operations, review loops, or skill-driven PR checks.
  - Web/mobile additionally support **event-triggered tasks** (Gmail, Slack, GitHub PR events; cannot combine event triggers with time-based schedules on one task).

---

### 2.3 Geoffrey Huntley's Ralph Wiggum / Ralph Loop and fresh-context descendants

Sources: `ghuntley.com/ralph/` (published 2025-07-14); `snarktank/ralph` (`README.md`, 22,516 stars, MIT); `aaif-goose/goose` (`documentation/docs/tutorials/ralph-loop.md`); `mikeyobrien/ralph-orchestrator` (3,237 stars, MIT); `gemini-cli-extensions/ralph` (`README.md`, `hooks/stop-hook.sh`, `commands/ralph/loop.toml`, Apache-2.0).

#### A. Original Ralph Wiggum technique (**DOCUMENTED**, `ghuntley.com/ralph/`)

- **Core primitive:** An external infinite shell loop feeding a static prompt file to a fresh CLI process on every iteration:
  ```bash
  while :; do cat PROMPT.md | claude-code ; done
  ```
- **Architectural tenets:**
  1. **Fresh context per iteration** (anti-"context rot"): Each loop iteration starts a clean context window and deterministically re-allocates the spec stack (`specs/*`, `@fix_plan.md`, `@AGENT.md`). Huntley's page explicitly embeds a link captioned *"watch this to learn why the claude code plugin isn't it"* distinguishing fresh-context outer loops from Anthropic's in-session Stop-hook plugin.
  2. **One item per loop + disk/git as memory:** Progress lives exclusively in repository files, `@fix_plan.md` (which the operator inspects, tunes, or throws away and regenerates), `@AGENT.md` (self-updated build/test learnings), and git commits/tags — never in chat history.
  3. **Backpressure over orchestration:** Compilers, type checkers, linters, and unit tests reject broken output and force self-correction; subagents are spawned *inside* an iteration for search/read/write (keeping the primary context lean), with only 1 subagent for build/test validation.
  4. **Eventual consistency & operator tuning:** No built-in judge or magic stop token in the raw pattern — the human tunes `PROMPT.md` ("erecting signs") when failure modes recur, or runs `git reset --hard` when an overnight run breaks.

#### B. Canonical open-source fresh-context implementations (**SOURCE** / **DOCUMENTED**)

- **`snarktank/ralph`** (Ryan Carson; 22.5k stars, MIT, supports Amp and Claude Code): Formalized Huntley's disk-state convention into `ralph.sh` (outer bash loop spawning fresh CLI instances), `prd.json` (structured user stories with `passes` booleans), `progress.txt` (append-only cross-iteration learnings), and `/prd` + `/ralph` skills packaged as a Claude Code plugin marketplace.
- **Goose Ralph Loop** (`aaif-goose/goose`, `documentation/docs/tutorials/ralph-loop.md`, **DOCUMENTED**): Official tutorial explicitly based on Huntley's fresh-context technique, extending it with **cross-model worker/reviewer separation** (`ralph-loop.sh`, `ralph-work.yaml`, `ralph-review.yaml`). Persists state via explicit files (`task.md`, `iteration.txt`, `work-summary.txt`, `work-complete.txt`, `review-result.txt` [`SHIP`/`REVISE`], `review-feedback.txt`, `.ralph-complete`, `RALPH-BLOCKED.md`), bounded by `RALPH_MAX_ITERATIONS` (default 10).
- **`mikeyobrien/ralph-orchestrator`** (3.2k stars, MIT, pushed 2026-12-19): Explicitly linked under "Learn More" in Anthropic's official `ralph-loop` plugin README.
- **`gemini-cli-extensions/ralph`** (Google LLC Apache-2.0 official org extension, **SOURCE**): Bridges the hook model and the fresh-context model! Exposes `/ralph:loop "<prompt>" [--max-iterations N] [--completion-promise TEXT]` (default `--max-iterations` 5) and `/ralph:cancel`, stores state in `.gemini/ralph/state.json`, and uses an **`AfterAgent` hook** (`hooks/stop-hook.sh`) that:
  - Checks `<promise>TEXT</promise>` and `current_iteration >= max_iterations`.
  - Includes **ghost protection** (compares normalized `prompt` against `original_prompt` and cleans up if the user switched tasks).
  - When continuing, returns `"decision": "deny"`, `"reason": "<original prompt>"`, **and `"hookSpecificOutput": { "clearContext": true }`** — clearing the LLM's conversation history on every iteration so it relies strictly on repository files rather than compacted chat history.

---

### 2.4 Google Antigravity & Gemini CLI

Sources: `antigravity.google/docs/commands/goal.md`, `schedule.md`, `automation.md`, `migration/claude-code.md`; `google-gemini/gemini-cli` (`packages/cli/src/ui/commands/`, `packages/core/src/tools/`).

#### A. Google Antigravity (**DOCUMENTED**)

Antigravity cleanly implements all three layers as separate first-class commands:

1. **`/goal <objective>` (`commands/goal.md`):**
   - **Mechanism:** Records the objective and intercepts turn exits via a **goal stop hook**. While active, each stop attempt injects a reminder containing **time spent so far**, **continuation count**, and the **original request**, instructing the agent to build a deliverables checklist and audit every deliverable against concrete evidence (file contents, test results, build logs).
   - **Caps & cancellation:** **No iteration cap** — runs until the agent signals completion or the user cancels in a follow-up message (or starts a new `/goal`, which cancels the active one; one active goal per conversation).
   - **Background-work awareness:** Explicitly **waits for running subagents or background tasks** rather than forcing premature continuation while delegated work is in flight.
   - **Permissions:** Unchanged by goal mode; normal tool permissions and plan review policies still apply.
   - **Observability:** Active Goal indicator above composer (App), history of Active/Completed/Cancelled goals in side panel, `/tasks` in CLI for spawned background work.
2. **`/schedule` (`commands/schedule.md`):**
   - Backed by a built-in conversation-scoped `schedule` tool with two mutually exclusive modes:
     - **One-shot timer:** `DurationSeconds`, `Prompt`, and **`TimerCondition`** (`never` | `any` | specific subagent/task ID — cancels the timer early and wakes the agent immediately when the waited-on task finishes).
     - **Recurring cron:** 5-field `CronExpression`, `Prompt` (suffixed with iteration number), optional **`MaxIterations`** (default unlimited), and **`IsDaemon`** (`true` keeps firing after the current task finishes; non-daemon schedules end with the task).
   - Non-blocking (agent ends its turn after scheduling); wakes agent via high-priority notification; managed via agent task tool or `/tasks` (`k` kills).
3. **`/automation` (`commands/automation.md`):**
   - Guided Q&A flow that creates persistent background cron jobs pinned to an IANA timezone (`CRON_TZ=<zone>`) stored in `~/.gemini/config/sidecars/<id>/sidecar.json` (App) or cloud Remote Agents (Web).
   - Notable permission pattern: runs a **test run** in the current conversation to record exact scoped `agent_permissions` (e.g., `command(gh issue list)`, `read_file(/abs/path)`), because unattended runs auto-deny ungranted approvals.
   - Context mode: Local App automations created in the UI default to **Same conversation each run** (configurable to fresh); `/automation` and cloud automations default to **New conversation each run**.

#### B. Gemini CLI (`google-gemini/gemini-cli`) (**SOURCE** / **Searched, nothing found**)

- **Searched, nothing found:** Listing all files in `packages/cli/src/ui/commands/` and `packages/core/src/tools/` in `google-gemini/gemini-cli` `main` (2026-12-25) shows **no built-in `goalCommand`, `loopCommand`, or `scheduleCommand`**, and no cron/schedule tool (it has `tasksCommand.ts`, `hooksCommand.ts`, `planCommand.ts`, `complete-task.ts`, `write-todos.ts`, `shellBackgroundTools.ts`).
- Autonomous looping in Gemini CLI is provided via hooks (`AfterAgent` with `clearContext: true`) and the official extension **`gemini-cli-extensions/ralph`** (§2.3B).

---

### 2.5 Other major harnesses

#### A. GitHub Copilot CLI & Copilot App (**DOCUMENTED**)

Sources: `docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/schedule-prompts`, `use-copilot-cli/use-autopilot-mode`, `concepts/agent-capabilities/agent-powered-workflows-and-operations/about-automations`.

- **Scheduled prompts (`/every`, `/after`, and alias `/loop`):**
  - `/every [INTERVAL] PROMPT` (explicitly documented: **`/loop` is an alias of `/every`**) for recurring session-scoped prompts; `/after DELAY PROMPT` for one-shots.
  - **Self-paced mode:** Omitting the interval on `/every` lets Copilot choose the cadence dynamically and stop when nothing remains to watch (mirroring Claude Code's self-paced `/loop`).
  - **Interval syntax:** `s`, `m`, `h`, `d` (fixed-interval range: **10 seconds to 1 day**), plus natural language (`at 3pm`, `every day at 9am`).
  - **Skill/command filtering:** Allows user-invocable skills (rejecting `disable-model-invocation: true`) and self-contained commands (`/plan`, `/review`, `/research`), while rejecting session-mutating commands (`/model`, `/clear`, `/compact`, `/permissions`) and `/every`/`/after` themselves.
  - **Observability & persistence:** Prefixes fired prompts with `[Scheduled prompt #N]`; bare `/every` or `/after` opens an interactive list (`x` deletes, `Esc` exits); schedules restore on `--continue`/`--resume` (relative intervals/delays restart on reopen; absolute times that passed fire immediately on reopen).
- **Autopilot mode (`/autopilot` / `Shift+Tab` / `--autopilot`):**
  - Copilot CLI's equivalent to completion-driven continuation (no `/goal` command found in inspected Copilot CLI docs).
  - Explicitly separates **continuation** (Autopilot mode) from **approvals** (`--allow-all`/`--yolo`) and **question suppression** (`--no-ask-user`).
  - Supports `--plan --mode autopilot` (plan-then-autopilot transition), `--max-autopilot-continues=COUNT`, and `--max-ai-credits=CREDITS` (`/limits` interactively). Sticky across prompts unless `stayInAutopilot: false`. Stops on completion, blocker, `Ctrl+C`/`Esc Esc`, or continuation limit.
- **Copilot Cloud Automations & Projects:** Separate cloud layer triggered on schedule (hourly/daily/weekly), GitHub events (issue/PR/workflow), or API, with per-run and daily/weekly/monthly AI credit limits.

#### B. Grok Build (ex-Cursor docs domain `cursor.com/docs` -> `docs.grok.com/build`) (**DOCUMENTED**)

Sources: `docs.grok.com/build/modes-and-commands.md`, `features/background-tasks.md`, `agents-window/llms.txt`. (Note: HTTP check on 2026-12-25 confirmed `https://cursor.com/docs` returns `308 Permanent Redirect` to `https://docs.grok.com/build`.)

- **`/goal <objective>` (shell-provided command):**
  - After every round, Grok checks progress and decides whether to continue, stop because it needs user input, or treat the goal as done.
  - When the goal looks done, Grok **audits its own work** against the objective before marking complete.
  - **Stall detection:** If the goal stalls for several rounds in a row, it **automatically pauses** (`/goal resume` continues it).
  - Commands: `/goal <objective>`, `/goal` or `/goal status` (shows goal, status, tokens used, time elapsed), `/goal pause` ("A goal can't be removed, so this is how you stop one"), `/goal resume`.
- **`/loop [interval] <prompt>` (core TUI command):**
  - Supports fixed intervals of any length (`30s`, `5m`, `2h`) or **omitted interval** where the agent sets its own pace. Fires immediately, then repeats as new agent turns until you ask the agent to stop it; visible in `/tasks` (`Ctrl+G`). Pairs with a streaming **Monitor** feature for event-driven scripts.
- **Cloud Automations:** Scheduled (preset or cron) and event-driven (GitHub, GitLab, Bitbucket, Slack, Linear, webhooks) cloud agents running at max context window.

#### C. OpenCode (`anomalyco/opencode`) (**SOURCE** / **DOCUMENTED** / **Searched, nothing found**)

- **Searched, nothing found:** Inspecting `anomalyco/opencode` `main` (pushed 2026-12-25) shows **no built-in `/goal` or `/loop` command**: `packages/desktop/features/composer-input/src/slash.rs` lists the 18 built-in commands (`new`, `undo`, `redo`, `compact`, `fork`, `export`, `cd`, `open`, `terminal`, `mcp`, `model`, `fast`, `speed`, `connect`, `reload`, `agent`, `btw`, `feedback`), and code search for `"/goal"` or `"/loop"` in `anomalyco/opencode` returned no matches.
- **DOCUMENTED:** Official OpenCode docs (`opencode.ai/docs/*/github`) document cron-scheduled automation via GitHub Actions `on: schedule: - cron: ...` with `anomalyco/opencode/github@latest`.

---

### 2.6 Pi ecosystem alignment

Sources: npm registry search (`keywords:pi-package` + `goal`, `loop`, `ralph`, 2026-12-25); READMEs/source of `ilovepixelart/pi-code`, `Ladbaby/picc`, `can1357/oh-my-pi`, `tarnish233/pi-cc-loop`, `fitchmultz/pi-codex-goal`.

All community behavior claims below are **REPORTED** (or **SOURCE** where inspected directly):

| Pi package / fork | Primitive | Upstream benchmark explicitly mirrored | Notable details |
|---|---|---|---|
| `ilovepixelart/pi-code` (`docs/goal.md`, **SOURCE**) | `/goal` | **Claude Code `/goal`** | Separate evaluator model verdict (`Not yet met` / `Met` / `Impossible`), 4,000-char cap, `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` (default 8), background-work deferral + check-ins, `pi -p "/goal ..."` headless support, `◎ goal <elapsed>` footer. |
| `fitchmultz/pi-codex-goal` (`README.md`, **REPORTED**) | `/goal`, `/create-goal` | **OpenAI Codex `/goal`** | `create_goal` / `get_goal` / `update_goal` tools, `/goal pause|resume|copy|clear`, token budget (min 500k default), Waiting/Blocked states, survives reload/fork/compaction. |
| `@zhushanwen/pi-goal` (npm, **REPORTED**) | `/goal` | **OpenAI Codex `/goal`** | Description: *"Codex-style /goal command for Pi — persistent goal-driven autonomous loop with evidence-based completion, token budget, agent-reported blocking, and steering templates."* |
| `can1357/oh-my-pi` (`goal-continuation.md`, **SOURCE**) | `/goal` | **OpenAI Codex `/goal`** | Hidden continuation steer with token/time budget, 6-point current-state completion audit, and model-called `goal({op:"complete"})` tool. |
| `pi-goal-loop`, `pi-goal-x` (npm, **REPORTED**) | `/goal` | **Claude Code `/goal`** (separate auditor) | `pi-goal-loop`: *"checked by a second look after each run"*; `pi-goal-x`: *"independent completion auditor"*. |
| `Ladbaby/picc` (`picc-loop`, **REPORTED**) | `/loop` | **Claude Code `/loop`** | Description: *"`/loop` — Claude Code style cron scheduling for recurring or one-shot jobs"*. |
| `tarnish233/pi-cc-loop` (`README.md`, **REPORTED**) | `/loop` | **Claude Code `/loop`** | Description: *"Claude Code compatible `/loop` for the Pi coding agent: cron-scheduled fixed intervals, self-paced chains, and the same dispatch semantics as Claude Code"* (`cron_create`/`cron_delete`, `schedule_wakeup`, Monitor integration, `Esc` cancel). |
| `@maheidem/pi-loop`, `@pi-agents/loop` (npm, **REPORTED**) | `/loop` | **Claude Code `/loop`** | `@maheidem/pi-loop` cites *"Claude Code `/loop` style"*; `@pi-agents/loop` exposes `/loop`, `cron_create`, `cron_delete`, `cron_list`. |
| `@rahulmutt/pi-ralph`, `@manojlds/ralphi`, `@rhobot-dev/pi-ralph` (npm, **REPORTED**) | `/ralph` | **Huntley fresh-context Ralph** | Run prompt files across fresh sessions / clean checkpoints (distinct from in-session `/goal` and `/loop`). |

---

## 3. Side-by-side comparison of design dimensions

### 3.1 Completion-driven autonomous loops (`goal` / Ralph / Autopilot)

| Dimension | Claude Code `/goal` | OpenAI Codex `/goal` | Google Antigravity `/goal` | Grok Build `/goal` | GitHub Copilot CLI `/autopilot` | Anthropic `ralph-loop` plugin | Original Ralph / Goose / `gemini-cli-extensions/ralph` |
|---|---|---|---|---|---|---|---|
| **Trigger & command surface** | `/goal <condition>`, `/goal`, `/goal clear` (aliases `stop`/`off`/`reset`/`none`/`cancel`); also `claude -p "/goal ..."` | `/goal <objective>`, `/goal`, `/goal edit`, `/goal pause`, `/goal resume`, `/goal clear`; model tools `goals::{get,create,update}_goal` (also `/persistent` on GPT-6.3 Astra) | `/goal <objective>`; cancel via natural-language message or starting new `/goal` | `/goal <objective>`, `/goal` / `/goal status`, `/goal pause`, `/goal resume` (cannot remove, only pause) | `Shift+Tab` mode toggle or `/autopilot <prompt>`; CLI `--autopilot`, `--plan --mode autopilot` | `/ralph-loop "<prompt>" [--max-iterations N] [--completion-promise TEXT]`, `/cancel-ralph` | Outer `while` bash loop (`ralph.sh`) or `/ralph:loop` + `/ralph:cancel` (`gemini-cli-extensions/ralph`) |
| **Completion contract & judge** | **Separate small fast model** (no tools) reads transcript via Stop hook -> `Not yet met` / `Met` / `Impossible` | **Worker model** calls `update_goal(status="complete")` after prompt-enforced requirement-by-requirement **Completion audit** | **Worker model** via goal stop hook reminder -> checklist + concrete-evidence self-audit | **Worker model** checks progress after each round and **self-audits** when goal looks done | **Worker model** decides task is complete (or blocked) | Exact string match on `<promise>TEXT</promise>` in last assistant text block via bash `Stop` hook | External files/tests (`prd.json`), cross-model reviewer (`SHIP`/`REVISE` in Goose), or `<promise>` in `AfterAgent` hook (Gemini) |
| **Context & state lifecycle** | **Same session** (+ auto-compaction); session-scoped hook state | **Same thread** (+ compaction); SQLite `ThreadGoal` table (6 statuses) | **Same conversation**; active/completed/cancelled goal record | **Same session** | **Same session** (sticky mode unless `stayInAutopilot: false`) | **Same session**; `.claude/ralph-loop.local.md` (YAML frontmatter + prompt, `session_id`-isolated) | **Fresh context every iteration** (new CLI process or `clearContext: true`); state in git + disk files (`fix_plan.md`, `prd.json`, `progress.txt`, `state.json`) |
| **Stopping, budgets & stall guards** | 8 consecutive no-tool blocks pause loop (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`); inline turn/time clause in text; unrecoverable errors clear, transient retry 3x, limits pause | Optional `token_budget` (enforced mid-turn on `on_tool_finish` -> `budget_limited` steering); **3 consecutive turns same blocker** -> `blocked`; stops on `TurnError`, `UsageLimit`, `EmptyResponse`, `ExecutionUnavailable` | **No iteration cap**; runs until agent completes or user cancels | **Auto-pauses on stall** (several rounds without progress); resume via `/goal resume` | `--max-autopilot-continues=COUNT`, `--max-ai-credits=CREDITS` (`/limits`); stops on blocker or `Esc Esc`/`Ctrl+C` | `--max-iterations N` (default unlimited); **no stall detector** | `RALPH_MAX_ITERATIONS` (Goose default 10, Gemini ext default 5) or manual `Ctrl+C` / operator intervention; Gemini ext adds prompt-mismatch ghost protection |
| **Background work & subagent interaction** | **Defers evaluation** while subagents or background shells run; exponential-backoff check-ins (30m -> 1h -> 2h, max 3 idle check-ins) | Continuation deferral table (`thread_goal_continuation_deferrals`); verified-wait prompt rules; subagent tokens roll up to root thread's `GoalAccountingState` | **Waits for running subagents and background tasks** before forcing continuation | Background tasks & monitors run concurrently; `/tasks` lists all | Separate from `/delegate` (cloud agent) | None (fires on every `Stop` event) | Inside an iteration, subagents run synchronously before process exit (Huntley: 1 subagent for build/test) |
| **Mid-run steering & permissions** | Does **not** alter permissions (pair with auto mode); user messages resume/steer | Does **not** alter sandbox/approvals (pair with Auto-review); `/goal edit` injects `objective_updated.md`; Enter injects mid-turn steering | Does **not** alter permissions or plan review policy | Independent of permission modes (`Shift+Tab`) | Prompts to pick Allow All / Assisted / Manual on entry; explicitly separates continuation from `--yolo` | Inherits session permissions (often paired with `--dangerously-skip-permissions`) | Outer CLI typically launched in sandbox + yolo (`gemini -s -y`, Amp/Claude headless flags) |
| **Persistence & observability** | Restores on `--resume`/`--continue` (resets count/timer); `◎ /goal active` chip, inline verdict reasons (`Ctrl+O`), `/tasks` | SQLite-persisted across resume/reload; progress bar in Desktop app; `/goal` status; events/metrics | Active Goal banner + side-panel history (App); `/tasks` (CLI) | `/goal status` (status, tokens, elapsed) | Status line shows Autopilot mode; `/diff`, `/limits` | `.claude/ralph-loop.local.md` file on disk (`head -10` to monitor) | `git log`, `fix_plan.md`, `progress.txt`, `iteration.txt`, `.gemini/ralph/state.json` |

### 3.2 Time- and interval-driven loops (`loop` / `schedule` / `every`)

| Dimension | Claude Code `/loop` | GitHub Copilot CLI `/every` & `/after` | Google Antigravity `/schedule` | Grok Build `/loop` | Codex / ChatGPT Scheduled Tasks |
|---|---|---|---|---|---|
| **Slash commands & tools** | `/loop [interval] [prompt]` (alias `/proactive`); tools `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup` | `/every [interval] <prompt>` (**alias `/loop`**), `/after <delay> <prompt>` | `/schedule <natural language>`; tool `schedule` (`DurationSeconds` or `CronExpression`) | `/loop [interval] <prompt>` | No CLI slash command; created in Desktop/Web UI or via chat prompt ("schedule a task inside a chat") |
| **Fixed vs self-paced cadence** | **Both:** fixed (`s`/`m`/`h`/`d` -> 5-field cron, min 1m) **or** self-paced (omit interval -> model chooses 1m–1h via `ScheduleWakeup`), **or** bare `/loop` (built-in maintenance prompt / `loop.md`) | **Both:** fixed (`s`/`m`/`h`/`d`, **10s–1d**, or natural language) **or** self-paced (omit interval on `/every`; `/after` requires delay/time) | Fixed one-shot delay (`DurationSeconds`) **or** 5-field `CronExpression` (no documented self-paced mode) | **Both:** fixed (`30s`, `2h`, etc.) **or** agent-paced (omit interval) | Minute-based intervals (in-chat) or preset / RFC 5545 `RRULE` (standalone); also Gmail/Slack/GitHub event triggers (Web/Mobile) |
| **Fire timing, jitter & busy handling** | Checks every 1s; fires **only when idle** (low priority); **no catch-up**; deterministic late jitter (up to 50% gap, max 30m), **except `*/5` fires at 4m45s** for 5m prompt cache | Fires in active session; prefixes `[Scheduled prompt #N]`; rejects session-mutating commands & `disable-model-invocation` skills | Non-blocking; wakes via high-priority notification; **`TimerCondition`** cancels one-shot early when waited-on subagent/task messages arrive | Fires immediately then repeats; each firing is a new agent turn | Runs in background (local project or isolated git worktree) or returns to same chat |
| **Stopping & TTL** | **30-day TTL** (was 7d pre-v2.1.330); max 50/session; self-paced stops on `Esc`/`Ctrl+C` (idle) or `ScheduleWakeup(stop:true)` or non-reschedule; fixed stops via `CronDelete`/`/tasks` | Runs until deleted (interactive list via bare `/every` + `x`, or `stop prompt N`), session ends, self-paced decides nothing left, or context too large | One-shot fires once (or cancels via `TimerCondition`); cron supports **`MaxIterations`** and **`IsDaemon`**; kill via `/tasks` (`k`) or task manager tool | Runs until you ask the agent to stop it | Runs until paused/deleted in **Scheduled** inbox |
| **Persistence across restarts** | `CronCreate` tasks restore on `--resume`/`--continue` (not self-paced wakeups, not missed fires, not after `Exit and stop tasks`); background sessions keep `/loop` running | Restores on `--continue`/`--resume` (relative intervals restart on reopen; past absolute times fire immediately) | Conversation-scoped; for cross-restart persistence use `/automation` (`sidecar.json` with `CRON_TZ=`) | Session-scoped; for persistent cloud jobs use Automations | Fully persistent in Desktop/Web **Scheduled** inbox |

---

## 4. Cross-harness adoption and influence evidence

Primary sources directly establish three lines of explicit cross-harness influence:

1. **Geoffrey Huntley's Ralph Wiggum (2025-07-14) -> Official Ralph plugins, tutorials, and built-in `/goal`:**
   - **SOURCE:** `anthropics/claude-plugins-official/plugins/ralph-loop/README.md` cites `https://ghuntley.com/ralph/` directly (*"As Geoffrey Huntley describes it: 'Ralph is a Bash loop'"*).
   - **SOURCE:** `gemini-cli-extensions/ralph/README.md` credits Geoffrey Huntley's `ghuntley.com/ralph/` and Anthropic Engineering's *Effective harnesses for long-running agents*.
   - **DOCUMENTED:** `aaif-goose/goose` `documentation/docs/tutorials/ralph-loop.md` states *"Ralph Loop, based on Geoffrey Huntley's Ralph Wiggum technique"*.
   - **SOURCE:** `snarktank/ralph/README.md` states *"Based on Geoffrey Huntley's Ralph pattern"*.
   - **DOCUMENTED:** OpenAI Codex shipped `/goal` on 2026-04-30 (`rust-v0.128.0`) and Anthropic Claude Code shipped `/goal` shortly afterward (`v2.1.139`); Google Antigravity and Grok Build adopted the identical `/goal` slash command name and core semantics (intercept turn stop -> verify completion against evidence -> continue until done).
2. **Claude Code `/loop` (v2.1.71) -> Cross-harness recurring-prompt template:**
   - **DOCUMENTED:** GitHub Copilot CLI (`schedule-prompts`) explicitly makes **`/loop` an alias of `/every`** and implements the exact same dual mode (fixed interval vs omitted-interval self-paced scheduling that stops itself when done) and `disable-model-invocation` skill filtering.
   - **DOCUMENTED:** Google Antigravity's official migration guide (`antigravity.google/docs/migration/claude-code.md`) has a dedicated crosswalk row mapping Claude Code's `/loop [interval] [prompt]` to `/schedule` or `/automation`.
   - **DOCUMENTED:** Grok Build (`docs.grok.com/build/features/background-tasks.md`) adopts the exact `/loop [interval] <prompt>` command name, optional omitted-interval self-pacing, and companion streaming **Monitor** primitive.
   - **REPORTED:** Pi ecosystem loop packages (`picc-loop`, `pi-cc-loop`, `@maheidem/pi-loop`, `@pi-agents/loop`) explicitly name Claude Code's `/loop` and `CronCreate`/`CronList`/`CronDelete` as their specification.
3. **Codex `/goal` vs Claude Code `/goal` -> Bifurcated Pi ecosystem adoption:**
   - **SOURCE / REPORTED:** Within the Pi package ecosystem (checked 2026-12-25), packages implementing `/goal` explicitly declare allegiance to one of the two first-party architectures — **Codex-style** runtime + `create_goal`/`get_goal`/`update_goal` tools + token budget (`pi-codex-goal`, `@zhushanwen/pi-goal`, `oh-my-pi`'s `goal-continuation.md` + `goal({op:"complete"})`) versus **Claude Code-style** Stop-hook + separate evaluator model (`ilovepixelart/pi-code`, `pi-goal-loop`, `pi-goal-x`).

---

## 5. Gaps, caveats, and verification notes

- **Cursor vs Grok Build redirect:** On 2026-12-25, `curl.exe -sI https://cursor.com/docs` returned `HTTP/1.1 308 Permanent Redirect` to `https://docs.grok.com/build`, and `https://cursor.com/docs/cli/reference/slash-commands.md` resolved to `https://docs.grok.com/build/modes-and-commands.md`. Legacy pre-redirect Cursor CLI docs were not separately archived or fetched.
- **Claude Code `/goal` character cap discrepancy:** `code.claude.com/docs/en/goal.md` states *"The condition can be up to 4,000 characters"*, while a newer entry in `code.claude.com/docs/en/changelog.md` states *"Improved `/goal`: it takes up to 8,000 characters, up from 4,000"*. Both primary statements are recorded here without reconciling which release the docs page lags behind.
- **Closed-source internals:** Claude Code, Antigravity, Grok Build, and GitHub Copilot CLI are closed-source binaries; their internal mechanics are **DOCUMENTED** from official documentation and changelogs rather than **SOURCE**-verified, whereas OpenAI Codex (`openai/codex`), Anthropic's `ralph-loop` plugin, `gemini-cli-extensions/ralph`, `google-gemini/gemini-cli`, `anomalyco/opencode`, `aaif-goose/goose`, `snarktank/ralph`, `ilovepixelart/pi-code`, and `can1357/oh-my-pi` were verified directly against **SOURCE**.
- **Other harnesses not deeply audited:** Amp, Factory Droid, Kimi Code, Qwen Code, and Devin were checked only via targeted web search for first-party `/goal` or `/loop` docs; Amp is noted as a primary host for Geoffrey Huntley's Ralph (`ghuntley.com/ralph/`) and `snarktank/ralph` (`amp.experimental.autoHandoff`), but no dedicated first-party `/goal` or `/loop` command docs were retrieved for those harnesses in this pass.

---

## 6. Sources

All accessed 2026-12-25.

**Claude Code (Anthropic):**
- https://code.claude.com/docs/llms.txt
- https://code.claude.com/docs/en/goal.md
- https://code.claude.com/docs/en/scheduled-tasks.md
- https://code.claude.com/docs/en/hooks-guide.md
- https://code.claude.com/docs/en/changelog.md
- https://github.com/anthropics/claude-plugins-official (`plugins/ralph-loop/.claude-plugin/plugin.json`, `README.md`, `commands/cancel-ralph.md`, `hooks/hooks.json`, `hooks/stop-hook.sh`, `scripts/setup-ralph-loop.sh`)

**OpenAI Codex / ChatGPT:**
- https://learn.chatgpt.com/docs/llms.txt (redirected from `developers.openai.com/codex/llms.txt`)
- https://learn.chatgpt.com/docs/long-running-work.md
- https://learn.chatgpt.com/docs/automations.md
- https://learn.chatgpt.com/docs/developer-commands.md
- https://developers.openai.com/codex/use-cases/follow-goals.md (serves `learn.chatgpt.com/use-cases/follow-goals.md`)
- https://github.com/openai/codex (`codex-rs/ext/goal/src/{extension.rs,runtime.rs,tool.rs}`, `codex-rs/ext/goal/templates/goals/{continuation.md,budget_limit.md,objective_updated.md}`, `codex-rs/tools/src/goal_spec.rs`, `codex-rs/state/src/model/thread_goal.rs`, `codex-rs/tui/src/slash_command.rs`, release tag `rust-v0.128.0`)

**Ralph Wiggum / Fresh-Context Implementations:**
- https://ghuntley.com/ralph/ (Geoffrey Huntley, 2025-07-14)
- https://github.com/snarktank/ralph (`README.md`)
- https://github.com/mikeyobrien/ralph-orchestrator (repo metadata)
- https://github.com/aaif-goose/goose (`documentation/docs/tutorials/ralph-loop.md`)
- https://github.com/gemini-cli-extensions/ralph (`README.md`, `hooks/hooks.json`, `hooks/stop-hook.sh`, `commands/ralph/loop.toml`)

**Google Antigravity & Gemini CLI:**
- https://antigravity.google/docs/commands/goal.md
- https://antigravity.google/docs/commands/schedule.md
- https://antigravity.google/docs/commands/automation.md
- https://antigravity.google/docs/migration/claude-code.md
- https://github.com/google-gemini/gemini-cli (`packages/cli/src/ui/commands/`, `packages/core/src/tools/`)

**GitHub Copilot CLI & App:**
- https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/schedule-prompts
- https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/use-autopilot-mode
- https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/about-automations

**Grok Build (redirect target of `cursor.com/docs`):**
- https://docs.grok.com/build/modes-and-commands.md
- https://docs.grok.com/build/features/background-tasks.md
- https://docs.grok.com/build/agents-window/llms.txt

**OpenCode:**
- https://github.com/anomalyco/opencode (`packages/desktop/features/composer-input/src/slash.rs`, `packages/desktop/apps/desktop/src/session/composer/slash.rs`)
- https://opencode.ai/docs/en/github (via indexed localized mirrors `opencode.ai/docs/*/github`)

**Pi Ecosystem:**
- npm registry search API (`https://registry.npmjs.org/-/v1/search?text=keywords:pi-package+{goal|loop|ralph}&size=20`)
- https://github.com/ilovepixelart/pi-code (`README.md`, `docs/goal.md`)
- https://github.com/Ladbaby/picc (`README.md`)
- https://github.com/can1357/oh-my-pi (`packages/coding-agent/src/prompts/goals/goal-continuation.md`)
- https://github.com/tarnish233/pi-cc-loop (`README.md`)
- https://github.com/fitchmultz/pi-codex-goal (`README.md`)

---

## 7. How to verify

Claude Code docs & changelog:
```bash
curl -s https://code.claude.com/docs/en/goal.md | head -40
curl -s https://code.claude.com/docs/en/scheduled-tasks.md | head -40
curl -s https://code.claude.com/docs/en/hooks-guide.md | grep -n -C 5 "block cap"
curl -s https://code.claude.com/docs/en/changelog.md | grep -n -B 8 -E 'Added `/loop` command|Added `/goal` command|30 days instead of 7'
```

Anthropic `ralph-loop` plugin & Gemini `ralph` extension:
```bash
gh api repos/anthropics/claude-plugins-official/contents/plugins/ralph-loop/hooks/stop-hook.sh --jq .content | base64 -d | head -60
gh api repos/gemini-cli-extensions/ralph/contents/hooks/stop-hook.sh --jq .content | base64 -d | tail -25
```

OpenAI Codex docs & source:
```bash
curl -s https://learn.chatgpt.com/docs/long-running-work.md | head -50
curl -s https://learn.chatgpt.com/docs/automations.md | head -50
gh api repos/openai/codex/releases/tags/rust-v0.128.0 --jq '{tag_name,published_at}'
gh api repos/openai/codex/contents/codex-rs/tools/src/goal_spec.rs --jq .content | base64 -d
gh api repos/openai/codex/contents/codex-rs/state/src/model/thread_goal.rs --jq .content | base64 -d | head -45
gh api repos/openai/codex/contents/codex-rs/ext/goal/templates/goals/continuation.md --jq .content | base64 -d
```

Antigravity, Copilot CLI, Grok Build, Gemini CLI, OpenCode, and Pi npm:
```bash
curl -s https://antigravity.google/docs/commands/goal.md | head -40
curl -s https://antigravity.google/docs/commands/schedule.md | head -40
curl -s https://antigravity.google/docs/migration/claude-code.md | grep -i loop
curl -sI https://cursor.com/docs | grep -i -E 'HTTP/|location:'
curl -s https://docs.grok.com/build/modes-and-commands.md | grep -n -A 25 '^## Goals'
gh api repos/google-gemini/gemini-cli/contents/packages/cli/src/ui/commands --jq '.[].name'
gh api repos/anomalyco/opencode/contents/packages/desktop/features/composer-input/src/slash.rs --jq .content | base64 -d | grep 'const ORDER'
curl -s "https://registry.npmjs.org/-/v1/search?text=keywords:pi-package+goal&size=20" | jq -r '.objects[].package | "\(.name)@\(.version): \(.description)"'
```
