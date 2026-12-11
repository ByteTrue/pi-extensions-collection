# pi-extensions-collection

Extensions for [Pi coding agent](https://pi.dev), installed and updated as one git
package. Pi clones the repo, installs whatever dependencies the extensions declare,
and loads every entry in the root `pi` manifest.

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

`pi update git:github.com/ByteTrue/pi-extensions-collection` updates this package;
`pi update --extensions` updates all installed packages. Let running tasks finish,
update, then restart Pi so process-global managers also use the new code. Pi owns
that checkout: an update resets it to the fetched commit and removes untracked
files, so work in a separate checkout and load the file you are changing with `pi -e`.

Each extension is a top-level directory with its own `package.json`: the entry
file, tests, README, and a private manifest that holds its runtime dependencies and
the dev dependencies CI uses. Nothing is published to npm.

## Install

Tracks the current Pi release. CI installs `@earendil-works/pi-coding-agent@latest` and
`@earendil-works/pi-tui@latest` on Windows and Ubuntu, including real extension loading
before types and tests.

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Pin a tag or commit by appending its ref:
`pi install git:github.com/ByteTrue/pi-extensions-collection@<tag-or-commit>`.
Pinned installs use the extensions and behavior at that historical revision.

Installation clones the repo into Pi's package directory and runs `npm install`
there, so any package an extension imports resolves normally. Updating is
`pi update git:github.com/ByteTrue/pi-extensions-collection`: Pi fetches, resets
the checkout, and reinstalls dependencies.

The root `package.json` declares an `allowScripts` policy, because npm
blocks install scripts it has no decision about. It covers the two entries the local
embedding model brings in, and a project policy replaces a machine's `~/.npmrc`
`allow-scripts` list rather than merging with it.

`pi config` turns individual extensions off. The setting is a filter on the package
entry in `~/.pi/agent/settings.json`, for example
`-subagent/subagent.ts`; nothing is deleted.

## What is here

| Extension | What it does |
| --- | --- |
| [`background-terminal`](./background-terminal/) | `background_run` / `background_status` / `background_kill` tools plus the `/background` menu: pure-background execution whose exit wakes the agent with a `<shell>` notice; no lifetime by default, killed at session exit. Built-in `bash`/`powershell` stay untouched |
| [`bash-timeout`](./bash-timeout/) | Optional 120s default timeout for the built-in `bash`/`powershell` tools; explicit `timeout: 0` disables it and larger values are honored, and a `before_agent_start` section tells the model the default exists (two event hooks; registers no tools) |
| [`auto-compact`](./auto-compact/) | Large-window models compact at 400k tokens; registers no tools and no commands |
| [`compacted-history`](./compacted-history/) | `search_compacted_history`: keyword search over the original text compaction replaced. `/compacted-history-setup` downloads a local model; until then there is no semantic group |
| [`ask-user`](./ask-user/) | `ask_user` tool: single- or multi-select decision questions (required options), with an in-place multiselect checklist and back-navigation |
| [`goal`](./goal/) | `/goal`: one durable objective per session, continued automatically at Pi's settle boundary until `goal_done` with evidence; untrusted-objective wrapper, 50-round and 3-stall guards, background-work wait, restart pause |
| [`subagent`](./subagent/) | `subagent` / `subagent_status` / `subagent_steer` / `subagent_stop` plus `/subagent` and `/subagent-config`: isolated child sessions whose `<subagent>` result arrives as a new message; mid-run steering, live progress, budget guards, and opencode's built-in roles `general` and `explore` |

## Development

```bash
git clone https://github.com/ByteTrue/pi-extensions-collection
cd pi-extensions-collection
npm install                                  # only for typecheck + tests
npm run typecheck --workspaces --if-present
npm test
```

Try an extension straight from the checkout, without installing it:

```bash
pi -e ./goal/goal.ts
```

Run `npm install` first if you added a runtime dependency; Pi resolves it from the
checkout's `node_modules`.

`node scripts/check-manifest.mjs` fails when an extension directory has no entry in the
root `pi` manifest, or when an entry is not a file inside its extension directory. CI runs it
first, because a missing entry is silent: the extension never loads.

## Development workflow

Repository conventions and agent guidance start in [`AGENTS.md`](./AGENTS.md).
Specs and tasks live in GitHub Issues; see the [issue tracker conventions](./docs/agents/issue-tracker.md).
Domain terms are defined in [`GLOSSARY.md`](./GLOSSARY.md).
