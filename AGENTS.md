# AGENTS.md

pi-extensions-collection: Pi coding-agent extensions installed as one git package. Each extension is an npm workspace (`ask-user`, `background-terminal`, `bash-timeout`, `goal`, `subagent`, `tool-groups`) with shared code in `shared/`. No build step, no npm publishing.

## Commands

- `npm test` — root gates (`scripts/*.test.mjs` and the package-load check), `typecheck`, plus every workspace's tests
- `npm run typecheck` — TypeScript across all workspaces
- `npm run hooks` — once per clone: commits then run `.githooks/pre-commit` (root node tests + typecheck); CI runs the full matrix
- Cross-repo RPC contract test (when modifying `background-terminal` or `subagent` host-facing events/commands): run `npm run test:byspace` (requires the sibling `../byspace` checkout; environment overrides are supported)
- `node scripts/with-pi.mjs <version> -- <command>` — run a command against another Pi release, then restore the locked install. Reading Pi's source, checking behaviour that differs between Pi releases, or fetching an RPC host's repo (pi-subagents, PASEO, BySpace) at a release ref: see `docs/agents/host-api.md`.

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues, driven with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles use their default label strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
