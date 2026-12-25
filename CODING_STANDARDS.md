# Coding Standards

Read during `/code-review`. Mechanical rules (manifest sync, install scripts decided in `allowScripts`, host-coupled identifiers, glossary avoid terms in paths, TypeScript types) are enforced by `npm test`.

## Dependency install scripts

npm runs only the install scripts the root `package.json#allowScripts` policy decides on; every other one is blocked, and the only report is a warning printed after the install finished. A dependency that grows a postinstall therefore lands that warning on every user's `pi update`, after the fact. `scripts/check-allow-scripts.mjs` fails first, in CI and in `npm test`, naming the package to decide on.

A `false` entry is a decision too: it records a script reviewed and refused. Only production dependencies count — the extension install is prod-only, and a script carried by a dev- or optional-only package (`fsevents`, reached through vitest's chokidar) runs nowhere on a user's machine.

The policy **replaces** a machine's `~/.npmrc` allowlist instead of merging with it: the root `package.json` layer wins outright for the whole install, so an entry that machine allows but this list omits stops running.

## Host-agnostic surfaces

Extensions expose state and control exclusively through Pi's native primitives:
- `ctx.ui.setStatus`, `ctx.ui.select`, `ctx.ui.input`, `ctx.ui.editor`, `ctx.ui.custom`
- pi-tui components inside a `ctx.ui.custom` dialog, painted with the injected `theme` only — never a pi-coding-agent theme helper, because those read a module-level singleton a second copy of the package never initialises
- Registered tools and their structured `details` payload
- Registered slash commands (`pi.registerCommand`)
- Session custom messages (`pi.sendMessage`) and `run-*` **Async Run** directories

Keep host-specific adaptation in the host consumer, never in the extension.

Spell a field name on these surfaces as the host ecosystem that consumes it spells it, even when the name matches a GLOSSARY _Avoid_ entry (the run-directory field `revivedFrom` beside **Continuation Message**). An avoid list binds the terms we coin in prose and in our own identifiers; a host's field name is a foreign identifier, and renaming it breaks the contract. Record a kept name next to the glossary term.

## Tool parameters

A registered tool refuses a parameter its schema does not declare. Models invent parameters, and one a tool accepts and drops is a silent wrong answer: the caller believes it asked for something. Refuse in the schema (`additionalProperties: false`) wherever the schema carries no strict-sampling constraint; where it must stay inside the strict subset (`ask-user`), refuse in `execute`. Every tool has a test that passes an unknown key and expects a failure.

## Host-dependent tests

Mock the host API in every test that asserts on its result, and cover each shape the API can return: see `shellConfig()` in `background-terminal/test-helpers.ts`. A test that reads the real host value passes on the machine it was written on and fails first on the host it never ran on. Tests that deliberately exercise the real host (the `real local shell` and `environment command transport` blocks in `background-terminal/execution.test.ts`) are the exception; keep them few and named for what they exercise.

Record every argument the code under test passes, dialog options included: a fake that drops them lets a broken contract pass every test — a `ctx.ui.custom` fake that ignored `options` let a dialog stop reporting its blocked status unnoticed.

Make every swallowed error reachable from a test: a path that catches, ignores or rewords a failure gets a test that makes the failure happen (a locked worktree, a missing commit identity, a command that refuses). An error path no test reaches is a path that reports success.

Never let two test files share a directory under the OS temp directory. Vitest runs test files in parallel workers, so one file's cleanup or sweep deletes another file's fixtures. Prefer injecting a per-test `mkdtempSync(join(tmpdir(), …))` root directly (`storageDir`, `orphanDir`, `agentDir`, `worktreeRoot`, `resultRoot`, or `supervisor` via `createBackgroundTerminalRuntime`, `BackgroundManager`, `createTaskCoordinator`, `createRpcRunner`, `createProcessSupervisor`, and the worktree helpers). Reserve `isolatedTmpdir()` (in `background-terminal/test-helpers.ts` and `subagent/test-helpers/isolated-tmpdir.ts`) with `afterAll(removeIsolatedTmpdir)` for tests that intentionally exercise default OS temp paths or default extension entry points; `scripts/check-tmpdir-isolation.test.mjs` enforces that boundary.

Assert on full command output by reading `task.outputPath` rather than the truncated `.tail` preview, because environment-dependent values such as `PATH` grow under nested `npm test` runs.

## Reviewing asynchronous and persisted state

For changes to asynchronous work or persisted state, trace the ordinary path and the relevant interruptions: failed writes, retry, process restart, and switching away from a session and back. Check what the owning session actually receives, what other sessions must not receive, and whether replay loses or duplicates a result. A flag or a file alone does not prove delivery.

Every `create*()` factory owns its own caches and tracking collections; reserve module-level collections strictly for production `/reload` keys.

## Contract and README co-update

When a change modifies a tool's parameters, tool `details` shape, slash command arguments, RPC status payload, a built-in tool interaction (`tool_call`, `tool_result`, or `context` hooks altering built-ins), or a boundary guarantee / deliberate limit documented in `<workspace>/README.md`, update `<workspace>/README.md` in the same diff. When removing an entire extension workspace, check `git grep <workspace-name>` (excluding `docs/research/` and historical `docs/adr/` entries) so root `AGENTS.md`, `evals/`, and other active docs do not retain stale workspace lists or constant counts.
