# AGENTS.md

pi-extensions-collection: Pi coding-agent extensions installed as one git package. Each extension is an npm workspace (`ask-user`, `background-terminal`, `bash-timeout`, `goal`, `subagent`) with shared code in `shared/`. No build step, no npm publishing.

## Commands

- `npm test` — root gates (`scripts/*.test.mjs`, the manifest check, the `allowScripts` check and the package-load check), `typecheck`, plus every workspace's tests
- `npm run typecheck` — TypeScript across all workspaces
- `npm run hooks` — once per clone: points git at `.githooks` (`core.hooksPath`), so every later commit runs the root node tests and typecheck; CI runs the full matrix
- Cross-repo RPC contract test (when modifying `background-terminal` or `subagent` host-facing events/commands): run `npm run test:byspace` (requires the sibling `../byspace` checkout; environment overrides are supported). On Windows, `npm run test:byspace` executes `%TEMP%\go-build*\pi.test.exe`, which local antivirus software (e.g., Huorong) may block with `Access is denied`.
- Windows worktrees reusing `node_modules` via `mklink /J`: unlink the junction with `cmd /c rmdir "<wt>\node_modules"` before `git worktree remove` (never `Remove-Item -Recurse`).
- Load-sensitive suite: subagent's tests spawn child Pi processes and git, so a spawn-heavy test file slows every file running beside it; read `subagent/vitest.config.ts` before adding one
- Commit bodies name the repo-level checks that were run and their outcome (`npm run test:byspace`), so a reviewer reading only the diff and the log can see them
- Budget evals (`evals/budget/`) — real Pi runs that measure the three active budget constants instead of guessing them (historically four, before `auto-compact` was removed; see ADR 0008): `node evals/budget/run.mjs` writes `docs/research/budget-eval.json`, `node evals/budget/goal.mjs` writes `docs/research/goal-eval.json`. They spawn the local `pi` binary (`PI_BIN` overrides) in a scratch workspace, so they cost tokens and are never part of `npm test`.
- Pi host API — reading its source, checking its behaviour, writing a `ctx.ui.custom` dialog, or fetching an RPC host's repo (pi-subagents, PASEO, BySpace) at a release ref: see `docs/agents/host-api.md`.

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues, driven with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles use their default label strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
