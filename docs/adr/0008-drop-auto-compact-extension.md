# ADR 0008: Drop the auto-compact extension

- Status: Accepted
- Date: 2026-12-25

## Context

`auto-compact` (a fixed 400k-token compaction rule for models whose `contextWindow > 400_000`) was removed and restored multiple times: removed in `2a6905b` and `31d13d2` (see `docs/research/auto-compact-400k-threshold.md`), restored in `6d7cd59` and `a5773fa` due to long-context quality concerns, and moved from `agent_settled` to `input` in `94aa15d` to avoid dead-end summaries.

Re-evaluating the `input`-hook design against Pi `1.11.0`'s host source showed that no documented extension API can enforce "compact once context passes 400k" cleanly across active turns:

- **The `input` hook leaves the main failure mode open.** It fires only before an idle user prompt enters context (`agent-session.js:1735, 1828`), so multi-step tool loops, mid-stream `steer`/`followUp` messages, `triggerTurn` custom messages (e.g., a **Completion Notice**), and automatic continuations can all keep running well past 400k without compacting.
- **Extensions cannot trigger compaction mid-run via `ctx.compact()`.** `AgentSession.compact()` begins with `await this.abort()`, which sets `_agentRunAbortRequested = true` and awaits `this.waitForIdle()` (`agent-session.js:2167-2177, 2420-2421`). Calling it inside `turn_end`, `agent_end`, `before_agent_start`, or `agent_before_settle` aborts or deadlocks the active run.
- **Extensions cannot cleanly cap `model.contextWindow` to `400_000`.** Settings are read-only (`getSettings()`), `session_before_compact` fires only after Pi decides to compact, and `pi.registerProvider()` with `models` replaces a provider's whole catalog (freezing dynamic refreshes, clearing `headers` to `undefined`, deleting `nativeExtensionProviders`, and still losing to `models.json`'s `modelOverrides`; `provider-composer.js:249, 289-296, 460-471`, `model-runtime.js:720, 732-733`).
- **Faking `contextWindow: 400_000` also introduces wrong behavior.** It shifts the default trigger to `383,616` (`400_000 - 16,384`; `compaction.js:173-177`), distorts reported context usage percentages, and trips silent overflow (`overflow.js:157-162`: `input + cacheRead > contextWindow`), which routes non-`stop` turns through `_omitRecoveryAttempt` (`agent-session.js:2625-2662`) instead of threshold compaction.

## Decision

Remove the `auto-compact` extension permanently from `pi-extensions-collection` (commit `ce71758`), rather than keeping a partial `input`-only rule or reintroducing `agent_settled` dead-end compaction. Leave compaction threshold configuration to Pi itself via `compaction.modelOverrides["provider/modelId"].reserveTokens` (`reserveTokens = contextWindow - targetThreshold`) when a user wants an earlier cap, or to a future host-level global compaction cap in Pi.

## Considered Options

- **Keep `auto-compact` on `input` (`94aa15d`):** Avoids dead-end summaries, but fails the stated goal whenever a tool loop or `triggerTurn`/auto-continuation run grows past 400k.
- **Move `auto-compact` back to `agent_settled` (`a5773fa`):** Catches carryover between runs across all >400k models, but still misses growth inside a single tool loop (e.g., `S12#1` reached `953,147` in `docs/research/auto-compact-400k-threshold.md`) and restores the 46.2% (6/13) dead-end uncached summary overhead observed under Pi's `cacheRetention: "none"` summarizer.
- **Override `contextWindow` to `400_000` via `pi.registerProvider()`:** Rejected for the catalog-replacement and silent-overflow defects above.
- **Use Pi's native `compaction.modelOverrides` (`reserveTokens`):** The only current mechanism that checks cleanly in `_prepareRun`, `prepareNextTurnWithContext` (between tool-use turns inside a loop), and `_handlePostAgentRun` without aborting the run. It stays a per-user `settings.json` choice (not configured automatically by this repo) because it requires per-`provider/modelId` entries and still fires at session end.

## Consequences

- `pi-extensions-collection` ships 5 extensions (`ask-user`, `background-terminal`, `bash-timeout`, `goal`, `subagent`) and no longer overrides Pi's compaction policy.
- Users who want a 400k ceiling (or model-specific cliffs such as `200k`/`272k`) opt in per model in `~/.pi/agent/settings.json` under `compaction.modelOverrides` using `reserveTokens` rather than lowering `contextWindow`.
- A true global threshold rule that skips dead-end session-end compaction requires host support in Pi itself; do not re-add an extension workaround unless Pi exposes a non-aborting threshold hook or global compaction setting.
