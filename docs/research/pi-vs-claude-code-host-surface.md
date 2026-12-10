# Pi vs Claude Code: host surface

- Status: research note (facts only, no decision)
- Date: 2026-12-10
- Scope: outside the agent model (subagents and skills are covered by another note), what Claude Code's host surface offers that Pi does not, and what Pi offers that Claude Code does not — hooks, plugins and marketplaces, slash commands, settings and permissions, sandboxing, MCP, memory, plan mode, background tasks and Monitor, checkpoints, output styles, status line, keybindings, themes, headless/SDK/CI, IDE and desktop integrations, environment variables, and everything else the documentation index surfaces.
- Method: primary sources only. Claude Code: every page of the documentation index at `code.claude.com/docs/llms.txt` (223 pages) fetched as Markdown on 2026-12-10, plus the `anthropics/claude-code` CHANGELOG (head **2.1.341**) and the mods type declarations `mods/types/claude-code.d.ts` on GitHub. Pi: the installed package `@earendil-works/pi-coding-agent` **1.9.0** (CHANGELOG entry `[1.9.0] - 2026-12-09`) — `README.md`, `docs/*.md`, and `dist/**/*.d.ts`. This repository's seven extensions were read as evidence of what the Pi extension API can already reach (each `README.md` plus an API-usage scan of each main source file).

Terms follow `GLOSSARY.md` where they apply (**Subagent Task**, **Async Run**, **Background Task**, **Compacted History**). "Matt's skills" are not in scope here.

Path shorthand used in the evidence column:

- `pi/docs/<page>.md` = `~/.pi/agent/install/releases/1.9.0/node_modules/@earendil-works/pi-coding-agent/docs/<page>.md`
- `pi/dist/<path>` = the same package's `dist/`
- `repo/<path>` = `C:/Users/byte/workspace/pi-extensions-collection/<path>`

Every claim is **DOCUMENTED** (official docs, source, or type declarations) unless the cell says **REPORTED** or **UNKNOWN**. Claude Code cells are documented as published on 2026-12-10 and carry the version the page names where one exists; Pi cells are documented at 1.9.0.

## Answer in brief

- **DOCUMENTED — The two hosts differ most in *declarative configuration*.** Claude Code's host surface is largely configured from files: 34 hook events with 5 handler types (`hooks.md`), 258 settings keys across 5 precedence levels (`settings-reference.md`, `settings.md`), 128 slash commands (`commands.md`), 431 environment variables (`env-vars.md`), plugins and marketplaces as JSON formats (`plugins/manifest-reference.md`, `plugins/marketplace-reference.md`). Pi's host surface is configured from files only for settings (75 documented rows, 2 scopes), keybindings (~90 ids), themes, skills, prompt templates, `mcp.json` and packages; everything else is TypeScript extension code (`pi/docs/extensions.md`).
- **DOCUMENTED — Pi has no permission system, no sandbox, and no managed-settings tier.** "Pi can read, change, and execute files with the permissions of the account that started it, and it does not ask for approval before every tool call" (`pi/docs/security.md`). Claude Code has 6 permission modes, allow/ask/deny rules with `Tool(specifier)` syntax, a workspace-trust dialog, an OS-enforced Bash sandbox, and 4 managed-settings delivery mechanisms (`permission-modes.md`, `permissions.md`, `sandboxing.md`, `managed-settings.md`). An extension can add a gate in Pi (`tool_call` returning `{ block: true }`, `ctx.ui.confirm`) but nothing in this repository does.
- **DOCUMENTED — Pi's extension API is broader than Claude Code's plugin "mods" in the terminal, narrower in lifecycle.** Pi registers 41 event names (`pi/dist/core/extensions/types.d.ts`: `ExtensionEvent` + `SessionEvent`; 41 `on(event: "…")` overloads) including provider-layer hooks (`before_provider_request`, `after_provider_response`, `provider_stream_event`), a full-transcript hook (`context_with_system`), structured system-prompt options, session-tree control, runtime provider/MCP/virtual-model registration, and TUI replacement points (custom editor, footer, header, widgets, overlays, tool/message/entry renderers, Markdown transformers). Claude Code's mods hook 20+ render sites and draw panes, but its *settings hooks* (34 events, 5 handler types, matchers, exit codes, JSON decisions, async) have no Pi equivalent at all.
- **DOCUMENTED — Claude Code ships many host capabilities Pi has no counterpart for**, including plan mode, checkpoints/`/rewind`, output styles, a status-line script, auto memory, `CLAUDE.md` imports and path-scoped rules, background Bash + Monitor, background sessions with a supervisor (`claude agents`), agent teams, dynamic workflows, scheduled tasks, channels, cross-session messaging, worktrees, LSP code intelligence, IDE extensions, a desktop app, and CI integrations. Several are deliberately tied to Anthropic's own backend or apps (section 16).
- **DOCUMENTED — Pi-only host capabilities** include virtual models with per-request routing state, runtime provider registration and unregistration, a wide subscription/provider set (ChatGPT/Codex, Copilot, Google AI Ultra, Kimi, Meta, SuperGrok, OpenCode Go, Z.AI, Qwen, Xiaomi), local llama.cpp model management, decision and image models callable from extensions, a shipped `codemode` tool and `tool_search`, tool-exposure modes with namespaces, built-in-tool override with per-slot renderer inheritance and pluggable remote operations, an RPC mode with an extension-UI subprotocol, a persisted session *tree*, program-status and program-resume terminal protocols, and extension-owned project-trust decisions.
- **DOCUMENTED — This repository already adds five host capabilities Pi lacks natively**: background shell tasks (`repo/background-terminal`), child agent sessions over RPC (`repo/subagent`), a durable goal loop (`repo/goal`), a structured question tool (`repo/ask-user`), and a foreground Bash timeout default (`repo/bash-timeout`); `repo/auto-compact` and `repo/compacted-history` extend existing Pi compaction.

## 1. How to read the matrix

Each row states one capability. The Claude Code column cites the page (and section) that owns the behaviour. The Pi column gives exactly one status token plus evidence:

| Token | Meaning |
| :- | :- |
| `native` | Pi 1.9.0 ships it; evidence is a `pi/docs` page and section |
| `extension API can add it` | Not shipped, but the extension API reaches it; the cell names the registration function, event, or API symbol and says **(docs)** or **(source only)** |
| `this repo already adds it` | One of this repository's seven extensions implements it; the cell names the package and the Pi API it uses |
| `missing` | Neither shipped nor reachable through the documented extension API |

Counts quoted below were measured from the fetched pages and the installed package on 2026-12-10: Claude Code 128 slash commands, 54 rows in the tools table, 34 hook events, 258 settings keys, 431 environment variables, 28 keybinding contexts and 139 distinct `namespace:action` names, 311 error entries; Pi 26 built-in commands, 41 extension event names, ~90 keybinding ids, 75 settings rows, 23 `PI_*` variables, 8 built-in tools plus 2 built-in-extension tools.

## 2. Hooks and lifecycle events

### 2.1 What Claude Code documents

**DOCUMENTED.** Configuration is three levels — event, matcher group, handler — defined in JSON settings files (`https://code.claude.com/docs/en/hooks.md#configuration`). Hook locations: `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, managed policy settings, a plugin's `hooks/hooks.json`, skill frontmatter, subagent frontmatter (`hooks.md#hook-locations`). Five handler types: `command`, `http`, `mcp_tool`, `prompt`, `agent` (`hooks.md#hook-handler-fields`); prompt and agent hooks are experimental and not every event supports them (`hooks.md#prompt-based-hooks`). 34 events (`hooks.md#hook-lifecycle`). Matchers are exact strings, `|`/`,` lists, or unanchored JavaScript regular expressions, with a per-event field to match on, plus an `if` field using permission-rule syntax (`hooks.md#matcher-patterns`, `#common-fields`). Output is exit codes (0 / 2 / other) plus JSON (`continue`, `stopReason`, `systemMessage`, `terminalSequence`, top-level `decision`/`reason`, `hookSpecificOutput`) with a per-event decision table (`hooks.md#exit-code-output`, `#json-output`, `#decision-control`). Async hooks (`async`, `asyncRewake`), `onFailure: "block"`, timeouts (600/30/60 s defaults), and `once` for skill frontmatter (`hooks.md#run-hooks-in-the-background`, `#block-the-action-when-a-hook-fails`, `#common-fields`).

### 2.2 Event mapping

