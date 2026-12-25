# ADR 0007: Role-only subagent budgets and tools; no per-call lifetime cap on background_run

- Status: Accepted
- Date: 2026-12-20
- Amends: ADR 0002

## Context

ADR 0002 removed the default 40-minute and 100-turn limits from `subagent`, keeping only the 10-minute stall watchdog by default, yet left `maxTurns`, `timeoutMs`, `stallTimeoutMs`, and `tools` exposed as optional per-call parameters on the `subagent` tool schema. Likewise, `background_run` kept an optional per-call `timeout` parameter even though its description and guidelines asked models not to pass one unless a hard kill bound was needed.

Analysis of 1,044 local Pi session transcripts (`~/.pi/agent/sessions/**/*.jsonl`) showed the exact failure mode ADR 0005 had already noted ("models fill every optional parameter they are offered")—and that stronger models suffered *more* because they tried to fill optional limits thoughtfully:

- On `subagent` (113 calls total), `gpt-6.3-astra` filled all 9 declared parameters on 53/54 calls (98.1%), and `gpt-6.1-sol` passed `maxTurns` on 31/35 calls (88.6%). Across all 59 calls with `maxTurns > 0`, 27 failed at a self-imposed limit (45.8%: 18 `max_turns`, 7 `timeout`, 2 `stall`), often after setting caps like `maxTurns: 2` or `6` on `explore`.
- Lower-capability `deepseek-flash` bypassed those caps only because it mechanically filled `0, 0, 0`. However, `0` is asymmetric across the three budget fields: `maxTurns: 0` and `timeoutMs: 0` are ignored, while `stallTimeoutMs: 0` *disables* the stall watchdog. Every single call that passed `maxTurns: 0` (39/39) also passed `stallTimeoutMs: 0`, silently turning off the sole default guard.
- On `subagent`, `gpt-6.3-astra` also explicitly passed `tools` on 53/54 calls—typically `["bash", "read"]` for `explore`, stripping the role's built-in `grep`, `find`, and `ls` tools. One `gpt-6.1-sol` call passed `tools: []`.
- Because `continueTask` copied the original call's `budget` onto the next **Async Run**, trying to continue a task via a **Continuation Message** re-hit the same narrow cap.
- On `background_run` (580 calls total), models passed positive `timeout` values on 347 calls (59.8%—including 194 recent calls from `gpt-6.3-astra` and 11/11 from `gemini-4-hydrogen`), causing 21 premature `timed_out` kills on builds, tests, and dev servers despite explicit prompt warnings.
- On Pi's built-in `bash`/`powershell` tools (10,326 calls), `gpt-6.3-astra` passed millisecond values (`120000`, `15000`) as seconds 496 times, and `gemini-4-hydrogen` guessed `timeout: 30` on 169/169 calls.

Neither Claude Code (`Agent`) nor OpenCode (`subagent` and background shell) exposes per-call budget or tool-list overrides on the tool call itself; both keep those policies in role definitions and run background shells with no lifetime cap.

## Decision

1. **Remove `maxTurns`, `timeoutMs`, `stallTimeoutMs`, and `tools` from the `subagent` tool schema.** All four remain supported strictly in **Subagent Role** Markdown frontmatter (`.pi/agents/`, `~/.pi/agent/agents/`, or `/subagent-config`). Calling `subagent` with any of those four parameters fails explicitly with an error pointing to role frontmatter (`CODING_STANDARDS.md`: unknown tool parameters are refused, never dropped silently).
2. **Continuations resolve from the role's current frontmatter.** `SubagentTaskRecord` and `continuation.json` no longer store per-call `budget` or `tools`. When a **Continuation Message** starts a new **Async Run**, it resolves budgets and tools from the role document's current configuration. Legacy `continuation.json` files carrying `budget` or `tools` are tolerated on rehydration and those fields are ignored.
3. **Remove `timeout` from the `background_run` tool schema and drop its `timed_out` runtime path.** A **Background Task** has no lifetime cap; it ends when the command exits, when `background_kill` stops it, or when the owning session ends. A caller that passes `timeout` is rejected with an error pointing to `background_kill` or wrapping the command with shell `timeout` (e.g. `timeout 300 <cmd>`).
4. **Clarify `bash-timeout`'s prompt disclosure.** State plainly to omit `timeout` for ordinary commands instead of guessing smaller values, and to pass `timeout` in seconds (not milliseconds) only when a command may exceed the 120-second default (or `0` to disable it).

## Considered Options

- **Keep per-call knobs and tighten prompt instructions:** Already tested empirically on `background_run` (which explicitly told models to pass `timeout` only when a command must be killed at a bound); `gpt-6.3-astra` still passed positive timeouts on 194 recent calls and `gemini-4-hydrogen` on 11/11. Prompt text alone does not prevent full-parameter filling.
- **Make `stallTimeoutMs: 0` mean "use default" while keeping the parameter:** Fixes one symptom (silently disabling the watchdog) while leaving narrow `maxTurns`/`timeoutMs` caps and `tools` stripping intact.
- **Remove `explore.md`'s `"quick" / "medium" / "very thorough"` phrasing:** Deferred; OpenCode ships the same wording without a per-call turn parameter, and keeping it preserves upstream parity once the hard turn cliff is gone.

## Consequences

- `subagent` exposes only `task`, `agent`, `description`, `cwd`, and `isolation`; `background_run` exposes only `command`.
- Per-run tuning of budgets or tool allowlists now goes through a custom or overridden **Subagent Role** (e.g. via `/subagent-config`).
- Cross-repo test fixtures in `byspace` that previously passed `maxTurns: 1` on the `subagent` tool call must instead declare `maxTurns: 1` in a temporary `agents/explore.md` role file (backward-compatible with older revisions of this repository).
- ADR 0002's Decisions #1, #2, #4, and #6 are amended so budgets are opt-in strictly via role frontmatter rather than per call or persisted in `continuation.json`.

*Amended by [ADR 0011](./0011-fixed-foreground-shell-timeout.md) (2026-12-24):* bash-timeout's prompt disclosure (decision 4) now states that every foreground call is killed after a fixed 120s; the hook writes `timeout: 120` unconditionally and ignores whatever timeout the model passes (including `timeout: 0`).
