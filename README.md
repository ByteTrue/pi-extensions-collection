<div align="center">

# 🧩 pi-extensions-collection

**Battle-tested extensions for the [Pi coding agent](https://pi.dev) — one install, six upgrades.**

[![CI](https://github.com/ByteTrue/pi-extensions-collection/actions/workflows/ci.yml/badge.svg)](https://github.com/ByteTrue/pi-extensions-collection/actions/workflows/ci.yml)
[![Pi](https://img.shields.io/badge/Pi-latest-blue)](https://pi.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](https://www.typescriptlang.org)
[![Stars](https://img.shields.io/github/stars/ByteTrue/pi-extensions-collection)](https://github.com/ByteTrue/pi-extensions-collection/stargazers)

</div>

> Background tasks that wake the agent when they finish. Goals that survive
> compaction. Loops that run on a schedule. Subagents you can steer mid-run.
> The pieces Pi leaves out, in one git package.

Pi clones this repo, installs the dependencies each extension declares, and
loads every entry in the root `pi` manifest. Nothing is published to npm, and
there is no build step.

### Highlights

- 🚀 **One command** installs all six extensions; `pi config` toggles each one
- 🎯 **Aligned with the best**: `goal` follows Codex's lifecycle, `loop`
  follows Claude Code's scheduler, `subagent` borrows opencode's roles
- 🪟 **Windows + Ubuntu CI** against the latest Pi, with real extension loading
  verified before types and tests
- 🔒 **No build step, no npm publishing** — what you read in the repo is what runs

## Install

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Pin a tag or commit by appending its ref:
`pi install git:github.com/ByteTrue/pi-extensions-collection@<tag-or-commit>`.

This package tracks the current Pi release: CI installs
`@earendil-works/pi-coding-agent@latest` and `@earendil-works/pi-tui@latest` on
Windows and Ubuntu, including real extension loading before types and tests.

### Update

```bash
pi update git:github.com/ByteTrue/pi-extensions-collection  # this package
pi update --extensions                                       # all packages
```

Let running tasks finish, update, then restart Pi so process-global managers
also pick up the new code.

> [!WARNING]
> Pi owns the installed checkout: an update resets it to the fetched commit and
> removes untracked files. Develop in a separate checkout and load the file you
> are changing with `pi -e`.

### Turn an extension off

`pi config` toggles individual extensions. The setting is a filter on the
package entry in `~/.pi/agent/settings.json` (for example
`-subagent/subagent.ts`); nothing is deleted.

## Extensions

Each extension is a top-level directory with its own `package.json`, entry
file, tests, and README. Follow the links for the full reference.

| Extension | What it does |
| --- | --- |
| [`background-terminal`](./background-terminal/) | Pure-background command execution: `background_run` returns immediately, and the exit wakes the agent with a `<shell>` notice. No lifetime cap; tasks are killed at session exit. Built-in `bash`/`powershell` stay untouched |
| [`bash-timeout`](./bash-timeout/) | Fixed, unconditional 120s timeout for the built-in `bash`/`powershell` tools — whatever `timeout` the model passes (including `0`, milliseconds, or huge guesses) is overwritten with 120; a `before_agent_start` section tells the model the kill is fixed and, when `background_run` is active, points longer commands there (two event hooks; registers no tools) |
| [`ask-user`](./ask-user/) | `ask_user` tool for single- or multi-select decision questions, with an in-place checklist and back-navigation |
| [`goal`](./goal/) | Codex-aligned **Session Goal**: one durable objective per session with a six-state lifecycle, token/wall-clock accounting, budget guards, and automatic continuation turns until completion is verified |
| [`loop`](./loop/) | Claude Code-aligned **Scheduled Loop** and **Self-Paced Wakeup**: recurring or one-shot prompts on a 5-field local-time cron schedule, dispatched only while the session is idle, with no catch-up |
| [`subagent`](./subagent/) | Isolated child sessions whose results arrive as new messages, with mid-run steering, live progress, budget guards, and the built-in `general` and `explore` roles |

## Development

```bash
git clone https://github.com/ByteTrue/pi-extensions-collection
cd pi-extensions-collection
npm install                                  # only for typecheck + tests
npm run hooks                                # once per clone: enable git hooks
npm run typecheck --workspaces --if-present
npm test
```

Try an extension straight from the checkout, without installing it:

```bash
pi -e ./goal/goal.ts
```

Run `npm install` first if you added a runtime dependency; Pi resolves it from
the checkout's `node_modules`.

Two checks worth knowing about:

- `node scripts/check-manifest.mjs` fails when an extension directory has no
  entry in the root `pi` manifest, or when an entry is not a file inside its
  extension directory. CI runs it first, because a missing entry is silent:
  the extension simply never loads.
- The root `package.json` declares an `allowScripts` policy, because npm blocks
  install scripts it has no decision about (currently denying `protobufjs`'s
  postinstall, reached through the `@earendil-works/pi-coding-agent` peer
  dependency). A project policy replaces a machine's `~/.npmrc` `allow-scripts`
  list rather than merging with it.

## Project docs

- [`AGENTS.md`](./AGENTS.md) — repository conventions and agent guidance
- [`GLOSSARY.md`](./GLOSSARY.md) — domain terms
- [`docs/adr/`](./docs/adr/) — architecture decision records
- [Issue tracker conventions](./docs/agents/issue-tracker.md) — specs and tasks
  live in GitHub Issues