| Claude Code event (`hooks.md#hook-lifecycle`) | Pi event (`pi/docs/extensions.md#events`, `pi/dist/core/extensions/types.d.ts`) |
| :- | :- |
| `SessionStart` | `session_start` (`reason: "startup" \| "reload" \| "new" \| "resume" \| "fork"`) |
| `Setup` | none |
| `UserPromptSubmit` | `input` (before expansion), then `before_agent_start` |
| `UserPromptExpansion` | `input` transform; expansion itself has no event |
| `PreSkillShellCommand` | none (Pi skills have no injected shell commands) |
| `PreToolUse` | `tool_call` (can block, can mutate `event.input`), preceded by `tool_execution_start` |
| `PermissionRequest` | none (no permission system); `tool_call` + `ctx.ui.confirm` is the nearest |
| `PermissionDenied` | none |
| `PostToolUse` / `PostToolUseFailure` | `tool_result` (can patch `content`, `details`, `structuredContent`, `isError`, `usage`), then `tool_execution_end` |
| `PostToolBatch` | `turn_end` (after assistant and tool-result messages are persisted) |
| `Notification` | `ui_prompt_start` / `ui_prompt_end` around blocking dialogs; `ctx.ui.notify` has no event |
| `MessageDisplay` | `message_update`, `pi.registerMarkdownTransformer`, `pi.registerMessageRenderer` |
| `SubagentStart` / `SubagentStop` | none natively (Pi ships no subagents) |
| `TaskCreated` / `TaskCompleted` | none (no task tools) |
| `Stop` / `StopFailure` | `agent_end`, `agent_before_settle` (actionable), `agent_settled` (final) |
| `TeammateIdle` | none |
| `InstructionsLoaded` | none (context files load without an event) |
| `ConfigChange` | none (settings need `/reload`; `ctx.reload()`) |
| `CwdChanged` / `DirectoryAdded` | none (a Pi session's working directory never changes) |
| `FileChanged` | none (an extension can watch files itself; example `file-trigger.ts`) |
| `WorktreeCreate` / `WorktreeRemove` | none |
| `PreCompact` / `PostCompact` | `session_before_compact`, `session_compact`, `session_compact_failed` |
| `PreModelSwitch` / `PostModelSwitch` | `model_select` (+ `thinking_level_select`), notification only |
| `Elicitation` / `ElicitationResult` | none (Pi does not support MCP elicitation) |
| `SessionEnd` | `session_shutdown` |

Pi-only events (no Claude Code settings-hook equivalent): `project_trust`, `resources_discover`, `mcp_servers_change`, `session_info_changed`, `session_before_switch`, `session_before_fork`, `session_before_tree`, `session_tree`, `before_agent_start`, `agent_start`, `agent_before_settle`, `agent_settled`, `ui_prompt_start`, `ui_prompt_end`, `turn_start`, `turn_end`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`, `context`, `context_with_system`, `before_provider_headers`, `before_provider_request`, `after_provider_response`, `provider_stream_event`, `cache_warming_decision`, `thinking_level_select`, `user_bash`.

### 2.3 Matrix

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Declarative hooks in settings files | 7 locations, 3-level JSON (`hooks.md#hook-locations`, `#configuration`) | **missing** — Pi has no hook configuration; `pi/docs/settings.md` has no hooks key, extensions are TypeScript modules (`pi/docs/extensions.md#writing-an-extension`) |
| Shell-command hook handler | `type: "command"`, exec form and shell form, `shell`, `args` (`hooks.md#command-hook-fields`) | **extension API can add it** — `pi.on(event, handler)` runs in-process JS; a handler can spawn processes with `pi.exec(command, args, options)` (`pi/docs/extensions.md#pi-onevent-handler`, `#piexeccommand-args-options`) (docs) |
| HTTP hook handler | `type: "http"`, headers with `allowedEnvVars`, allowlists (`hooks.md#http-hook-fields`, `#limit-http-hooks`) | **extension API can add it** — no HTTP handler type; a handler can call `fetch` with `ctx.signal` (`pi/docs/extensions.md#ctxsignal`) (docs) |
| MCP-tool hook handler | `type: "mcp_tool"` (`hooks.md#mcp-tool-hook-fields`) | **extension API can add it** — a handler can call `ctx.executeTool(name, args)` or `pi.getMcpServers()` (`pi/docs/extensions.md#calling-other-tools`, `#mcp-servers`) (docs) |
| Prompt / agent hook handlers | `type: "prompt"`, `type: "agent"` with `{ok, reason, impossible}` (`hooks.md#prompt-based-hooks`, `#agent-based-hooks`) | **extension API can add it** — `ctx.modelRegistry.streamSimple(model, context, options)` / `complete()` (`pi/docs/extensions.md#ctxmodelregistry--ctxmodel--ctxthinkinglevel--ctxscopedmodels`) (docs); no subagent primitive in the host |
| Event count | 34 (`hooks.md#hook-lifecycle`) | **native** — 41 event names (`pi/docs/extensions.md#events`; `pi/dist/core/extensions/types.d.ts` `ExtensionEvent` + `SessionEvent`, 41 `on(event: …)` overloads) |
| Matchers / `if` filters | per-event matcher field + permission-rule `if` (`hooks.md#matcher-patterns`, `#common-fields`) | **missing** as configuration; handlers filter in code, with typed narrowing via `isToolCallEventType` (`pi/docs/extensions.md#tool_call`) (docs) |
| Block a tool call | exit 2 or `permissionDecision: "deny"` (`hooks.md#pretooluse-decision-control`) | **native** — `tool_call` returns `{ block: true, reason?, terminate? }`; handler errors block the tool (fail-safe) (`pi/docs/extensions.md#tool_call`, `#error-handling`) |
| Allow / ask / defer a tool call | `permissionDecision: allow \| deny \| ask \| defer` (`hooks.md#pretooluse-decision-control`, `#defer-a-tool-call-for-later`) | **extension API can add it** — no allow/ask/defer result; a gate can open `ctx.ui.confirm()` / `ctx.ui.select()` itself (`pi/docs/extensions.md#ctxui`) (docs) |
| Rewrite tool input | `updatedInput` on `PreToolUse` and `PermissionRequest` (`hooks.md#decision-control`) | **native** — `tool_call` mutates `event.input` in place; later handlers see it; no re-validation (`pi/docs/extensions.md#tool_call`) |
| Rewrite tool output | `updatedToolOutput`, `updatedMCPToolOutput` (`hooks.md#posttooluse-decision-control`) | **native** — `tool_result` chains partial patches (`pi/docs/extensions.md#tool_result`) |
| Add context for the model | `additionalContext` (10,000-character cap) (`hooks.md#add-context-for-claude`) | **native** — `before_agent_start` returns a `message`; `pi.sendMessage()`; `context` / `context_with_system` edit the request (`pi/docs/extensions.md#before_agent_start`, `#context`, `#context_with_system`) |
| Keep the agent working | `Stop` `decision: "block"`; `TeammateIdle`; `TaskCompleted` (`hooks.md#stop-decision-control`) | **native** — `agent_before_settle` / `turn_end` append entries and return `continue: true` (`pi/docs/extensions.md#agent_start--agent_end--agent_before_settle--agent_settled`, `#turn_start--turn_end`) |
| Cancel a session operation | `ConfigChange`, `TaskCreated`, `WorktreeCreate` (`hooks.md#exit-code-2-behavior-per-event`) | **native** — `session_before_switch`, `session_before_fork`, `session_before_compact`, `session_before_tree` can cancel or customise (`pi/docs/extensions.md#session-events`) |
| Async / background hooks | `async: true`, `asyncRewake: true` (`hooks.md#run-hooks-in-the-background`) | **extension API can add it** — handlers are awaited; an extension starts its own background work after `session_start` (`pi/docs/extensions.md#long-lived-resources-and-shutdown`) (docs) |
| Hook timeouts and failure policy | `timeout`, `onFailure: "continue" | "block"` (`hooks.md#common-fields`, `#block-the-action-when-a-hook-fails`) | **missing** — no per-handler timeout or failure policy; documented behaviour is "extension errors are logged, agent continues", except `tool_call` (`pi/docs/extensions.md#error-handling`) |
| Hook input fields | `session_id`, `prompt_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `permission_mode`, `effort`, `agent_id`, `agent_type` (`hooks.md#common-input-fields`) | **native** — `ctx.cwd`, `ctx.mode`, `ctx.hasUI`, `ctx.model`, `ctx.thinkingLevel`, `ctx.signal`, `ctx.sessionManager` (`getSessionId()`, `getSessionFile()`, `getCwd()`, `getEntries()`, `getBranch()`, `getTree()`), `ctx.getContextUsage()` (`pi/docs/extensions.md#extensioncontext`); no `permission_mode` (none exists) |
| Path placeholders and env for hooks | `${CLAUDE_PROJECT_DIR}`, `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `CLAUDE_ENV_FILE` (`hooks.md#reference-scripts-by-path`, `#persist-environment-variables`) | **missing** as hook placeholders; shell tools instead receive `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL` (`pi/docs/environment-variables.md#shell-tool-session-environment`) |
| Hooks in skill / subagent frontmatter | yes (`hooks.md#hooks-in-skills-and-agents`) | **missing** — Pi skill frontmatter is the Agent Skills field set (`pi/docs/skills.md#write-portable-frontmatter`) |
| `/hooks` browser and `disableAllHooks` | yes (`hooks.md#the-hooks-menu`, `#disable-or-remove-hooks`) | **missing** — nearest are `pi config` (enable/disable resources) and `--no-extensions` (`pi/docs/packages.md#select-package-resources`, `pi/docs/cli.md#resource-options`) |
| Terminal notification from a hook | `terminalSequence` allowlist (`hooks.md#emit-terminal-notifications`) | **extension API can add it** — `ctx.ui.notify()`, `ctx.ui.setTitle()`, and the Program Status protocol (`pi/docs/extensions.md#widgets-status-and-footer`; `pi/docs/terminal-setup.md#program-status`) (docs) |
| In-process JS hooks that draw UI | mods: `register(on)`, `$.ui` panes/bands/placed rows/backdrops, render sites, elements, `$.model`, `$.process`, `$.fs`, `$.http`, `$.store` (`plugins/mods/overview.md`, `plugins/mods/reference.md`) | **native** — extensions are in-process TypeScript with `ctx.ui.custom()` (overlays), `setWidget`, `setFooter`, `setHeader`, `setEditorComponent`, `registerToolRenderer`, `registerMessageRenderer`, `registerEntryRenderer`, `registerMarkdownTransformer`, `addAutocompleteProvider`, `onTerminalInput` (`pi/docs/extensions.md#custom-ui`, `pi/docs/tui.md`); no capability-declaring API surface — extensions use Node APIs directly (`pi/docs/extensions.md#available-imports`) |
| Hook capability listing before install | `claude plugin validate` prints `hooks:` and `calls:` (`plugins/mods/overview.md#list-what-a-mod-does-before-you-install-one`) | **missing** |

## 3. Plugins, marketplaces, packages

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Installable unit with a manifest | plugin directory, optional `.claude-plugin/plugin.json`; `name` required; `displayName`, `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords`, `metadata`, `defaultEnabled`, `dependencies`, `engines`, `network`, `userConfig`, `types`, `channels`, component path keys, `experimental` (`plugins/manifest-reference.md#fields`) | **native** — a Pi package is a directory or npm package with a `pi` key in `package.json` (`extensions`, `skills`, `prompts`, `themes`, `changelogPath`, `image`, `video`) or conventional directories (`pi/docs/packages.md#create-a-package`) |
| What the unit can bundle | skills, commands, agents, hooks, a hooks module (mod), MCP servers, LSP servers, `bin/` executables on the Bash `PATH`, themes, output styles, channels, monitors, workflows, evals (`plugins/manifest-reference.md#standard-layout`) | **native** for extensions, skills, prompts, themes (`pi/docs/packages.md#create-a-package`); MCP servers via `pi.registerMcpServer()` inside an extension (`pi/docs/extensions.md#mcp-servers`) (docs); output styles, monitors, workflows, LSP servers, channels and `bin/` are **missing** |
| Marketplace catalogue format | `.claude-plugin/marketplace.json` with `name`, `owner`, `plugins[]`; 7 plugin source types (relative path, `github`, `url`, `git-subdir`, `npm`, `archive`, `command`); marketplace source types `url`, `github`, `git`, `file`, `directory`, `settings` plus policy-only `hostPattern`, `pathPattern`, `skills-dir`; reserved names; `strict`; `renames`; `forceRemoveDeletedPlugins`; `allowCrossMarketplaceDependenciesOn` (`plugins/marketplace-reference.md`) | **missing** — no marketplace file; sources are `npm:`, `git:`, a URL, or a local path (`pi/docs/packages.md#choose-a-source`); a package gallery exists at `pi.dev/packages` via the `pi-package` keyword (`pi/docs/packages.md#create-a-package`) |
| Install scopes | user / project / local (`plugins/overview.md#understand-install-scopes`) | **native** — personal `~/.pi/agent/settings.json` or project `.pi/settings.json` (trust-gated), plus `-e` for one invocation (`pi/docs/packages.md#install-and-manage-packages`) |
| Versioning and updates | computed version per source type, manifest `version` pins users, background auto-update pass, `/reload-plugins`, `claude plugin update`, `engines` semver range, dependency constraints (`plugins/loading.md#versions-and-updates`, `plugins/dependencies.md`) | **native** — npm versions and git tags/commits are pinned; `pi update [--extensions\|--models\|--all]`; package changelog shown after an update (`pi/docs/packages.md#choose-a-source`, `#show-a-changelog`, `pi/docs/cli.md#update-pi-or-packages`) |
| Plugin CLI | `claude plugin init/install/uninstall/enable/disable/update/list/details/configure/restore-set-aside/prune/eval/eval init/tag/test/validate` and `claude plugin marketplace add/list/remove/update` (`plugins/cli-reference.md`) | **native** — `pi install`, `pi remove`, `pi uninstall`, `pi list`, `pi update`, `pi config` (`pi/docs/cli.md#package-commands`) |
| Validation, evals, plugin tests | `claude plugin validate [--strict]`, `claude plugin eval`, `claude plugin test` with a test kit (`plugins/cli-reference.md`, `plugin-evals.md`, `plugins/mods/test.md`) | **missing** — no validator or eval runner; `pi/docs/extensions.md#examples-reference` is the implementation reference |
| Plugin user-configuration dialog | `userConfig` with typed fields, `sensitive` storage, `options` pickers (`plugins/manifest-reference.md#user-configuration`) | **extension API can add it** — `ctx.ui.input()` / `select()` / `confirm()` plus `pi.getSettings()` (`pi/docs/extensions.md#ctxui`, `#pigetsettings`) (docs) |
| Plugin-declared monitors | `experimental.monitors` / `monitors/monitors.json`, `when: "always" | "on-skill-invoke:<skill>"` (`plugins/manifest-reference.md#monitors`) | **extension API can add it** — an extension can run a process and call `pi.sendMessage()` per line (`pi/docs/extensions.md#pi-sendmessagemessage-options`) (docs) |
| Organisation controls for plugins | `strictKnownMarketplaces`, `blockedMarketplaces`, `strictPluginOnlyCustomization`, `allowManagedHooksOnly`, `disableCommandPluginSources`, `pluginSuggestionMarketplaces`, `pluginTrustMessage` (`plugins/org.md`, `settings-reference.md`) | **missing** |
| Plugin trust review | `plugins/security.md`: tiers by marketplace name, trust warning, integrity checks, telemetry | **native** — `pi/docs/security.md`: extensions run with full OS permissions; project trust gates which project resources load |

## 4. Slash commands, prompt templates, skills as commands

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Built-in commands | 128 (`commands.md#all-commands`), including bundled skills and workflows marked in the table | **native** — 26 (`pi/docs/slash-commands.md`) |
| Markdown-defined commands | `commands/*.md` (skill frontmatter minus `name` and `paths`) and skills (`claude-directory.md#frontmatter-fields-by-file`) | **native** — prompt templates in `prompts/*.md` with `description` and `argument-hint` frontmatter (`pi/docs/prompt-templates.md#create-a-template`) |
| Argument substitution | `$ARGUMENTS`; text after the command name becomes arguments; up to six skills chained in one message (`commands.md`, `skills.md`) | **native** — `$1`, `$@`, `$ARGUMENTS`, `${1:-default}`, `${@:-default}`, `${@:N}`, `${@:N:L}`, shell-like quoting (`pi/docs/prompt-templates.md#use-a-template`) |
| Code-registered commands | mods can add a `/command` that runs a function with no Claude turn (`plugins/mods/api.md#add-a-command-or-a-tool`) | **native** — `pi.registerCommand(name, { description, handler, getArgumentCompletions })`; duplicate names get `/name:1`, `/name:2`; `pi.getCommands()` (`pi/docs/extensions.md#piregistercommandname-options`, `#pigetcommands`) |
| Command queueing while the agent works | commands queue; `/status`, `/tasks`, `/usage` run immediately; dialog commands open immediately in fullscreen (`commands.md`) | **native** — steering and follow-up queues with `steeringMode` / `followUpMode` and `app.message.followUp` / `app.message.dequeue` (`pi/docs/settings.md#interaction`, `pi/docs/keybindings.md#display-and-message-queue`) |
| MCP prompts as commands | `/mcp__<server>__<prompt>` (`mcp.md#use-mcp-prompts-as-commands`) | **missing** — `pi/docs/mcp.md` documents no prompt support |
| Command menu / completion | `/` menu with fuzzy matching and hidden commands (`commands.md#how-the-command-menu-matches-what-you-type`) | **native** — `/` search in the editor plus `ctx.ui.addAutocompleteProvider()` (`pi/docs/extensions.md#autocomplete-providers`) |
| Skills as commands | skills run as `/name`; bundled skills included (`commands.md`, `skills.md`) | **native** — `/skill:name`, controlled by `enableSkillCommands`; `disable-model-invocation` frontmatter (`pi/docs/skills.md#understand-how-skills-load`) |
| `!` shell mode | `!` prefix, history and path completion, `Ctrl+B` backgrounding (`interactive-mode.md#shell-mode-with-prefix`) | **native** — `!` / `!!` editor commands, interceptable through the `user_bash` event (`pi/docs/extensions.md#user_bash`) |
| `@` file mentions | files and MCP resources, plus live sessions when cross-session messaging is on (`interactive-mode.md#quick-commands`, `mcp.md#reference-mcp-resources`) | **native** — `@path` prompt arguments and file references (`pi/docs/cli.md#invocation-and-output`); MCP resources are reached through tools, not `@` (`pi/docs/mcp.md#use-resources`) |

## 5. Settings, permissions, sandboxing, trust

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Settings files and precedence | 5 levels: managed, command line (`--settings`), project local, shared project, user; lists merge; a few security keys honour the restrictive value from a lower scope (`settings.md#settings-precedence`, `#exceptions-to-managed-settings-precedence`) | **native** — 2 scopes: `<agent-dir>/settings.json` and `.pi/settings.json`; project overrides agent-directory settings, resource lists combine (`pi/docs/configuration.md`, `pi/docs/settings.md`) |
| Settings key count | 258 (`settings-reference.md#settings-index`) with a published JSON schema | **native** — 75 documented rows, `$schema: https://pi.dev/schemas/settings.schema.json` (`pi/docs/settings.md`) |
| Managed / server-managed settings | 4 delivery mechanisms (server-managed, MDM/OS policy, file, HKCU), managed-only keys, `policyHelper`, hourly polling (`managed-settings.md`, `server-managed-settings.md`) | **missing** |
| Permission rules | allow / ask / deny with `Tool(specifier)` syntax, deny then ask then allow, per-tool rules for Bash (compound commands, wrappers, read-only set, redirections), Read/Edit (path patterns, symlinks, network paths), WebFetch domains, `mcp__server__tool`, `Agent(name)`, `Cd` (`permissions.md`) | **missing**; **extension API can add it** — `tool_call` block/mutate, `ctx.ui.confirm()`, `pi.getAllTools()` annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `ctx.cwd` (`pi/docs/extensions.md#tool_call`, `#tool-exposure`, `#ctxui`; `pi/dist/core/extensions/types.d.ts` `ToolAnnotations`) (docs + source) |
| Permission modes | `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`; `Shift+Tab` cycle; `--permission-mode`; `permissions.defaultMode`; disable keys (`permission-modes.md`) | **missing** — "Pi ships with powerful defaults but skips features like sub-agents and plan mode" (`pi/README.md`) |
| Auto mode classifier | a separate classifier model reviews actions; server-side review is available on direct Anthropic connections and cloud providers (`permission-modes.md#eliminate-permission-prompts-with-auto-mode`, `#server-side-classifier-review`) | **missing** |
| Permission prompt with a comment field | `Tab` on Yes/No attaches a note delivered to Claude (`permissions.md#add-a-comment-when-you-answer-a-permission-prompt`) | **missing**; **extension API can add it** — `ctx.ui.confirm/select/input/editor` with `blocked: { kind: "permission" }` (`pi/docs/extensions.md#custom-ui`, `pi/docs/tui.md#use-custom-screens-and-overlays`) (docs) |
| Protected paths and critical paths | per-mode rules for writes to `.git`, `.claude`, shell rc files, etc.; recognised `rm`/`rmdir` critical-path removals that no allow rule or hook approves (`permission-modes.md#protected-paths`, `#critical-paths`) | **missing**; **extension API can add it** — example `protected-paths.ts` (`pi/docs/extensions.md#examples-reference`) (docs) |
| Workspace trust | trust dialog keyed on the repository root; gates `permissions.allow`, `additionalDirectories`, `extraKnownMarketplaces`, subagent frontmatter hooks, `.mcp.json` approvals; `-p` counts as accepted (`permissions.md#project-allow-rules-and-workspace-trust`, `#what-runs-before-you-trust-a-folder`) | **native** — project trust gates `.pi/settings.json`, `.pi/mcp.json`, `.pi/extensions\|skills\|prompts\|themes`, `.pi/SYSTEM.md\|APPEND_SYSTEM.md`, project `.agents/skills`; `defaultProjectTrust`, `--approve`/`--no-approve`, saved `trust.json` (`pi/docs/security.md#understand-project-trust`) |
| Extension-owned trust decision | not documented for Claude Code (UNKNOWN) | **native** — `project_trust` handler returns `{ trusted: "yes" \| "no" \| "undecided", remember? }`; the first yes/no wins (`pi/docs/extensions.md#project_trust`) |
| Sandboxed shell | OS-enforced sandbox (Seatbelt / bubblewrap) for Bash, PowerShell and Monitor commands; filesystem and network isolation; auto-allow mode; `excludedCommands`; unsandboxed retry; credential hiding and masking; org enforcement (`sandboxing.md`) | **missing** — Pi documents whole-process isolation instead: plain Docker, Docker Sandboxes, OpenShell, Gondolin (`pi/docs/containerization.md`, `pi/docs/security.md#choose-how-to-run-pi`) |
| Routing built-in tools into an isolated backend | not documented as a host feature (UNKNOWN); `sandbox-environments.md` covers containers and the sandbox runtime | **native** — pluggable tool operations (`ReadOperations`, `BashOperations`, …) and `create*ToolDefinition()`, with a Gondolin micro-VM example (`pi/docs/extensions.md#remote-execution`, `pi/docs/containerization.md#route-tools-through-gondolin`) |
| Additional working directories | `--add-dir`, `/add-dir`, `permissions.additionalDirectories`, `blockReadsOutsideWorkingDirectories`, `blockWritesOutsideWorkingDirectories` (`permissions.md#working-directories`) | **missing** — a session's working directory is fixed (`pi/docs/sessions.md#continue-or-switch-sessions`) |
| `/cd` with `Cd` rules | yes (`permissions.md#cd`) | **missing** |
| Settings hot reload | file watcher plus `ConfigChange` hook (`settings.md#when-edits-take-effect`) | **native** — `/reload` reloads keybindings, extensions, skills, templates, themes and context files; `ctx.reload()` from a command (`pi/docs/slash-commands.md`, `pi/docs/extensions.md#ctxreload`) |
| Settings UI and diagnostics | `/config` (plus `key=value`), `/status`, `claude doctor`, `/context` (`settings.md`, `debug-your-config.md`) | **native** — `/settings`, `pi config`, `/session`, `/debug` (`pi/docs/slash-commands.md`, `pi/docs/packages.md#select-package-resources`, `pi/docs/usage.md#collect-diagnostic-information`) |

## 6. MCP

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Transports | HTTP, SSE, local stdio, WebSocket (`mcp.md#installing-mcp-servers`) | **native** — stdio and streamable HTTP; `sse` is rejected (`pi/docs/mcp.md#mcp-servers`) |
| Scopes and precedence | local, project (`.mcp.json`), user, plugin-provided, claude.ai connectors, managed; whole-entry precedence by scope (`mcp.md#mcp-installation-scopes`, `#scope-hierarchy-and-precedence`) | **native** — `~/.pi/agent/mcp.json` and `.pi/mcp.json` (trust-gated), plus extension-registered servers (`pi/docs/mcp.md`, `pi/docs/extensions.md#mcp-servers`) |
| OAuth | 401/403 detection, refresh, fixed callback port, pre-configured credentials, metadata override, scope restriction, `headersHelper`, gateway sign-in (`mcp.md#authenticate-with-remote-mcp-servers`) | **native** — CIMD or dynamic client registration, `callbackPort`/`callbackUrl`, `clientName`, `clientRegistration`, `authServerMetadataUrl`, `scope`, tokens in `~/.pi/agent/mcp-auth.json`, provider-token `auth` (`pi/docs/mcp.md#authenticate-with-oauth`, `#send-a-provider-token-instead-of-oauth`) |
| Tool naming and gating | `mcp__<server>__<tool>`, plugin-scoped names, permission rules, `_meta["anthropic/requiresUserInteraction"]`, "safe to call twice" marker (`mcp.md`, `permissions.md#mcp`) | **native** — `mcp__<server>__<tool>` with name sanitising; every call passes the tool pipeline so `tool_call`/`tool_result` handlers apply; annotations exposed through `pi.getAllTools()` (`pi/docs/mcp.md#permissions`) |
| Tool search / deferred loading | `ToolSearch`, `ENABLE_TOOL_SEARCH`, per-server defer/exempt, description limits (`mcp.md#scale-with-mcp-tool-search`) | **native** — built-in `tool_search` extension plus `exposure` (`codemode`, `deferred`, `direct`, `hidden`) and per-tool `toolExposure` patterns (`pi/docs/mcp.md#control-tool-exposure`) |
| Resources | `@server:protocol://path` mentions, `ListMcpResourcesTool`, `ReadMcpResourceTool`, MCP Apps UI resources (`mcp.md#use-mcp-resources`) | **native** — `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`; MCP Apps `ui://` resources omitted (`pi/docs/mcp.md#use-resources`) |
| Prompts as commands | yes (`mcp.md#use-mcp-prompts-as-commands`) | **missing** |
| Elicitation | `Elicitation` / `ElicitationResult` hooks and dialogs (`mcp.md#respond-to-mcp-elicitation-requests`) | **missing** — "fails tool calls that ask for other input (elicitation or sampling), which pi does not support" (`pi/docs/mcp.md#protocol-versions`) |
| Sampling | not found in the pages read (UNKNOWN) | **missing** (same sentence as above) |
| Server-side MCP tasks | long-running jobs on the server, with resume rules (`mcp.md#mcp-tasks-that-run-on-the-server`, `#mcp-tasks-for-server-authors`) | **missing** — no tasks section in `pi/docs/mcp.md` |
| Dynamic tool lists, reconnection, backgrounding, timeouts | yes (`mcp.md#dynamic-tool-updates`, `#automatic-reconnection`, `#automatic-backgrounding-of-long-tool-calls`, `#time-limits-on-mcp-tool-calls`) | **native**, narrower — tool-list changes followed, reconnect on next call, two retries on 408/429/5xx, per-server `timeout`, stdio stop via stdin close then SIGTERM then SIGKILL (`pi/docs/mcp.md#inspect-or-change-a-server`) |
| Channels (server pushes into the session) | research preview; Telegram, Discord, iMessage; requires Anthropic auth (`channels.md`, `channels-reference.md`) | **missing** — server logging notifications are written to `~/.pi/agent/mcp.log` instead (`pi/docs/mcp.md#inspect-or-change-a-server`) |
| Skills from MCP servers | yes (`mcp.md#use-skills-from-mcp-servers`) | **missing** |
| Claude Code as an MCP server | yes (`mcp.md#use-claude-code-as-an-mcp-server`) | **missing** |
| Output limits | `MAX_MCP_OUTPUT_TOKENS`, per-tool raise, images in results (`mcp.md#mcp-output-limits-and-warnings`) | **native** — text over 20 KB arrives with its middle removed and a temp-file path; codemode scripts get the full `CallToolResult` (`pi/docs/mcp.md#control-tool-exposure`) |
| Managed MCP | `managed-mcp.json`, `managedMcpServers`, `allowedMcpServers`, `deniedMcpServers` (`managed-mcp.md`) | **missing** |
| Protocol revisions | not stated in the pages read (UNKNOWN) | **native** — MCP `2026-07-28` stateless revision, `"protocol": "2026-07-28"`, and a `server/discover` fallback for servers that reject `initialize` (`pi/docs/mcp.md#protocol-versions`) |
| Replacing the built-in MCP support | not documented (UNKNOWN) | **native** — an extension that registers `/mcp` replaces the built-in support; `"extensions": ["-builtin:mcp"]` disables it (`pi/docs/mcp.md#replace-the-built-in-mcp-support`, `pi/docs/settings.md#resources`) |

## 7. Memory and instruction files

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Instruction-file hierarchy | managed policy, user `~/.claude/CLAUDE.md`, project `./CLAUDE.md` or `./.claude/CLAUDE.md`, local `./CLAUDE.local.md`; subdirectory files load on demand; all concatenated (`memory.md#choose-where-to-put-claude-md-files`, `#how-claude-md-files-load`) | **native** — `<agent-dir>/AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`, plus the working directory and its parents; `AGENTS.override.md` replaces the others in the same directory; discovery does not require project trust (`pi/docs/configuration.md#context-files`) |
| `@path` imports | relative and absolute imports, depth 4, external-import approval dialog (`memory.md#import-additional-files`) | **missing** — no import syntax in `pi/docs/configuration.md` or `pi/docs/how-pi-works.md` |
| Rules directory and path-scoped rules | `.claude/rules/*.md`, `paths` frontmatter, symlinks, user-level rules (`memory.md#organize-rules-with-claude/rules`) | **missing** natively; **extension API can add it** — example `claude-rules.ts` loads rules from files on `session_start` and `before_agent_start` (`pi/docs/extensions.md#examples-reference`) (docs) |
| `AGENTS.md` support | read by the built-in `cc-plugin-agents-md` mod when no `CLAUDE.md` is present; `Project instructions` setting (`memory.md#agents-md`) | **native** — `AGENTS.md` is Pi's primary context file (`pi/docs/configuration.md#context-files`) |
| Auto memory | `MEMORY.md` index plus topic files per project, 200 lines / 25 KB loaded, four note types, `autoMemoryEnabled`, `autoMemoryDirectory`, subagent memory (`memory.md#auto-memory`) | **missing** — `repo/compacted-history` searches **Compacted History** instead, which is a different capability (`repo/compacted-history/README.md`) |
| System-prompt control | system prompt not published; `--system-prompt` / `--append-system-prompt`; output styles; `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT` (`settings.md#change-a-setting`, `cli-reference.md#system-prompt-flags`, `output-styles.md`) | **native** — `SYSTEM.md` (replace) and `APPEND_SYSTEM.md` (append) at agent-dir and project scope, `--system-prompt`, `--append-system-prompt` (`pi/docs/configuration.md`, `pi/docs/cli.md#prompts-and-process`) |
| Structured system-prompt editing | not documented as a host API; mods can invalidate `prompt.section` and `tool.describe` with `breakPromptCache` (`plugins/mods/reference.md`) | **native** — `before_agent_start` exposes mutable `systemPromptOptions` (`sections`, `selectedTools`, `promptGuidelines`, …); Pi diffs sections and appends a patch message; `forceSystemPrompt` replaces the prompt (`pi/docs/extensions.md#before_agent_start`) |
| Memory UI | `/memory` lists files and toggles auto memory; `/context [all]` shows what loaded (`memory.md#view-and-edit-with-memory`, `commands.md`) | **native** — footer context usage, `/session` statistics, `ctx.getContextUsage()`, `ctx.getSystemPrompt()` (`pi/docs/usage.md`, `pi/docs/extensions.md#ctxgetcontextusage`) |
| HTML comments stripped from memory files | yes (`memory.md#how-claude-md-files-load`) | **missing** (not documented) |

## 8. Plan mode, background work, Monitor, checkpoints

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Plan mode | `plan` permission mode, `EnterPlanMode` / `ExitPlanMode` tools, `/plan`, approval prompt with three options, `Ctrl+G` plan editing, `plansDirectory` (`permission-modes.md#analyze-before-you-edit-with-plan-mode`, `tools-reference.md`) | **missing** natively; **extension API can add it** — Pi ships a `plan-mode/` example described as "Full plan mode implementation" using all event types, `registerCommand`, `registerShortcut`, `registerFlag`, `setStatus`, `setWidget`, `sendMessage`, `setActiveTools` (`pi/docs/extensions.md#examples-reference`) (docs) |
| Background shell commands | `run_in_background`, `Ctrl+B`, output file read with `Read`, `/tasks`, 5 GB cap, auto-background at timeout, time limits in unattended sessions, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` (`interactive-mode.md#background-bash-commands`, `tools-reference.md#background-commands`) | **this repo already adds it** — `repo/background-terminal` registers `background_run`, `background_status`, `background_kill` and `/background`, streams output to a file, and delivers exit notices with `pi.sendMessage()` and `pi.registerMessageRenderer("background-exit")` (`repo/background-terminal/README.md`, `repo/background-terminal/background-terminal.ts`) |
| Monitor tool | background command whose output lines feed Claude, or a WebSocket source; 5-minute default deadline (30 max); Bash permission rules apply; plugin monitors (`tools-reference.md#monitor-tool`) | **missing**; **extension API can add it** — no line-streaming watch in Pi; an extension would combine process spawning with `pi.sendMessage()` (`pi/docs/extensions.md#pi-sendmessagemessage-options`) (docs) |
| Background sessions and an agent view | `claude agents`, supervisor process, dispatch / peek / attach, `claude --bg`, `/background`, `/fork`, `claude attach`, `claude daemon`, `claude agents --json`, state under `~/.claude/jobs`, `disableAgentView` (`agent-view.md`) | **missing**; **this repo already adds it** for child sessions only — `repo/subagent` spawns `pi --mode rpc` children and tracks runs (`repo/subagent/README.md`, `repo/subagent/subagent.ts`); no supervisor or multi-session view |
| Checkpoints and rewind | per-prompt checkpoints, 100 snapshots, `/rewind` menu (restore code and/or conversation, summarize from/up to here), `fileCheckpointingEnabled`, documented limits (`checkpointing.md`) | **missing**; **extension API can add it** — example `git-checkpoint.ts` uses `turn_start`, `tool_result`, `agent_settled`, `session_before_fork` and `pi.exec` (`pi/docs/extensions.md#examples-reference`) (docs); Pi's session tree gives conversation-level rewind natively (`pi/docs/sessions.md#choose-how-to-branch`) |
| Task list / todo tools | `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`, `TodoWrite`, `Ctrl+T`, `TaskCreated`/`TaskCompleted` hooks (`tools-reference.md#task-tool-availability`, `interactive-mode.md#task-list`) | **missing**; **extension API can add it** — example `todo.ts` with branch-aware state in tool `details` (`pi/docs/extensions.md#examples-reference`) (docs) |
| Queueing messages while the agent works | queue, send now with `Ctrl+Enter`, take back (`interactive-mode.md#queue-messages-while-claude-works`) | **native** — steering and follow-up queues (`pi/docs/how-pi-works.md#agent-loop`, `pi/docs/settings.md#interaction`) |
| Side questions without touching the transcript | `/btw` (`interactive-mode.md#side-questions-with-btw`) | **missing**; **extension API can add it** — a command or tool calling `ctx.modelRegistry.complete()` without session entries (`pi/docs/extensions.md#ctxmodelregistry--ctxmodel--ctxthinkinglevel--ctxscopedmodels`) (docs) |
| Prompt suggestions and "You should know" | `promptSuggestions`, side-agent notes (`interactive-mode.md#prompt-suggestions`, `#you-should-know-suggestions`) | **missing**; **extension API can add it** — `ctx.ui.addAutocompleteProvider()`, `ctx.ui.setWidget()` (`pi/docs/extensions.md#autocomplete-providers`, `#widgets-status-and-footer`) (docs) |
| A durable objective that keeps the session working | `/goal` with a model-checked completion condition (`goal.md`) | **this repo already adds it** — `repo/goal` implements the loop at `agent_before_settle`, injects a `<goal>` section in `before_agent_start`, and registers `goal_done` (`repo/goal/README.md`, `repo/goal/goal.ts`) |
| Structured questions to the user | `AskUserQuestion` tool (`tools-reference.md#askuserquestion-tool-behavior`) | **this repo already adds it** — `repo/ask-user` registers `ask_user` on `ctx.ui.select`, `ctx.ui.custom`, `ctx.ui.editor` (`repo/ask-user/README.md`, `repo/ask-user/ask-user.ts`) |

## 9. Terminal surface

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Status line | `statusLine` command with JSON on stdin (model, workspace, cost, context window, rate limits, prompt cache, session id, version, output style, vim, …), `padding`, `refreshInterval`, multi-line, ANSI colours, OSC 8 links, `COLUMNS`/`LINES` (`statusline.md`) | **missing** as a script contract; **extension API can add it** — `ctx.ui.setStatus(key, text)` and `ctx.ui.setFooter(factory)`, with examples `status-line.ts` and `custom-footer.ts` (`pi/docs/extensions.md#widgets-status-and-footer`, `#examples-reference`) (docs) |
| Output styles | 5 built-in styles plus custom Markdown with `name`, `description`, `keep-coding-instructions`, `force-for-plugin`; `/output-style`; `outputStyle` setting; plugin styles (`output-styles.md`) | **missing**; **extension API can add it** — `before_agent_start` system-prompt options or a forced prompt, as in example `pirate.ts` (`pi/docs/extensions.md#before_agent_start`, `#examples-reference`) (docs) |
| Keybindings file | `~/.claude/keybindings.json`: 28 contexts, 139 distinct `namespace:action` names, chords, `null` to unbind, reserved keys, hot reload, JSON schema (`keybindings.md`) | **native** — `<agent-dir>/keybindings.json` maps ~90 namespaced ids (`app.*`, `tui.*`) to keys or lists; empty list disables; `/reload` applies; `/hotkeys` lists them (`pi/docs/keybindings.md`); no contexts or chords documented |
| Extension-registered shortcuts | mods receive keys through `ui.key` and pane contexts (`plugins/mods/reference.md`, `keybindings.md#contexts`) | **native** — `pi.registerShortcut(shortcut, { description, handler })` (`pi/docs/extensions.md#piregistershortcut-shortcut-options`) |
| Themes | built-in presets (`dark`, `light`, daltonized, ANSI) plus custom JSON with `base` and `overrides` tokens, hot reload, `/theme`, plugin themes under `experimental.themes` (`terminal-config.md#create-a-custom-theme`) | **native** — `system`, `dark`, `light` plus custom JSON (`vars`, `colors`, `export`; hex, OKLCH, OKHSL, 256-colour, terminal default), light/dark pairs (`theme: "light/dark"`), `--use-theme`, hot reload of the active user theme, strict schema (`pi/docs/themes.md`) |
| Theme derived from the terminal's own colours | not documented (UNKNOWN) | **native** — the `system` theme queries the terminal's foreground, background and 16 ANSI colours and enforces a 4.5:1 contrast ratio (`pi/docs/themes.md#use-your-terminals-colors`) |
| Fullscreen renderer | `/tui fullscreen|classic`, mouse capture, in-app selection and copy, scrolling, transcript search, diff panel, file beside the conversation (`fullscreen.md`) | **native** — `tuiMode` (`fullscreen` default / `regular`), fullscreen scrollbar, copy-on-select, wheel-scroll lines, transcript search and prompt jumps (`pi/docs/settings.md#terminal-and-display`, `pi/docs/keybindings.md#fullscreen`) |
| Transcript viewer | `Ctrl+O` verbose transcript with timestamps and model per message (`interactive-mode.md#transcript-viewer`) | **native** — `app.tools.expand` (`ctrl+o`) plus `/debug` writing rendered lines and session messages to `pi-debug.log` (`pi/docs/keybindings.md#display-and-message-queue`, `pi/docs/usage.md#collect-diagnostic-information`) |
| Vim editing mode | `editorMode`, `vimInsertModeRemaps` (`interactive-mode.md#vim-editor-mode`) | **missing** natively; **extension API can add it** — `ctx.ui.setEditorComponent(factory)` with `CustomEditor`, example `modal-editor.ts` (`pi/docs/extensions.md#custom-editor`) (docs) |
| External editor | `Ctrl+G` / `Ctrl+X Ctrl+E` (`interactive-mode.md#general-controls`) | **native** — `app.editor.external` (`ctrl+g`) with the `externalEditor` setting (`pi/docs/keybindings.md#application`, `pi/docs/settings.md#interaction`) |
| Diff review | `/diff` panel and dialog, `diffTool` setting, IDE diff viewers (`interactive-mode.md#review-changes-with-diff`) | **missing** as a command; built-in edit rendering shows diffs and `renderDiff` / `generateDiffString` are exported (`pi/dist/index.d.ts`) (source) |
| Spell check, emoji shortcodes, invisible-character warnings, PR status footer, issue links | yes (`interactive-mode.md`) | **missing** — no equivalents in `pi/docs/usage.md` or `pi/docs/keybindings.md` |
| Screen-reader mode | `--ax-screen-reader`, `CLAUDE_AX_SCREEN_READER`, `axScreenReader` (`accessibility.md`) | **missing** |
| Terminal bell / notification | `terminalSequence` from hooks, `/terminal-setup`, Notification hook sound (`terminal-config.md#get-a-terminal-bell-or-notification`) | **native** — `ctx.ui.notify()`, `ctx.ui.setTitle()`, `terminal.showTerminalProgress` (OSC 9;4) (`pi/docs/extensions.md#widgets-status-and-footer`, `pi/docs/settings.md#terminal-and-display`) |
| Program status / program resume protocols | not documented (UNKNOWN) | **native** — Program Status (OSC 7501: working, blocked, done, error, idle) and Program Resume (OSC 7577) (`pi/docs/terminal-setup.md#program-status`, `#program-resume`) |
| Replacing host-drawn components | mods hook 20+ render sites (Pane, AbovePrompt, BesidePrompt, Underlay, Placed, Backdrop, UserMessage, AssistantMessage, ToolUse, ToolResult, ToolGroup, CommandOutput, AskUserQuestion, ToolProgress, Spinner, TurnDuration, InfoNotice, SessionMode, PromptHint, AgentRow) (`plugins/mods/reference.md#render-sites`) | **native** — `pi.registerToolRenderer(resolver)` for any tool, `registerMessageRenderer`, `registerEntryRenderer`, `registerMarkdownTransformer`, `setFooter`, `setHeader`, `setEditorComponent`, `setWidget`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setToolsExpanded` (`pi/docs/extensions.md#custom-ui`); no render-site hook for Pi's own message or spinner components |
| Overlay / modal UI | mod panes and bands; overlay behaviour is app-specific (`plugins/mods/interface.md`) | **native** — `ctx.ui.custom(factory, { overlay: true, overlayOptions, onHandle, blocked })` with anchors, margins, percentages, responsive visibility, focus control (`pi/docs/extensions.md#overlay-mode-experimental`, `pi/docs/tui.md`) |

## 10. Headless, SDK, RPC, CI

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| One-shot print mode | `claude -p`, `--bare`, exit codes, SIGTERM handling, background tasks at exit (`headless.md`) | **native** — `pi --print` / `-p`, piped stdin, `@path` arguments (`pi/docs/cli.md#invocation-and-output`) |
| Structured result | `--output-format json`, structured outputs with a JSON schema, SDK `outputFormat` (`headless.md#get-structured-output`, `agent-sdk/structured-outputs.md`) | **native** for tool results — `outputSchema` + `structuredContent`, `terminate: true` for a final structured-output tool (`pi/docs/extensions.md#tool-definition`); no CLI `--json-schema` |
| Event stream | `--output-format stream-json`, `--include-partial-messages` (`headless.md#stream-responses`) | **native** — `--mode json` writes a session header plus JSONL events (`pi/docs/json.md`) |
| Bidirectional subprocess protocol | not documented (UNKNOWN); `-p` plus `--input-format stream-json` and `--permission-prompt-tool` are the closest (`headless.md`) | **native** — `--mode rpc` with 33 commands, responses, events and an extension-UI subprotocol, plus an exported `RpcClient` (`pi/docs/rpc.md`, `pi/docs/rpc-commands.md`, `pi/docs/rpc-extension-ui.md`) |
| In-process SDK | Agent SDK for TypeScript and Python: `query()`, `startup()`, `prewarm()`, `tool()`, `createSdkMcpServer()`, `listSessions()`, `getSessionMessages()`, `getSessionInfo()`, `renameSession()`, `tagSession()`, `forkSession()`, `resolveSettings()`, `matchDeniedModels()`; ~60 `Options` fields; `canUseTool`; hook callbacks for 33 events; `sessionStore`; file checkpointing; sandbox settings; permission updates (`agent-sdk/typescript.md`) | **native** — `createAgentSession()`, `AgentSession`, `AgentSessionRuntime`, `SessionManager` (file or in-memory), `DefaultResourceLoader`, `SettingsManager`, `ModelRuntime`, custom tools, inline extensions, `session.subscribe()`, `prompt/steer/followUp/abort/waitForIdle` (`pi/docs/sdk.md`, `pi/dist/index.d.ts`) |
| SDK permission callback and hook callbacks | `canUseTool` with `PermissionResult`; `hooks` option with `HookCallbackMatcher` (`agent-sdk/typescript.md#canusetool`, `#hookevent`) | **missing** as SDK options; the extension API's `tool_call` gate and `ctx.ui` dialogs are the in-process equivalent (`pi/docs/extensions.md#tool_call`) |
| SDK session store and file checkpointing | `sessionStore`, `enableFileCheckpointing` (`agent-sdk/session-storage.md`, `agent-sdk/file-checkpointing.md`) | **missing** as SDK options; `SessionManager` is file-backed or in-memory (`pi/docs/sdk.md#session-storage`) |
| CI integrations | GitHub Actions (`anthropics/claude-code-action`, `@claude` mentions, interactive and automation modes, cloud providers) and GitLab CI/CD (beta, maintained by GitLab) (`github-actions.md`, `gitlab-ci-cd.md`) | **missing** — no CI page; print, JSON and RPC modes are the automation surface (`pi/docs/cli-integration.md`) |
| Container / dev-container recipes | reference dev container with a firewall script (`devcontainer.md`, `sandbox-environments.md`) | **native** — plain Docker, Docker Sandboxes, OpenShell, Gondolin (`pi/docs/containerization.md`) |
| Spend cap | `--max-budget-usd`, SDK `maxBudgetUsd`, `taskBudget` (`cli-reference.md`, `agent-sdk/typescript.md`) | **missing** — no budget option in `pi/docs/cli.md`; `pi.appendUsage()` records usage only (`pi/docs/extensions.md#piappendusagerecord`) |
| Turn cap | `--max-turns`, SDK `maxTurns` (`cli-reference.md`, `agent-sdk/typescript.md`) | **missing** in the CLI; `repo/subagent` adds per-run turn and wall-clock budgets for child sessions (`repo/subagent/README.md`) |

## 11. Sessions, worktrees, context

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Session persistence and resume | `--continue`, `--resume`, `--from-pr`, `/resume` picker, `/branch`, `--fork-session`, naming, JSONL transcripts under `~/.claude/projects`, `cleanupPeriodDays`, `claude purge` (`sessions.md`) | **native** — `--continue`, `--resume`, `--session`, `--session-id`, `--fork`, `/new`, `/resume`, `/name`, `/fork`, `/clone`, `/import`, `--no-session`, `sessionDir` (`pi/docs/sessions.md`, `pi/docs/cli.md#sessions`) |
| Session tree | not documented; branching copies the transcript (`sessions.md#branch-a-session`) | **native** — entries form a persisted tree with labels; `/tree` navigation with branch summaries; `ctx.navigateTree()`, `ctx.fork(entryId)`, `ctx.switchSession()`, `ctx.newSession()` (`pi/docs/sessions.md#choose-how-to-branch`, `pi/docs/extensions.md#extensioncommandcontext`) |
| Worktrees | `--worktree`, `EnterWorktree` / `ExitWorktree` tools, `.worktreeinclude`, subagent `isolation: worktree`, `WorktreeCreate` / `WorktreeRemove` hooks for non-git VCS, `worktree.*` settings (`worktrees.md`) | **missing**; **extension API can add it** — `pi.exec()` plus session hooks, as in example `git-checkpoint.ts` (`pi/docs/extensions.md#examples-reference`) (docs) |
| Compaction | auto-compact window (`autoCompactWindow`, `/autocompact`, `--autocompact`, env), `/compact [instructions]`, `PreCompact` / `PostCompact` hooks, what survives compaction (`model-config.md#context-window-and-auto-compaction`, `context-window.md#what-survives-compaction`) | **native** — `reserveTokens` 16384, `keepRecentTokens` 20000, per-model overrides, `/compact [instructions]`, branch summarization, and `session_before_compact` / `session_compact` / `session_compact_failed` with custom summarization (`pi/docs/compaction.md`, `pi/docs/settings.md#compaction`) |
| Compaction policy override | `/autocompact`, `autoCompactWindow`, per-subagent `autoCompactWindow` (`model-config.md`) | **this repo already adds it** — `repo/auto-compact` compacts at 400k tokens for models with larger windows, using `agent_settled` and `ctx.compact()` (`repo/auto-compact/README.md`) |
| Searching compacted history | not documented (UNKNOWN) | **this repo already adds it** — `repo/compacted-history` registers `search_compacted_history` with keyword and optional semantic groups (`repo/compacted-history/README.md`) |
| Context inspection | `/context [all]` grid (`commands.md`, `context-window.md`) | **native** — footer usage, `/session`, `ctx.getContextUsage()` (`pi/docs/usage.md`, `pi/docs/extensions.md#ctxgetcontextusage`) |
| Prompt-cache control | documented cache organisation, TTL, invalidation and hit-rate reporting (`prompt-caching.md`) | **native** — `cacheWarming` setting (`off` / `streaming` / `idle`), cache-miss and warming notices, and the `cache_warming_decision` event whose last handler wins (`pi/docs/settings.md#model-and-thinking`, `pi/docs/extensions.md#cache_warming_decision`) |
| Export and share | `/export` to clipboard or plain text; cloud and Remote Control session sharing (`sessions.md#export-and-locate-session-data`, `share-sessions.md`) | **native** — `/export` to HTML or JSONL, `--export` from the CLI, `/share` to a Radius artifact or GitHub gist (`pi/docs/slash-commands.md`, `pi/docs/sessions.md#export-or-share-a-session`) |
| Labels / bookmarks on entries | not documented (UNKNOWN) | **native** — `pi.setLabel(entryId, label)` and `/tree` label filters (`pi/docs/extensions.md#pisetlabelentryid-label`, `pi/docs/keybindings.md#tree-navigation`) |

## 12. Models, providers, authentication

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Model catalogue | Claude aliases and full names on the Anthropic API, Bedrock inference profiles, Foundry deployment names, Vertex versions; `modelPicker`, `availableModels`, `deniedModels`, `ANTHROPIC_CUSTOM_MODEL_OPTION` (`model-config.md`) | **native** — `models.json`, `enabledModels`, `--models`, `--list-models`, `/scoped-models`, compatible endpoints with per-model overrides (`pi/docs/models.md`, `pi/docs/models-configuration.md`) |
| Third-party providers | Amazon Bedrock, Google Cloud's Agent Platform, Microsoft Foundry, Claude Platform on AWS, LLM gateways, Claude apps gateway (`third-party-integrations.md`, `llm-gateway.md`, `gateways.md`) | **native** — many providers including OpenAI, Codex, GitHub Copilot, Google, Vertex, Bedrock, Azure OpenAI, OpenRouter, Cloudflare, Z.AI, Qwen, Xiaomi, Radius (`pi/docs/providers.md`, `pi/docs/subscriptions.md`) |
| Subscription sign-in | claude.ai Pro / Max / Ultra / Team / Enterprise, Claude Console, long-lived tokens, `apiKeyHelper` (`authentication.md`) | **native** — ChatGPT and Codex plans, GitHub Copilot, Google AI Ultra, Kimi Code, Meta Muse, SuperGrok / X Premium, OpenCode Go, Z.AI GLM Coding Plan, Qwen Token Plan, Xiaomi MiMo Token Plan (`pi/docs/subscriptions.md#supported-subscriptions`) |
| Runtime provider registration | not documented as a plugin API; mods can send one request to a different model via `$.model.complete` (`plugins/mods/api.md#call-a-model`) | **native** — `pi.registerProvider(name, config)` / `pi.unregisterProvider(name)`, including a complete pi-ai `Provider`, OAuth config, `refreshModels`, and `streamSimple` (`pi/docs/extensions.md#piregisterprovidername-config`, `pi/docs/custom-provider.md`) |
| Virtual models that route per request | not documented (UNKNOWN) | **native** — `pi.registerVirtualModel({ provider, id, route(request, ctx) })` with router state stored on the session branch (`pi/docs/virtual-models.md`, `pi/docs/extensions.md#piregistervirtualmodelmodel--piunregistervirtualmodelprovider-id`) |
| Local model management | not documented (UNKNOWN) | **native** — llama.cpp router integration and `/llama` (`pi/docs/llama-cpp.md`, `pi/docs/nvidia-rtx-llama-cpp.md`, `pi/docs/slash-commands.md`) |
| Non-chat models callable from the host | not documented (UNKNOWN) | **native** — decision ("classifier") and image models through `ctx.modelRegistry.findOfType()`, `classify()`, `generateImages()`, and codemode's `models` global (`pi/docs/extensions.md#ctxmodelregistry--ctxmodel--ctxthinkinglevel--ctxscopedmodels`, `pi/docs/models.md#use-decision-models`, `pi/docs/codemode.md#models`) |
| Thinking / effort levels | `effortLevel`, `modelSettings`, `/effort`, `ultrathink`, `maxEffortLevel` (`model-config.md`, `settings-reference.md`) | **native** — `defaultThinkingLevel`, `modelThinkingLevels`, `thinkingBudgets`, `--thinking`, `/thinking`, `pi.setThinkingLevel()` (`pi/docs/settings.md#model-and-thinking`, `pi/docs/extensions.md#pigetthinkinglevel--pisetthinkinglevellevel`) |
| Credential CLI | `claude auth login/logout/status` (`cli-reference.md#cli-commands`) | **native** — `pi auth login/logout/check/print-api-key/print-bearer-token` (`pi/docs/cli.md#credential-commands`) |

## 13. Tooling and execution model

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Built-in tools | 54 rows in the tools table, including `Agent`, `Bash`, `PowerShell`, `Monitor`, `LSP`, `WebFetch`, `WebSearch`, `AskUserQuestion`, `EnterPlanMode`, `EnterWorktree`, `SendMessage`, `Skill`, `ToolSearch`, `Workflow`, task tools, artifact and cloud tools (`tools-reference.md`) | **native** — 8 built-in tools (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`) plus `codemode` and `tool_search` from built-in extensions; `defaultTools`, `--tools`, `--exclude-tools`, `--no-tools`, `--no-builtin-tools` (`pi/docs/cli.md#tools`, `pi/docs/settings.md#tools`) |
| Web fetch / web search tools | `WebFetch`, `WebSearch` with domain rules and session search limits (`tools-reference.md`) | **missing** natively; **extension API can add it** — `pi.registerTool()` plus `fetch` (`pi/docs/extensions.md#custom-tools`) (docs); this repository's sessions reach the web through `mcp__browse` and `mcp__byspace_mcp_hub` MCP servers instead |
| LSP / code intelligence | `LSP` tool plus language-server plugins (`tools-reference.md#lsp-tool-behavior`, `plugins/code-intelligence.md`) | **missing** — no LSP surface in `pi/docs` |
| Code Mode (model writes JS that calls tools) | experimental, off by default, model- and account-restricted, terminal-only (`code-mode.md`) | **native** — `codemode` built-in extension runs scripts in a QuickJS sandbox with `tools`, `api()`, `searchTools`, `store`/`load`, `models`, a worker pool and documented limits (`pi/docs/codemode.md`, `pi/docs/cli.md#enable-codemode`) |
| Tool search | `ToolSearch` when MCP tool search is on (`tools-reference.md`) | **native** — `tool_search` built-in extension, ranked with the same ranking as `searchTools()` (`pi/docs/cli.md#tool-search`) |
| Tool exposure modes | not documented as a tool-definition field (UNKNOWN) | **native** — `exposure` (`direct`, `model-only`, `codemode`, `deferred`, `hidden`), `namespace`, `annotations`, `reachesTools`, `prepareLoadout` (`pi/docs/extensions.md#tool-exposure`) |
| Nested tool calls | not documented (UNKNOWN) | **native** — `ctx.executeTool(name, args, { signal, onUpdate })` with `parentToolCallId`, bounded `nestedCalls` records and usage roll-up (`pi/docs/extensions.md#calling-other-tools`) |
| Overriding built-in tools | not documented (UNKNOWN) | **native** — register a tool under a built-in name; execution and rendering overrides are independent per slot (`pi/docs/extensions.md#overriding-built-in-tools`) |
| Shell spawn hook | not documented (UNKNOWN) | **native** — `createBashTool(cwd, { spawnHook })` and `exposeSessionEnvironment` (`pi/docs/extensions.md#remote-execution`) |
| Parallel tool execution | parallel tool calls with a batch boundary (`hooks.md#posttoolbatch`, `tools-reference.md`) | **native** — parallel by default, `executionMode: "sequential"` per tool, `withFileMutationQueue()` for file mutations (`pi/docs/extensions.md#tool-definition`) |
| Tool output truncation | Bash inline ceilings (30,000 / 10,000 characters), `BASH_MAX_OUTPUT_LENGTH`, `bashOutputMaxChars` (`tools-reference.md#output-limits`) | **native** — 50 KB / 2000 lines built-in limit with exported `truncateHead` / `truncateTail` (`pi/docs/extensions.md#output-truncation`) |

## 14. Observability, cost, administration

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| OpenTelemetry export | metrics and events over OTLP, audit events, cloud and Claude Tag telemetry (`monitoring-usage.md`) | **missing** — no telemetry export page in `pi/docs`; `enableAnalytics` is an opt-in used by the experimental first-run setup (`pi/docs/settings.md#updates-and-warnings`) |
| Cost and usage | `/usage`, `/cost`, status-line cost fields, SDK cost tracking, `modelPricing` (`costs.md`, `agent-sdk/cost-tracking.md`) | **native** — footer cost, `/session` per-model breakdown, `pi.appendUsage(record)` (`pi/docs/usage.md`, `pi/docs/extensions.md#piappendusagerecord`) |
| Enterprise administration | admin setup, managed and server-managed settings, gateways, self-hosted environments, corporate launcher, HIPAA, zero data retention, analytics dashboards, feature-availability matrix (`admin-setup.md`, `managed-settings.md`, `server-managed-settings.md`, `claude-apps-gateway.md`, `self-hosted-environments.md`, `corporate-launcher.md`, `hipaa-setup.md`, `zero-data-retention.md`, `analytics.md`, `feature-availability.md`) | **missing** |
| Network configuration | proxy variables, custom CA, mTLS, background-agent network settings (`network-config.md`) | **native**, narrower — `httpProxy` setting and `HTTP_PROXY` / `HTTPS_PROXY` (`pi/docs/settings.md#network-and-retries`, `pi/docs/environment-variables.md`) |
| Error reference | 311 error entries (`errors.md`), troubleshooting pages, `claude doctor` | **native**, smaller — startup diagnostics, `/debug`, `pi-debug.log` (`pi/docs/usage.md#collect-diagnostic-information`) |
| Bug report command | `/bug` with consent and a local archive on third-party providers (`commands.md`) | **native** — `/bug [description]` prepares a private report and can upload through `radius.pi.dev` (`pi/docs/sessions.md#report-a-bug`) |
| Changelog in the product | `/release-notes` (`commands.md`) | **native** — `/changelog` plus package changelogs after updates (`pi/docs/slash-commands.md`, `pi/docs/packages.md#show-a-changelog`) |

## 15. Environment variables and CLI surface

| Capability | Claude Code (documented) | Pi status + evidence |
| :- | :- | :- |
| Documented environment variables | 431 (`env-vars.md#variables`), plus a subprocess-environment scrub list and feature-flag-fetch notes | **native** — 23 `PI_*` variables plus provider credentials (`pi/docs/environment-variables.md`) |
| CLI commands and flags | `claude` subcommands (`agents`, `attach`, `auth`, `auto-mode`, `daemon`, `gateway`, `install`, `mcp`, `plugin`, `update`, …) and a large flag set (`cli-reference.md`) | **native** — `pi`, `install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth`, `mcp` plus startup options (`pi/docs/cli.md`) |
| Extension-registered CLI flags | not documented for mods (UNKNOWN) | **native** — `pi.registerFlag(name, options)` and `pi.getFlag(name)`; `pi --help` lists them (`pi/docs/extensions.md#piregisterflagname-options`, `pi/docs/cli.md`) |
| Config directory relocation | `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_PROJECT_DIR_NAME` (`env-vars.md`, `sessions.md`) | **native** — `PI_CODING_AGENT_DIR`, `--agent-dir`, `PI_CODING_AGENT_SESSION_DIR`, `--session-dir` (`pi/docs/environment-variables.md`, `pi/docs/cli.md#sessions`) |
| Rebranding the CLI | not documented (UNKNOWN) | **native** — `piConfig` in `package.json` changes the CLI name and config directory (`pi/docs/cli-integration.md#fork-and-rebrand-pi`) |

## 16. Claude Code features that are deliberately Claude-Code-only

Each row quotes the sentence that ties the feature to Anthropic's backend, account, or apps.

| Feature | Doc sentence | Pi status |
| :- | :- | :- |
| Cloud sessions | "A cloud session is a Claude Code session that runs on cloud infrastructure. By default it runs on infrastructure Anthropic manages, or on your organization's self-hosted environment" (`claude-code-on-the-web.md`) | **missing** |
| Projects | "Each one is a cloud session unless you let Claude run it on your computer" (`claude-projects.md`) | **missing** |
| Remote Control | "Remote Control connects claude.ai/code or the Claude app for iOS and Android to a Claude Code session running on your machine" (`remote-control.md`) | **missing** |
| Artifacts | "An artifact is a live, interactive web page that Claude Code publishes from your session to a private URL on claude.ai" (`artifacts.md`) | **missing** |
| Channels | "They require Anthropic authentication through claude.ai or a Console API key, and are not available on Amazon Bedrock, Google Cloud's Agent Platform, or Microsoft Foundry" (`channels.md`) | **missing** |
| Voice dictation | "Voice dictation streams your recorded audio to Anthropic's servers for transcription. Audio is not processed locally." (`voice-dictation.md`) | **missing** |
| Advisor tool | "The advisor runs server-side on Anthropic's infrastructure as a server tool, available to both subscription and API-billed accounts." (`advisor.md`) | **missing** (Pi's virtual models route requests instead) |
| Push notifications and file delivery | "Push delivery runs through Anthropic-hosted infrastructure, which is not accessible from Amazon Bedrock, Claude Platform on AWS, Google Cloud's Agent Platform, or Microsoft Foundry" (`tools-reference.md`) | **missing** |
| Auto mode server review | "In auto mode, Claude Code can ask the server to check the actions that the decision order sends for review, as part of the session's model requests" (`permission-modes.md#server-side-classifier-review`) | **missing** |
| Desktop app | "In the Claude Desktop app, Claude Code is the **Code** tab." (`desktop.md`) | **missing** |
| Code Review, PR Steward, Claude Approvals | "Several agents read each change alongside the surrounding code" on Anthropic infrastructure (`code-review.md`); "PR Steward picks up a problem on GitHub, works on it in a cloud session" (`pr-steward.md`); "Claude Approvals is a check on GitHub pull requests" (`approvals.md`) | **missing** |
| Ultrareview | "Ultrareview is a deep code review that runs as a cloud session on Anthropic's infrastructure." (`ultrareview.md`) | **missing** |
| Fast mode | "Fast mode uses the same model with a different API configuration that prioritizes speed over cost efficiency" (`fast-mode.md`) | **missing** |
| Deep links | "A deep link is a `claude-cli://` URL that opens Claude Code in a new terminal window." (`deep-links.md`) | **missing** |
| claude.ai connectors and the official marketplace | "Claude Code adds Anthropic's official marketplace the first time you start an interactive terminal session" (`plugins/overview.md`); connectors appear as `mcp__claude_ai_<server>__<tool>` (`permissions.md#mcp`) | **missing** |
| Computer use and Chrome | "In the CLI, computer use requires macOS 14 or later and an interactive session." (`computer-use.md`); "Claude Code integrates with the Claude in Chrome browser extension" (`chrome.md`) | **missing** |
| Mobile | "The Claude app for iOS and Android is a client for Claude Code sessions rather than a place where code runs." (`mobile.md`) | **missing** (Pi documents Termux installation instead: `pi/docs/termux.md`) |
| Session sharing | "Share a cloud or Remote Control session" (`share-sessions.md`) | **native** in a different form — `/share` uploads to a Radius artifact or GitHub gist (`pi/docs/sessions.md#export-or-share-a-session`) |

## 17. Pi-only capabilities (no Claude Code counterpart found)

All rows are **DOCUMENTED** in Pi 1.9.0.

- **Virtual models with router state** — `pi.registerVirtualModel()`, `route(request, ctx)` returns `{ model, thinkingLevel, state }`; state follows the session branch and survives compaction (`pi/docs/virtual-models.md`).
- **Runtime provider registration and unregistration** — `pi.registerProvider()` / `pi.unregisterProvider()`, including OAuth providers, `refreshModels`, and a complete pi-ai `Provider` (`pi/docs/extensions.md#piregisterprovidername-config`, `pi/docs/custom-provider.md`).
- **Subscription breadth** — ten plan families with account sign-in or plan API keys (`pi/docs/subscriptions.md#supported-subscriptions`).
- **Local model management** — llama.cpp router, `/llama`, presets and draft models (`pi/docs/llama-cpp.md`).
- **Decision and image models from the host** — `ctx.modelRegistry.classify()`, `generateImages()`, `findOfType("classifier")` (`pi/docs/models.md#use-decision-models`, `#use-image-models`).
- **A shipped `codemode` tool** — QuickJS sandbox, `tools`, `api()`, `searchTools`, `store`/`load`, `models`, two-worker pool (`pi/docs/codemode.md`).
- **Tool exposure modes and namespaces** — `exposure`, `namespace`, `annotations`, `reachesTools`, `prepareLoadout` (`pi/docs/extensions.md#tool-exposure`).
- **Nested tool calls with `parentToolCallId`** — `ctx.executeTool()` (`pi/docs/extensions.md#calling-other-tools`).
- **Built-in-tool override with per-slot renderer inheritance, pluggable operations and a spawn hook** (`pi/docs/extensions.md#overriding-built-in-tools`, `#remote-execution`).
- **Provider-layer hooks** — `before_provider_headers`, `before_provider_request` (can replace the payload), `after_provider_response`, `provider_stream_event` (`pi/docs/extensions.md#agent-events`).
- **A full-transcript context hook** — `context_with_system` owns the leading system message and tool declarations for one request (`pi/docs/extensions.md#context_with_system`).
- **Structured system-prompt options with section diffing** — `systemPromptOptions`, `forceSystemPrompt` (`pi/docs/extensions.md#before_agent_start`).
- **A persisted session tree with labels and programmatic navigation** — `/tree`, `ctx.navigateTree()`, `ctx.fork(entryId)`, `ctx.switchSession()`, `ctx.newSession()`, `withSession` (`pi/docs/extensions.md#extensioncommandcontext`).
- **An inter-extension event bus** — `pi.events` (`pi/docs/extensions.md#pi-events`).
- **Extension-owned project trust** — `project_trust` (`pi/docs/extensions.md#project_trust`).
- **Runtime resource discovery** — `resources_discover` contributes skill, prompt and theme paths (`pi/docs/extensions.md#resources_discover`).
- **Runtime MCP server registration** — `pi.registerMcpServer()`, `pi.unregisterMcpServer()`, `pi.getMcpServers()`, `mcp_servers_change` (`pi/docs/extensions.md#mcp-servers`).
- **Extension-registered CLI flags and shortcuts** — `pi.registerFlag()`, `pi.getFlag()`, `pi.registerShortcut()` (`pi/docs/extensions.md`).
- **Display-only Markdown transformers** — `pi.registerMarkdownTransformer(transformer, { messageTypes })` for user, assistant, thinking, custom, summary and changelog surfaces (`pi/docs/extensions.md#piregistermarkdowntransformertransformer-options`).
- **A tool-renderer resolver for any tool, including tools not yet registered** — `pi.registerToolRenderer(resolver)` (`pi/docs/extensions.md#piregistertoolrendererresolver`).
- **Program Status (OSC 7501) and Program Resume (OSC 7577)** (`pi/docs/terminal-setup.md#program-status`, `#program-resume`).
- **A `system` theme derived from the terminal's reported colours with a contrast guarantee** (`pi/docs/themes.md#use-your-terminals-colors`).
- **An RPC mode with an extension-UI subprotocol** — dialogs and fire-and-forget UI methods forwarded as `extension_ui_request` / `extension_ui_response` (`pi/docs/rpc-extension-ui.md`).
- **Built-in extensions as replaceable units** — `builtin:mcp`, `builtin:codemode`, `builtin:tool-search`, `builtin:llama.cpp` (`pi/docs/settings.md#resources`, `pi/docs/mcp.md#replace-the-built-in-mcp-support`).
- **Package changelogs shown after an update** (`pi/docs/packages.md#show-a-changelog`).
- **Session environment injected into shell tools** — `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL` (`pi/docs/environment-variables.md#shell-tool-session-environment`).
- **Fork and rebrand through `piConfig`** (`pi/docs/cli-integration.md#fork-and-rebrand-pi`).
- **Android / Termux installation** (`pi/docs/termux.md`).
- **This repository's extensions** — `ask_user` question tool, 400k auto-compact rule, background tasks, 120-second Bash default, compacted-history search, goal loop, RPC child sessions (`repo/*/README.md`).

## 18. Unverified / not found

- **Claude Code sampling support in MCP** — no page read mentions MCP sampling; `mcp.md` covers elicitation but not sampling. UNKNOWN.
- **Claude Code RPC mode** — no page describes a bidirectional JSONL command protocol comparable to Pi's `--mode rpc`; `headless.md` and `agent-sdk/*` were read. UNKNOWN.
- **Claude Code protocol-revision handling for MCP** — not stated in the pages read. UNKNOWN.
- **Whether Claude Code mods can register CLI flags** — `plugins/mods/api.md` lists commands, tools, model calls, background work, messaging, files/processes/network and settings reads; no flag registration was found. UNKNOWN.
- **Whether Claude Code's plugin `bin/` executables have a Pi analogue** — Pi packages have no `bin/` convention; an extension can adjust `PATH` through a bash spawn hook, but no package-level mechanism exists. Treated as **missing**.
- **Claude Code hooks cannot register an "ask the user" decision at the host level** — a `PreToolUse` hook can return `"ask"`, which routes to the permission prompt; Pi has no permission prompt to route to. This is a consequence of the two designs, not a documented gap on either side.
- **`claude-tag.md`** fetched as a 0-byte file on 2026-12-10; Claude Tag (Slack) details are therefore UNKNOWN beyond the index entry and the CHANGELOG lines that mention it.
- **Pi `@path` imports in context files** — no import syntax was found in `pi/docs/configuration.md`, `pi/docs/how-pi-works.md`, or `pi/docs/skills.md`; the dist was not exhaustively searched for an import expander. Treated as **missing** with that caveat.
- **Pi LSP / language-server support** — only an incidental mention in `pi/docs/security.md` ("language servers … run with those same permissions"); no LSP tool or configuration page exists. Treated as **missing**.
- **Pi telemetry export** — a `@earendil-works/pi-telemetry` package exists in the dependency tree, but no `pi/docs` page documents an export surface. Treated as **missing**; UNKNOWN what the package exposes.
- **Pi keybinding chords and contexts** — `pi/docs/keybindings.md` documents single `modifier+key` bindings and flat action ids only. UNKNOWN whether chords or contexts exist internally.
- **Claude Code keybinding action count** — 139 distinct `namespace:action` names were counted from the tables in `keybindings.md`; the page does not state a total, so the number is a measurement, not a documented figure.
- **CHANGELOG mining** — the CHANGELOG (456 version blocks, head 2.1.341) was fetched and spot-checked for agent view, workflows, channels, Monitor, Code Mode, agent teams, background sessions, status line, output styles, checkpoints, auto memory, worktrees, Remote Control, marketplaces and mods; it was not mined exhaustively for this note. Version annotations quoted in the matrix come from the doc pages themselves.
- **Claude Code pages not read in full** — `desktop.md` (2,925 lines), `agent-sdk/python.md`, `agent-sdk/typescript.md` beyond the `Options`/`Query`/`tool()`/`HookEvent`/`CanUseTool` sections, `plugins/mods/interface.md`, `plugins/mods/api.md`, `plugins/mods/events.md` beyond the handler model, `settings-reference.md` beyond the index, `mcp.md` beyond the sections cited, `monitoring-usage.md` beyond its quick start, and the gateway / self-hosted / HIPAA / zero-data-retention pages. Their section headings were read; row claims cite only sections actually read.

## 19. Sources

Claude Code (all fetched 2026-12-10 from `https://code.claude.com/docs/en/<page>.md`; index at `https://code.claude.com/docs/llms.txt`, 223 pages):

- Hooks: `hooks.md`, `hooks-guide.md`
- Plugins: `plugins/overview.md`, `plugins/create.md`, `plugins/manifest-reference.md`, `plugins/components.md`, `plugins/marketplace-reference.md`, `plugins/create-marketplace.md`, `plugins/install.md`, `plugins/loading.md`, `plugins/dependencies.md`, `plugins/security.md`, `plugins/cli-reference.md`, `plugins/host-marketplace.md`, `plugins/publish.md`, `plugins/org.md`, `plugins/code-intelligence.md`, `plugins/measure.md`, `plugins/relevance.md`, `plugin-evals.md`, `plugins/mods/overview.md`, `plugins/mods/events.md`, `plugins/mods/reference.md`, `plugins/mods/api.md`, `plugins/mods/interface.md`, `plugins/mods/test.md`
- Commands and terminal: `commands.md`, `interactive-mode.md`, `keybindings.md`, `terminal-config.md`, `fullscreen.md`, `statusline.md`, `output-styles.md`, `checkpointing.md`, `accessibility.md`
- Settings and permissions: `settings.md`, `settings-reference.md`, `settings-example.md`, `permissions.md`, `permission-modes.md`, `sandboxing.md`, `sandbox-environments.md`, `managed-settings.md`, `server-managed-settings.md`, `debug-your-config.md`, `claude-directory.md`, `env-vars.md`, `cli-reference.md`
- MCP: `mcp.md`, `mcp-quickstart.md`, `managed-mcp.md`, `channels.md`, `channels-reference.md`
- Memory and context: `memory.md`, `context-window.md`, `prompt-caching.md`, `model-config.md`, `features-overview.md`, `how-claude-code-works.md`, `large-codebases.md`
- Agents and parallel work: `agents.md`, `agent-view.md`, `agent-teams.md`, `workflows.md`, `scheduled-tasks.md`, `routines.md`, `desktop-scheduled-tasks.md`, `cross-session-messaging.md`, `worktrees.md`, `sessions.md`, `tools-reference.md`, `code-mode.md`, `goal.md`, `advisor.md`
- Headless and SDK: `headless.md`, `agent-sdk/overview.md`, `agent-sdk/typescript.md`, `agent-sdk/claude-code-features.md`, `agent-sdk/hooks.md`, `agent-sdk/permissions.md`, `agent-sdk/custom-tools.md`, `agent-sdk/user-input.md`, `agent-sdk/sessions.md`, `agent-sdk/session-storage.md`, `agent-sdk/file-checkpointing.md`, `agent-sdk/todo-tracking.md`, `agent-sdk/tool-search.md`, `agent-sdk/streaming-output.md`, `agent-sdk/structured-outputs.md`, `agent-sdk/hosting.md`, `agent-sdk/secure-deployment.md`, `agent-sdk/observability.md`, `agent-sdk/cost-tracking.md`, `agent-sdk/modifying-system-prompts.md`, `agent-sdk/agent-loop.md`, `agent-sdk/configuration.md`
- Platforms and integrations: `platforms.md`, `feature-availability.md`, `desktop.md`, `desktop-quickstart.md`, `desktop-wsl.md`, `desktop-linux.md`, `desktop-ios-simulator.md`, `vs-code.md`, `vs-code-guide.md`, `vs-code-settings.md`, `jetbrains.md`, `github-actions.md`, `gitlab-ci-cd.md`, `claude-code-on-the-web.md`, `cloud-environments.md`, `claude-projects.md`, `remote-control.md`, `mobile.md`, `chrome.md`, `computer-use.md`, `share-sessions.md`, `deep-links.md`, `voice-dictation.md`, `artifacts.md`, `fast-mode.md`
- Review and PR automation: `code-review.md`, `code-review-local.md`, `code-review-setup.md`, `code-review-pull-requests.md`, `code-review-costs.md`, `pr-steward.md`, `approvals.md`, `ultrareview.md`, `ship-command.md`
- Enterprise and operations: `admin-setup.md`, `corporate-launcher.md`, `third-party-integrations.md`, `gateways.md`, `llm-gateway.md`, `claude-apps-gateway.md`, `self-hosted-environments.md`, `hipaa-setup.md`, `zero-data-retention.md`, `analytics.md`, `monitoring-usage.md`, `costs.md`, `security.md`, `data-usage.md`, `network-config.md`, `authentication.md`, `devcontainer.md`, `troubleshooting.md`, `troubleshoot-install.md`, `errors.md`, `glossary.md`
- Other: `anthropics/claude-code` CHANGELOG (`https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md`, head 2.1.341); mods type declarations (`https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts`, 25,886 lines).

Pi 1.9.0 (`~/.pi/agent/install/releases/1.9.0/node_modules/@earendil-works/pi-coding-agent/`, CHANGELOG `[1.9.0] - 2026-12-09`):

- `README.md`, `CHANGELOG.md`, `package.json`
- `docs/index.md`, `docs/quickstart.md`, `docs/how-pi-works.md`, `docs/usage.md`, `docs/configuration.md`, `docs/settings.md`, `docs/security.md`, `docs/containerization.md`, `docs/windows.md`, `docs/termux.md`, `docs/tmux.md`, `docs/terminal-setup.md`, `docs/shell-aliases.md`
- `docs/extensions.md`, `docs/packages.md`, `docs/skills.md`, `docs/prompt-templates.md`, `docs/slash-commands.md`, `docs/themes.md`, `docs/keybindings.md`, `docs/tui.md`
- `docs/mcp.md`, `docs/models.md`, `docs/models-configuration.md`, `docs/providers.md`, `docs/custom-provider.md`, `docs/virtual-models.md`, `docs/subscriptions.md`, `docs/llama-cpp.md`, `docs/nvidia-rtx-llama-cpp.md`
- `docs/cli.md`, `docs/cli-integration.md`, `docs/json.md`, `docs/rpc.md`, `docs/rpc-commands.md`, `docs/rpc-extension-ui.md`, `docs/sdk.md`, `docs/environment-variables.md`
- `docs/sessions.md`, `docs/session-format.md`, `docs/message-types.md`, `docs/compaction.md`, `docs/codemode.md`
- `dist/index.d.ts`, `dist/core/extensions/types.d.ts`, `dist/core/extensions/index.d.ts`, `dist/core/extensions/runner.d.ts`

This repository (`C:/Users/byte/workspace/pi-extensions-collection/`): `AGENTS.md`, `GLOSSARY.md`, `docs/agents/host-api.md`, `package.json`, and the seven packages' `README.md` plus an API-usage scan of `ask-user/ask-user.ts`, `auto-compact/auto-compact.ts`, `background-terminal/background-terminal.ts`, `bash-timeout/bash-timeout.ts`, `compacted-history/compacted-history.ts`, `goal/goal.ts`, `subagent/subagent.ts`.

## 20. How to verify

Claude Code docs (append `.md` to any page URL):

```
curl -s https://code.claude.com/docs/llms.txt                       # index of all pages
curl -s https://code.claude.com/docs/en/hooks.md                    # 34 events, 5 handler types, decision control
curl -s https://code.claude.com/docs/en/plugins/manifest-reference.md
curl -s https://code.claude.com/docs/en/plugins/marketplace-reference.md
curl -s https://code.claude.com/docs/en/plugins/mods/reference.md   # render sites, limits
curl -s https://code.claude.com/docs/en/settings.md                 # precedence
curl -s https://code.claude.com/docs/en/settings-reference.md       # 258 keys
curl -s https://code.claude.com/docs/en/permissions.md
curl -s https://code.claude.com/docs/en/permission-modes.md
curl -s https://code.claude.com/docs/en/sandboxing.md
curl -s https://code.claude.com/docs/en/mcp.md
curl -s https://code.claude.com/docs/en/memory.md
curl -s https://code.claude.com/docs/en/commands.md                 # 128 commands
curl -s https://code.claude.com/docs/en/tools-reference.md          # 54 tools
curl -s https://code.claude.com/docs/en/keybindings.md              # 28 contexts
curl -s https://code.claude.com/docs/en/env-vars.md                 # 431 variables
curl -s https://code.claude.com/docs/en/agent-sdk/typescript.md     # Options, Query, HookEvent, CanUseTool
```

Counts used in this note (run inside a directory holding the fetched pages):

```
grep -c '^| `/' commands.md
sed -n '/^| Tool | Description | Permission required/,/^$/p' tools-reference.md | grep -c '^| `'
sed -n '/^| Event | When it fires/,/^$/p' hooks.md | grep -c '^| `'
sed -n '15,277p' settings-reference.md | grep -c '^| \['
sed -n '113,568p' env-vars.md | grep -c '^| `'
sed -n '/^| Context | Description/,/^$/p' keybindings.md | grep -c '^| `'
grep -o '^| `[a-zA-Z]*:[a-zA-Z]*`' keybindings.md | sort -u | wc -l
```

CHANGELOG and mods types:

```
curl -s https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md -o /tmp/cc-changelog.md
head -3 /tmp/cc-changelog.md                                  # head version
curl -s https://raw.githubusercontent.com/anthropics/claude-code/main/mods/types/claude-code.d.ts -o /tmp/cc-mods-types.d.ts
```

Pi 1.9.0 (paths relative to `~/.pi/agent/install/releases/1.9.0/node_modules/@earendil-works/pi-coding-agent`):

```
head -3 CHANGELOG.md                                          # [1.9.0] - 2026-12-09
grep -n '^#' docs/extensions.md                               # extension API outline
grep -c 'on(event: "' dist/core/extensions/types.d.ts          # 41 event names
grep -n 'export type ExtensionEvent' dist/core/extensions/types.d.ts
grep -n 'export type SessionEvent' dist/core/extensions/types.d.ts
grep -c '^| `/' docs/slash-commands.md                        # 26 built-in commands
grep -c '^| `' docs/settings.md                               # 75 settings rows
grep -c '^| `PI_' docs/environment-variables.md               # 23 PI_* variables
grep -n 'permission' dist/core/extensions/types.d.ts           # no permission API; only a dialog "kind" and tool annotations
```

This repository:

```
for f in ask-user auto-compact background-terminal bash-timeout compacted-history goal subagent; do
  grep -oE 'pi[.]?[a-zA-Z]*' $f/*.ts | sort | uniq -c
done
```
