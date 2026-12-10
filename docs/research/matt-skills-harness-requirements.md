# Matt's skills: harness capabilities they assume

- Status: research note (facts only, no decision)
- Date: 2026-12-10
- Scope: every harness capability that the skills in `C:/Users/byte/.agents/skills` assume, derived from the skill files themselves. In scope: the 26 skills named by `ask-matt/SKILL.md`, plus `ask-matt` itself and `auto-matt` (see §7 for the boundary). Out of scope: what Pi does or does not provide today, and any design or prioritisation.
- Method: primary sources only — the skill files on disk, read in full (28 folders, 80 files: 50 Markdown, 2 shell scripts, 28 `agents/openai.yaml`; 3 194 Markdown lines). Every claim below carries `path:line` and a verbatim quote. Nothing was fetched from the web and no secondary source was used, because the skills *are* the primary source for what they assume. **The tree changed under this note**: 43 of the 80 files were rewritten at 2026-12-10 22:21 local, mid-read, and `teach/GLOSSARY-FORMAT.md` was deleted; everything here was re-read after that write and verified against the manifest in §9. Labels: DOCUMENTED = the skill text says it; UNKNOWN = the skills require the effect but never name a mechanism.

Terms follow `GLOSSARY.md` of this repo where they apply (a **Subagent Task** is a child session delegated by a parent). The skills use their own words — "sub-agent", "subagent", "background agent", "implementer subagent" — and this note keeps them.

## Answer in brief

- **DOCUMENTED — One tool is named by name, and only one: "the Skill tool".** 20 call sites across 11 files invoke another skill by name from inside a running skill (`grill-me/SKILL.md:7` "Call the Skill tool with \"grilling\"."). No other tool name appears anywhere in the 50 Markdown files — no Bash, Read, Write, Edit, Grep, Glob, Task, Agent, AskUserQuestion, WebSearch, WebFetch, TodoWrite, ExitPlanMode, SendMessage or Monitor. Everything else is stated as a capability ("dispatch a sub-agent", "run `gh issue create`", "ask the user"), never as a tool.
- **DOCUMENTED — The Skill tool must work in four shapes**: by name from inside a skill; twice in one step ("Call the Skill tool twice, for \"grilling\" and \"domain-modeling\"", `grill-with-docs/SKILL.md:7`); from inside a subagent (`implement-spec/SKILL.md:31`, `wayfinder/SKILL.md:77`); and as a reference that does not take over the session (`tdd/SKILL.md:26` "it is a reference to consult, not a session to run"). All 8 skills that are ever called this way are model-invoked; no user-invoked skill is ever a Skill-tool target.
- **DOCUMENTED — Subagents are load-bearing in 8 skills, with named roles**: exploration / implementer / merger (`implement-spec`), Standards / Spec (`code-review`), research (`wayfinder`), reviewer agent (`retro`). They must start with a fresh context window, take a prompt as their only channel, run in parallel (2 and 3+), run in the foreground (`code-review`) *or* in the background (`research`, `implement-spec`, `wayfinder`), write files (including outside the repo), run git and the tracker CLI, and report text back.
- **DOCUMENTED — The session model is explicit and prescriptive**: `/clear` between tickets, `/compact` with an instruction argument, a fresh session seeded from a handoff file, session logs the agent can search, and a context budget the agent reasons about (~150k "smart zone"; a wayfinder ticket "sized to one 100K token agent session").
- **DOCUMENTED — Nothing in the set requires subagent nesting, forks, agent teams, plan mode, a todo tool, or harness-executed hooks.** `ask-matt/PHASE-BOUNDARIES.md` lists exactly five phase-boundary moves — Continue, `/clear`, `/handoff`, Subagent, `/compact` — and "fork" appears only as ordinary English ("forking a side task"). Hooks appear only as repo artifacts the agent may author (`retro/SKILL.md:18`).
- **UNKNOWN — The mechanism for reaching external primary sources is never named.** `research`, `wayfinder`'s research tickets and `teach` all require reading official docs, source code, third-party APIs and communities, and `teach/SKILL.md:30` says "Never trust your parametric knowledge" — but no skill names a web-search or web-fetch tool.
- **DOCUMENTED — Two packaging surfaces ship in all 28 in-scope folders**: `SKILL.md` frontmatter (`name`, `description`, `disable-model-invocation`, `argument-hint`, `metadata`) and `agents/openai.yaml` (`interface.display_name`, `interface.short_description`, `policy.allow_implicit_invocation`). The 16 skills with `disable-model-invocation: true` are exactly the 16 with `allow_implicit_invocation: false`. No `SKILL.md` sentence refers to the yaml file.

## Capability table

Hard = the skill's procedure stops working without it (a step cannot be performed, or the skill's own completion criterion cannot be met). Soft = the skill degrades: a fallback exists in the text, or the step gets slower or noisier. Evidence column gives the strongest single `path:line`; §1–§6 carry the quotes.

| # | Capability, as the skills call it | Skills that need it | Hard / soft | Evidence |
| --- | --- | --- | --- | --- |
| 1 | "the Skill tool": invoke another skill by name from inside a running skill | grill-me, grill-with-docs, handoff, implement, implement-spec, improve-codebase-architecture, retro, tdd, triage, wayfinder, auto-matt | Hard | `grill-me/SKILL.md:7`; `implement/SKILL.md:11` |
| 2 | Skill tool called twice in one step, both skills live | grill-with-docs, improve-codebase-architecture, triage, wayfinder | Hard | `grill-with-docs/SKILL.md:7`; `wayfinder/SKILL.md:79` |
| 3 | Skill tool available inside a subagent | implement-spec, wayfinder | Hard | `implement-spec/SKILL.md:31`; `wayfinder/SKILL.md:77` |
| 4 | A skill invoked as reference, not as a session | tdd | Soft | `tdd/SKILL.md:26` |
| 5 | Skill frontmatter: `name`, `description`, `disable-model-invocation`, `argument-hint`, `metadata` | all 28 | Hard | `handoff/SKILL.md:2-5`; `teach/SKILL.md:2-5` |
| 6 | Model-invoked vs user-invoked gating (description always loaded vs not; user-invoked unreachable by other skills; router can only hint) | writing-for-agents, retro, ask-matt, all 28 by construction | Hard | `writing-for-agents/SKILL-MECHANICS.md:9,10,22`; `retro/SKILL.md:44` |
| 7 | Skill discovery: an "available skills" list, and skill folders side by side on disk | setup-matt-pocock-skills, auto-matt | Hard for auto-matt; soft for setup §B | `setup-matt-pocock-skills/SKILL.md:29`; `auto-matt/SKILL.md:9` |
| 8 | Read a skill's `SKILL.md` from disk and drive it without the Skill tool | auto-matt, ask-matt | Hard for auto-matt | `auto-matt/SKILL.md:6,9`; `ask-matt/SKILL.md:11` |
| 9 | Human slash-command invocation, with arguments passed to the skill | ask-matt (every `/name`), handoff, teach, to-tickets, code-review, triage, auto-matt | Hard for the four argument-handling skills | `handoff/SKILL.md:4,18`; `to-tickets/SKILL.md:17` |
| 10 | Companion file `agents/openai.yaml` (`interface.*`, `policy.allow_implicit_invocation`) | all 28 (file present) | No `SKILL.md` sentence requires it — see §1.6 | `setup-matt-pocock-skills/agents/openai.yaml` |
| 11 | Subagent with a fresh context window; the prompt is its only channel | code-review, codebase-design, grilling, implement-spec, improve-codebase-architecture, research, wayfinder, ask-matt | Hard | `implement-spec/SKILL.md:15`; `code-review/SKILL.md:11,65` |
| 12 | Named subagent roles: exploration, implementer, merger, Standards, Spec, research, "reviewer agent" | implement-spec, code-review, wayfinder, retro | Hard | `implement-spec/SKILL.md:25,29,34`; `code-review/SKILL.md:62,68` |
| 13 | Parallel subagents in one step (2, and 3+) | code-review, codebase-design, implement-spec, wayfinder, ask-matt | Hard | `code-review/SKILL.md:58,60`; `codebase-design/DESIGN-IT-TWICE.md:21` |
| 14 | Foreground subagent: blocks, returns a report | code-review | Hard for code-review | `code-review/SKILL.md:60` |
| 15 | Background subagent: parent keeps working, then gets a completion notice and a report | research, implement-spec, wayfinder, ask-matt | Hard for research and implement-spec | `research/SKILL.md:6`; `implement-spec/SKILL.md:19` |
| 16 | Subagent writes files, including outside the repo, readable by later subagents | implement-spec, research, wayfinder | Hard | `implement-spec/SKILL.md:25`; `research/SKILL.md:11,12` |
| 17 | One git worktree and branch per implementer subagent, then cleanup | implement-spec | Hard for implement-spec | `implement-spec/SKILL.md:29,30,42` |
| 18 | Subagent runs git (reset, merge, branch, push) and the tracker CLI | implement-spec, wayfinder | Hard | `implement-spec/SKILL.md:30,32`; `wayfinder/SKILL.md:115` |
| 19 | Subagent dispatch is a real context boundary (an inline call clears nothing) | writing-for-agents | Hard | `writing-for-agents/SKILL.md:49` |
| 20 | `/clear`: empty the window; the old session stays resumable | ask-matt | Hard for the per-ticket loop | `ask-matt/SKILL.md:26`; `ask-matt/PHASE-BOUNDARIES.md:12,23` |
| 21 | `/compact` with an instruction argument, seeding a fresh session | ask-matt | Hard (option 5 of 5 in the tree) | `ask-matt/PHASE-BOUNDARIES.md:15,38` |
| 22 | A fresh session seeded from a handoff file | ask-matt, handoff | Hard for the prototype detour | `ask-matt/SKILL.md:21`; `handoff/SKILL.md:8` |
| 23 | Session logs on disk that the agent can search; a session identifiable after `/clear` | retro, ask-matt | Hard for retro | `retro/SKILL.md:13`; `ask-matt/SKILL.md:38` |
| 24 | A context budget the agent can reason about (~150k smart zone; 100K-token session; slice sized to one fresh window) | ask-matt, wayfinder, to-tickets, retro, writing-for-agents | Soft | `ask-matt/SKILL.md:40`; `wayfinder/SKILL.md:57` |
| 25 | Ask the user and wait for a reply (plain-text rounds; no tool named) | grilling, to-tickets, to-spec, setup-matt-pocock-skills, triage, code-review, diagnosing-bugs, improve-codebase-architecture, teach, tdd, prototype, implement, to-questionnaire, wayfinder, wizard, auto-matt | Hard | `grilling/SKILL.md:8`; `to-tickets/SKILL.md:50,56` |
| 26 | Confirmation gates the agent must not cross in the same turn | auto-matt, grilling, triage, setup-matt-pocock-skills, to-tickets, teach, tdd, wizard | Hard | `auto-matt/SKILL.md:10`; `grilling/SKILL.md:30` |
| 27 | Telling whether the user is present / AFK (no presence API named) | ask-matt, diagnosing-bugs, prototype, wayfinder, triage | Soft | `prototype/SKILL.md:12,17`; `diagnosing-bugs/SKILL.md:98` |
| 28 | A terminal the user types into, for HITL scripts the agent launches but must not finish | diagnosing-bugs, wizard | Hard for those two paths | `diagnosing-bugs/SKILL.md:35,64`; `wizard/SKILL.md:43` |
| 29 | Issue-tracker CLI (`gh` / `glab`): issues, comments, labels, sub-issues, native blocking, blocker counts, assignees, PRs, label creation, repo identity | to-spec, to-tickets, triage, wayfinder, implement, implement-spec, code-review, setup-matt-pocock-skills, wizard | Hard | `setup-matt-pocock-skills/issue-tracker-github.md:3,10,11,12` |
| 30 | Repo configuration auto-loaded into the agent's context (`CLAUDE.md` / `AGENTS.md` plus the `docs/agents/*.md` they point at) | code-review, implement-spec, to-spec, to-tickets, triage, wayfinder, setup-matt-pocock-skills, retro, writing-for-agents | Hard | `to-tickets/SKILL.md:11`; `retro/SKILL.md:41` |
| 31 | Tracker assignee as a claim / lock, and other sessions editing the tracker concurrently | wayfinder, ask-matt | Hard for the claim; soft for concurrency | `wayfinder/SKILL.md:67,128` |
| 32 | Domain docs conventions (`GLOSSARY.md`, `GLOSSARY-MAP.md`, `docs/adr/`): read before exploring, created lazily | diagnosing-bugs, tdd, to-spec, to-tickets, triage, improve-codebase-architecture, pr, wait-what, domain-modeling, codebase-design, setup-matt-pocock-skills | Soft to read; hard to write for domain-modeling, improve-codebase-architecture, triage | `setup-matt-pocock-skills/domain.md:5-11`; `domain-modeling/SKILL.md:40` |
| 33 | Authoring repo guardrails (pre-commit hook, CI job, linter rule) | retro | Soft | `retro/SKILL.md:18,19` |
| 34 | Shell: bash, task runners, typecheck and test commands, curl, headless browser, `git bisect run` | implement, tdd, diagnosing-bugs, prototype, code-review, triage, wizard, setup-matt-pocock-skills, improve-codebase-architecture | Hard | `implement/SKILL.md:13`; `diagnosing-bugs/SKILL.md:29,33` |
| 35 | Git: branch, worktree, merge, diff, log, rev-parse, bisect, commit, push, remote, init, mv | implement, implement-spec, code-review, prototype, wayfinder, improve-codebase-architecture, diagnosing-bugs, setup-matt-pocock-skills, wizard, domain-modeling | Hard | `code-review/SKILL.md:21,23`; `setup-matt-pocock-skills/SKILL.md:23,25,51` |
| 36 | Filesystem read/write anywhere, including the OS temp dir and paths outside the repo | handoff, improve-codebase-architecture, implement-spec, research, teach, to-questionnaire, triage, domain-modeling, setup-matt-pocock-skills | Hard | `handoff/SKILL.md:8`; `improve-codebase-architecture/SKILL.md:39` |
| 37 | Opening a file or URL for the user (`xdg-open` / `open` / `start` / a CLI) | improve-codebase-architecture, teach, prototype, wizard | Soft | `improve-codebase-architecture/SKILL.md:39`; `teach/SKILL.md:55` |
| 38 | Reaching external primary sources (docs, source code, third-party APIs, communities) — mechanism unnamed | research, wayfinder, teach, wizard | Hard for research, teach and wayfinder research tickets | `research/SKILL.md:10`; `teach/SKILL.md:30,95` |
| 39 | Screenshots and user-supplied artifacts (HAR, log dump, screen recording) | pr, diagnosing-bugs | Soft | `pr/SKILL.md:21,162`; `diagnosing-bugs/SKILL.md:55` |
| 40 | MCP / custom tooling (named once, as something to audit) | retro | Soft — not a requirement | `retro/SKILL.md:21` |

## 1. Skills: packaging, discovery, invocation

### 1.1 "The Skill tool" (rows 1–4)

**DOCUMENTED.** The only tool name in the whole set. Twenty call sites in eleven files:

- `grill-me/SKILL.md:7` — "Call the Skill tool with \"grilling\"."
- `grill-with-docs/SKILL.md:7` — "Call the Skill tool twice, for \"grilling\" and \"domain-modeling\"."
- `handoff/SKILL.md:12` — "naming which skills the next agent should call the Skill tool for."
- `implement/SKILL.md:11` — "Call the Skill tool with \"tdd\" where possible, at pre-agreed seams."; `implement/SKILL.md:17` — "Then call the Skill tool with \"code-review\" to review the work."
- `implement-spec/SKILL.md:31` — "calls the Skill tool with `tdd` to build the ticket;"; `implement-spec/SKILL.md:38` — "call the Skill tool with `code-review` on the integration branch."
- `improve-codebase-architecture/SKILL.md:13` — "Call the Skill tool with \"codebase-design\" for the architecture vocabulary"; `:64` — "call the Skill tool twice, for \"grilling\" and \"domain-modeling\""; `:71` — "Call the Skill tool with \"codebase-design\" and use its design-it-twice parallel sub-agent pattern."
- `retro/SKILL.md:11` — "Call the Skill tool with `writing-for-agents` for the style guide to steering files."
- `tdd/SKILL.md:26` — "call the Skill tool with \"codebase-design\" for the vocabulary … it is a reference to consult, not a session to run."
- `triage/SKILL.md:76` — "call the Skill tool twice, for \"grilling\" and \"domain-modeling\"".
- `wayfinder/SKILL.md:77` — "Resolved by a subagent that calls the Skill tool with \"research\"."; `:78` — "Call the Skill tool with \"prototype\"."; `:79` — "Always call the Skill tool twice, for \"grilling\" and \"domain-modeling\"."; `:111`, `:115`, `:124` — the same two calls in charting and in resolution.
- `auto-matt/SKILL.md:9` — "whenever an active skill says `Call the Skill tool with "<skill>"`".

**DOCUMENTED.** The eight skills ever named as a target are `grilling`, `domain-modeling`, `tdd`, `code-review`, `codebase-design`, `writing-for-agents`, `research`, `prototype` — all model-invoked (none carries `disable-model-invocation`). This matches the rule the set states for itself in `writing-for-agents/SKILL-MECHANICS.md:9`: "A **model-invoked** skill keeps a `description`, so the agent can fire it autonomously, and other skills can reach it."

**DOCUMENTED.** "Twice" is a real requirement, not emphasis: `wayfinder/SKILL.md:79` says "Always", and `improve-codebase-architecture/SKILL.md:64` runs the grilling loop with both skills live ("Walk the decision tree with them…") while `:66` adds "Side effects happen inline as decisions crystallize".

### 1.2 Frontmatter (row 5)

**DOCUMENTED.** Exactly five keys appear across the 28 `SKILL.md` files: `name` (28), `description` (28), `disable-model-invocation` (16), `argument-hint` (2: `handoff/SKILL.md:4`, `teach/SKILL.md:5`), `metadata` (1: `pr/SKILL.md:4-9`). No `allowed-tools`, `model`, `hooks`, `mcpServers` or `isolation` field appears anywhere.

### 1.3 Model-invoked vs user-invoked (row 6)

**DOCUMENTED.** `writing-for-agents/SKILL-MECHANICS.md:10` — "A **user-invoked** skill strips the description from the agent's reach: only the human typing its name can invoke it, and no other skill can." `:14` — "Shared reference that two user-invoked skills both need can live in neither: with no descriptions, neither can fire the other." `:22` — the cure is "a **router skill**: one user-invoked skill that names the others and when to reach for each … It can only hint, never fire them."

**DOCUMENTED.** `ask-matt` is exactly that router (`ask-matt/SKILL.md:3` "A router over the skills in this repo.", `:4` `disable-model-invocation: true`), and it obeys the rule: `ask-matt/SKILL.md:11` — "Before stating what a skill does or recommending a step be skipped, read that skill's SKILL.md: the summaries here are for orientation only."

**DOCUMENTED.** The always-loaded description is treated as a budget, not a detail: `writing-for-agents/SKILL.md:24` — "**Context load** is the cost of always-loaded material on the agent's window: an `AGENTS.md` line, a skill description, anything sitting in context every turn"; `retro/SKILL.md:44` — "Skills: use skills for docs (since their description goes into the agent's context window), or for user-invoked commands." `ask-matt/SKILL.md:64` — "Two model-invoked references that run *beneath* the other skills"; `:32` — "It's model-invoked, so the agent reaches for it whenever it writes a PR."; `:90` — "Model-invoked, so the agent reaches for it the moment it hits a wall only you can pass."

### 1.4 Discovery, and reading a skill from disk (rows 7–8)

**DOCUMENTED.** `setup-matt-pocock-skills/SKILL.md:29` — "Is the `triage` skill installed? (a `triage` skill folder alongside this one, or `triage` in your available skills.) This decides whether Section B runs at all." Two discovery channels: a folder on disk beside the current skill, and a list of available skills.

**DOCUMENTED.** `auto-matt` needs the on-disk layout and does not use the Skill tool at all: `auto-matt/SKILL.md:6` — "Read `../ask-matt/SKILL.md` to route the work, then drive the flow yourself instead of waiting for the user to invoke each `/<skill>`"; `:9` — "At every transition to a `/<skill>` on the path … your very first action is to read `../<skill>/SKILL.md` before doing or deciding anything in that phase." `:8` — "Never execute a step from its summary in `ask-matt` or from memory." Without a stable `../<skill>/SKILL.md` path, `auto-matt` has no procedure.

### 1.5 Slash commands and arguments (row 9)

**DOCUMENTED.** `ask-matt` names every skill as a slash command (`/grill-with-docs`, `/to-spec`, `/implement`, `/clear`, `/compact`, …). Four skills read arguments: `handoff/SKILL.md:18` — "If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly."; `to-tickets/SKILL.md:17` — "If the user passes a reference (a spec path, an issue number or URL) as an argument, fetch it and read its full body and comments."; `code-review/SKILL.md:30` — "A path the user passed as an argument."; `teach/SKILL.md:5` and `handoff/SKILL.md:4` declare `argument-hint`. `triage/SKILL.md:49` — "The maintainer invokes `/triage` and describes what they want in natural language."

### 1.6 The second packaging surface (row 10)

**DOCUMENTED (file content) / UNKNOWN (who reads it).** Every one of the 28 folders contains `agents/openai.yaml` with two keys: `interface` (`display_name`, `short_description`) and, in 16 of them, `policy.allow_implicit_invocation: false`. The 16 are exactly the 16 with `disable-model-invocation: true` (`ask-matt`, `grill-me`, `grill-with-docs`, `handoff`, `implement`, `implement-spec`, `improve-codebase-architecture`, `retro`, `setup-matt-pocock-skills`, `teach`, `to-questionnaire`, `to-spec`, `to-tickets`, `triage`, `wait-what`, `wayfinder`). No `SKILL.md` in the set mentions `openai.yaml`, `display_name` or `allow_implicit_invocation`, so whether a harness must read it is not stated anywhere in the skills.

## 2. Subagents

### 2.1 A fresh context window, and the prompt as the only channel (rows 11, 19)

**DOCUMENTED.** Nine skills dispatch subagents, and every one of them says "fresh context window":

- `code-review/SKILL.md:11` — "Both axes run as **parallel sub-agents** so they don't pollute each other's context, then this skill aggregates their findings. Start every sub-agent with a fresh context window."
- `implement-spec/SKILL.md:15` — "Delegate all hands-on work, including debugging, to subagents, each started with a fresh context window."
- `codebase-design/DESIGN-IT-TWICE.md:21` — "Spawn 3+ sub-agents in parallel, each with a fresh context window."
- `improve-codebase-architecture/SKILL.md:27` — "Then spawn a sub-agent with a fresh context window to walk the codebase."
- `research/SKILL.md:6` — "Start it with a fresh context window."
- `wayfinder/SKILL.md:115` — "spin up a subagent with a fresh context window that calls the Skill tool with \"research\"".
- `grilling/SKILL.md:28` — "dispatch a sub-agent with a fresh context window to find it; don't ask the user for anything you could look up yourself."
- `ask-matt/PHASE-BOUNDARIES.md:14` — "| **Subagent** | Send the task to its own context window and get a report back. |"; `ask-matt/SKILL.md:76` — "**Subagent**: send a tightly-scoped task to its own window and get a report back."

**DOCUMENTED.** The subagent gets nothing but the prompt: `code-review/SKILL.md:65` — "The list of standards-source files you found in step 3, **plus the smell baseline from step 3** pasted in full (the sub-agent has no other access to it)." `implement-spec/SKILL.md:17` — "Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers." `codebase-design/DESIGN-IT-TWICE.md:23` — "Prompt each sub-agent with a separate technical brief"; `:30` — "Include both [SKILL.md](SKILL.md) vocabulary and GLOSSARY.md vocabulary in the brief so each sub-agent names things consistently".

**DOCUMENTED.** The dispatch must really clear context: `writing-for-agents/SKILL.md:49` — "Hiding only works across a real context boundary (a hand-off or a subagent dispatch; an inline call leaves the later steps in context and clears nothing)."

### 2.2 Named roles (row 12)

**DOCUMENTED.** `implement-spec/SKILL.md:25` — "Use an **exploration subagent**"; `:29` — "Use a fresh **implementer subagent** for each ticket"; `:34` — "merge its work to the integration branch with a **merger subagent**"; `:38` — "Fix all issues raised by the code review in a single fresh **implementer subagent**." `code-review/SKILL.md:62` — "**Standards sub-agent prompt** should include:"; `:68` — "**Spec sub-agent prompt** should include:". `wayfinder/SKILL.md:115` — "**Fire the research subagents.**" `retro/SKILL.md:19` — "should the **reviewer agent** be given a new rule to enforce?"; `:31` — "The implementation agent has the most **context pressure**."; `:33` — "The review agent has the least context pressure - it receives a diff, so no exploration needed."

### 2.3 Parallel, foreground, background (rows 13–15)

**DOCUMENTED.** Parallel: `code-review/SKILL.md:58` — "### 4. Spawn both sub-agents in parallel"; `:60` — "Issue both sub-agent calls together, in the foreground, and aggregate the reports they return."; `codebase-design/DESIGN-IT-TWICE.md:17` — "Show this to the user, then immediately proceed to Step 2. The user reads and thinks while the sub-agents work in parallel."; `implement-spec/SKILL.md:36` — "kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency."; `ask-matt/SKILL.md:27` — "runs implementer subagents across the ready **frontier** in parallel"; `wayfinder/SKILL.md:115` — "to resolve it in parallel".

**DOCUMENTED.** Foreground is required by `code-review` (`:60`, above) — and its step 1 exists to fail early rather than inside the pair: `code-review/SKILL.md:23` — "A bad ref or empty diff should fail here, not inside two parallel sub-agents."

**DOCUMENTED.** Background is required by three: `research/SKILL.md:6` — "Spin up a **background agent** to do the research, so you keep working while it reads."; `implement-spec/SKILL.md:19` — "**Implementer subagents** should be run in the background where possible for maximum concurrency."; `wayfinder/SKILL.md:115` — "Push the branch but open no PR: it is never merged." (the parent continues charting). `ask-matt/SKILL.md:88` — "delegate reading legwork to a **background agent** … Keep working while it reads."; `ask-matt/PHASE-BOUNDARIES.md:36` — "Is it scoped tightly enough to run with you away from the keyboard, no steering? Then send it to a **subagent** and leave this session untouched. Automated review is the standard case: the agent reads the diff and reports, and you aren't needed while it does."

**DOCUMENTED.** Completion must be observable to the parent: `implement-spec/SKILL.md:34` — "Once an **implementer subagent** completes, merge its work…"; `code-review/SKILL.md:78` — "Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned."

### 2.4 What a subagent must be able to do (rows 16–18)

**DOCUMENTED.** Write files, including outside the repo: `implement-spec/SKILL.md:25` — "Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents." `research/SKILL.md:11` — "Write the findings to a single Markdown file, citing each claim's source."; `:12` — "Save it where the repo already keeps such notes; match the existing convention".

**DOCUMENTED.** Git, per implementer, in its own worktree: `implement-spec/SKILL.md:29` — "Use a fresh **implementer subagent** for each ticket, each in its own worktree on its own branch."; `:30` — "confirms its worktree is based on the integration branch before starting, and resets onto it if not;"; `:32` — "merges the integration branch tip into its own branch before reporting done"; `:42` — "Clean up all **implementer subagent** worktrees." `wayfinder/SKILL.md:115` — "capturing its findings on a throwaway `research/<name>` branch with a context pointer from the ticket."

**DOCUMENTED.** Call skills: `implement-spec/SKILL.md:31` and `wayfinder/SKILL.md:77`, `:115` (quoted in §1.1).

### 2.5 The parent's side of the orchestration

**DOCUMENTED.** `implement-spec/SKILL.md:11` — "The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work."; `:13` — "The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed."; `:27` — "Create the integration branch. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets."; `:40` — "If a draft PR exists, rewrite its body (keeping the closing references), comment the code review's reports on it and mark it ready for review."

### 2.6 What is *not* required

**DOCUMENTED (absence).** Across all 50 Markdown files: no skill asks a subagent to spawn a subagent; no skill mentions a fork, an agent team or a teammate; no skill mentions plan mode, a todo tool, or any built-in tool name other than "the Skill tool". `ask-matt/PHASE-BOUNDARIES.md:9-15` enumerates the five phase-boundary moves and fork is not among them; "forking" appears twice, both times as ordinary English (`ask-matt/SKILL.md:75` and `ask-matt/PHASE-BOUNDARIES.md:32` — "or forking a side task you found **mid-phase** without derailing what you're doing").

## 3. Session and context management

### 3.1 `/clear` (row 20)

**DOCUMENTED.** `ask-matt/SKILL.md:26` — "**`/implement`** per ticket, **`/clear`ing context between each one**."; `:38` — "Keep steps 1–3 in **one unbroken context window** (don't compact or clear until after `/to-tickets`)"; `:74` — "**`/clear`**: empty the window, when nothing here matters to what's next." `ask-matt/PHASE-BOUNDARIES.md:12` — "| **`/clear`** | Empty the context window and start from nothing. |"; `:23` — "It is the cheapest move on the board: it takes no time and hands back the whole window. `/clear` also isn't terminal: the old session stays resumable."

### 3.2 `/compact`, with an instruction (row 21)

**DOCUMENTED.** `ask-matt/PHASE-BOUNDARIES.md:15` — "| **`/compact`** | Compress this context and seed a fresh session with the summary. |"; `:38` — "**5. Otherwise, `/compact`.** Relevant context, same harness, same directory, and you need to stay in the loop: this is where the tree lands, and it lands here often. Pass it an instruction (`/compact we're going to QA this area`) so the summary keeps what the next phase needs."; `:40` — "`/compact` is the **default, not the first reach**." `ask-matt/SKILL.md:40` — "If a session approaches it before `/to-tickets`, don't push on degraded; `/compact` at the nearest phase boundary and carry on"; `:77` — "**`/compact`** compresses this context and seeds a fresh session with it."

### 3.3 A fresh session from a file (row 22)

**DOCUMENTED.** `ask-matt/SKILL.md:21` — "**`/handoff`** out, then open a fresh session against that file,"; `ask-matt/PHASE-BOUNDARIES.md:13` — "| **`/handoff`** | Write a portable markdown file and seed a session anywhere with it. |"; `:29` — "swapping to a **new harness** (Claude → Codex)". `handoff/SKILL.md:8` — "Write a handoff document summarising the current conversation so a fresh agent can continue the work."; `:10` — "tell the next agent that every claim was true then but may have moved on: check any state (branches, PRs, issues) before acting on it."

### 3.4 Session logs (row 23)

**DOCUMENTED.** `retro/SKILL.md:13` — "Read the primary sources for the session the user specifies. This may mean searching through session logs on this machine. If the user doesn't specify a session, default to the current one." `ask-matt/SKILL.md:38` — "Run `/retro` in the session it's looking back on, before you clear; after clearing, point it at that session's log instead." **UNKNOWN** — no skill says where those logs live or what format they take.

### 3.5 Context budget (row 24)

**DOCUMENTED.** `ask-matt/SKILL.md:40` — "The limit on this is the **[smart zone](https://www.aihero.dev/ai-coding-dictionary/smart-zone)**: the window (~150k tokens on state-of-the-art models) within which the model still reasons sharply." `ask-matt/PHASE-BOUNDARIES.md:21` — "or you have enough [smart zone](https://www.aihero.dev/ai-coding-dictionary/smart-zone) left (~150k tokens) for the next phase to fit." `wayfinder/SKILL.md:57` — "Its body is the question, sized to one 100K token agent session". `to-tickets/SKILL.md:33` — "Each slice is sized to fit in a single fresh context window". `retro/SKILL.md:31` — "The implementation agent has the most **context pressure**." No skill names an API for reading the remaining budget; the requirement is that the agent can judge it.

## 4. Human in the loop

### 4.1 Ask, and wait (rows 25–26)

**DOCUMENTED.** The pattern is a plain-text round with a recommended answer, then a stop: `grilling/SKILL.md:8` — "Ask the whole frontier in one round: number each question and give your recommended answer. Then wait for the user's answers before the next round."; `:24` — "Word each question so \"yes\" accepts your recommended answer."; `:30` — "Do not act on it until the user confirms you have reached a shared understanding."

Other gates, all hard: `to-tickets/SKILL.md:50` — "Ask the user:"; `:56` — "Iterate until the user approves the breakdown."; `to-spec/SKILL.md:17` — "Check with the user that these seams match their expectations."; `tdd/SKILL.md:22` — "Before writing any test, write down the seams under test and confirm them with the user."; `setup-matt-pocock-skills/SKILL.md:15` — "Explore, present what you found, confirm with the user, then write."; `:34` — "One section, one answer, then the next."; `:36` — "Lead each section with the recommended answer so the user can accept it in a word."; `:80` — "If neither exists, ask the user which one to create; don't pick for them."; `triage/SKILL.md:41` — "flag it and ask the maintainer before doing anything else"; `:66` — "Let the maintainer pick."; `:72` — "Wait for direction."; `:90` — "Confirm what you're about to do (role changes, comment, close), then act."; `code-review/SKILL.md:32` — "ask the user where the spec is"; `improve-codebase-architecture/SKILL.md:60` — "After the file is written, ask the user: \"Which of these would you like to explore?\""; `teach/SKILL.md:75` — "your first job should be to question the user on why they want to learn this"; `:79` — "Confirm with the user before changing the mission."; `implement/SKILL.md:9` — "If the reference is ambiguous, ask."; `to-questionnaire/SKILL.md:12` — "Ask, in one exchange, the recipient's role, expertise, and relationship to the user."; `diagnosing-bugs/SKILL.md:16` — "say so and ask the user."; `:55` — "Ask the user for: (a) access to whatever environment reproduces it…"; `wayfinder/SKILL.md:112` — "Stop and ask the user how they'd like to proceed."; `wizard/SKILL.md:23` — "show the user the ordered list of stages and the values each produces, and confirm".

**DOCUMENTED.** The gate is a turn boundary, not a tool: `auto-matt/SKILL.md:10` — "stop to wait for the user whenever that skill asks a question or requires confirmation—never cross a confirmation gate in the same turn." No skill names a question tool, and `grilling`'s format (text plus a recommended answer) does not need one.

### 4.2 Presence / AFK (row 27)

**DOCUMENTED, softly.** `prototype/SKILL.md:12` — "using the user's prompt, the surrounding code, or by asking if the user is around"; `:17` — "If the question is genuinely ambiguous and the user isn't reachable, default to whichever branch better matches the surrounding code". `prototype/LOGIC.md:20` — "whether the user is watching now or returning to it AFK"; `prototype/UI.md:44` — "This works whether the user is here to push back or not." `diagnosing-bugs/SKILL.md:98` — "Don't block on it; proceed with your ranking if the user is AFK." `wayfinder/SKILL.md:75` — "Every ticket is either **HITL** (human in the loop, worked _with_ a human who speaks for themselves) or **AFK**, driven by the agent alone. A HITL ticket only resolves through that live exchange; the agent never stands in for the human's side of it". **UNKNOWN** — no skill names a way to detect presence; the skills treat AFK-ness as a property of the task, decided by reading or asking.

### 4.3 A terminal the user drives (row 28)

**DOCUMENTED.** `diagnosing-bugs/SKILL.md:35` — "**HITL bash script.** Last resort. If a human must click, drive _them_ with `scripts/hitl-loop.template.sh` so the loop is still structured."; `:64` — "**Agent-runnable**: you can run it unattended; a human in the loop only via `scripts/hitl-loop.template.sh`." `diagnosing-bugs/scripts/hitl-loop.template.sh:4` — "The agent runs the script; the user follows prompts in their terminal." `wizard/SKILL.md:43` — "Don't run it end-to-end yourself: it opens browsers and blocks on human input. Trace it statically instead". The scripts assume a real TTY: `wizard/template.sh:15` — "if [[ -t 1 ]] && command -v tput"; `:81` — "read -r _ || true"; `:130` — "read -rs input || true".

## 5. Issue tracker and repo configuration

### 5.1 The tracker CLI (row 29)

**DOCUMENTED.** `setup-matt-pocock-skills/SKILL.md:40` — "They need to know whether to call `gh issue create`, write a markdown file under `.scratch/`, or follow some other workflow you describe." Three trackers ship as templates, and the skills are written against their operations:

- `setup-matt-pocock-skills/issue-tracker-github.md:3` — "Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations."; `:10` — sub-issues via `gh issue create --parent` / `--add-sub-issue` "(`gh` 2.94+)" with an older-`gh` `gh api` fallback; `:11` — "**Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation"; `:12` — "**Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`"; `:13-15` — comment, label, close; `:19` — "before the first `gh issue create` of a session, check the target with `gh repo view --json nameWithOwner`"; `:27-29` — PR read, diff, external-PR listing, comment, label, close; `:48` — the frontier query over sub-issues; `:49` — "**Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write."
- `setup-matt-pocock-skills/issue-tracker-gitlab.md:3` — "Use the [`glab`](https://gitlab.com/gitlab-org/cli) CLI for all operations."; `:43` — "Native blocking links are a Premium/Ultimate feature; on the free tier (or where unavailable) fall back to a `Blocked by: #<n>, #<n>` line"; `:45` — "**Claim**: `glab issue update <n> --assignee @me`".
- `setup-matt-pocock-skills/issue-tracker-local.md:29` — "**Claim**: set `Status: claimed` and save before any work."

**DOCUMENTED.** The consumers: `to-spec/SKILL.md:19` — "publish it to the project issue tracker. Apply the `ready-for-agent` triage label - no need for additional triage."; `to-tickets/SKILL.md:63` — "publish one issue per ticket in dependency order (blockers first) so each ticket's blocking edges can reference real identifiers. Use the platform's native blocking relationship where it has one … If the source was an existing issue, make each ticket its sub-issue (tracker doc's operation). Apply the `ready-for-agent` triage label unless instructed otherwise"; `:67` — "Do NOT close or modify any parent issue."; `triage/SKILL.md:13` — "Every comment or issue posted to the issue tracker during triage **must** start with this disclaimer:"; `:58` — "Query the issue tracker and present three buckets, oldest first"; `:70` — "Read the full issue or PR (body, comments, labels, author, dates; for a PR, the diff too)"; `:74` — "For a PR, confirm the diff does what it claims: check it out, run the relevant tests or commands."; `implement/SKILL.md:9` — "fetch it (and its spec, if any) from the issue tracker"; `code-review/SKILL.md:29` — "Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched via the workflow in the tracker doc."; `wayfinder/SKILL.md:69` — "Blocking uses the tracker's **native** dependency relationship: essential because it renders the frontier _visually_ in the tracker's own UI". `wizard/template.sh:157` — "if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then" (and `:158`, `:172` for `gh secret set` / `gh variable set`); `setup-matt-pocock-skills/SKILL.md:108` — "create each configured label the tracker lacks (`gh label create` / `glab label create`)".

### 5.2 Repo configuration already in context (row 30)

**DOCUMENTED.** Six skills state the precondition in the same words: `to-tickets/SKILL.md:11`, `to-spec/SKILL.md:9`, `triage/SKILL.md:43`, `wayfinder/SKILL.md:25`, `implement-spec/SKILL.md:9`, `code-review/SKILL.md:13` — "The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`." What provides it is the repo's steering file: `setup-matt-pocock-skills/SKILL.md:24` — "`AGENTS.md` and `CLAUDE.md` at the repo root: does either exist? Is there already an `## Agent skills` section in either?"; `:84` — "If an `## Agent skills` block already exists in the chosen file, update its contents in-place rather than appending a duplicate."; `:78-82` — "If `CLAUDE.md` exists, edit it. Else if `AGENTS.md` exists, edit it. … Never create `AGENTS.md` when `CLAUDE.md` already exists (or vice versa)". The block points at `docs/agents/issue-tracker.md`, `docs/agents/triage-labels.md`, `docs/agents/domain.md` (`:88-102`). `retro/SKILL.md:41` — "`CLAUDE.md`/`AGENTS.md`: these files are pushed to the context window of any agent working in this repo."; `:20` — "**Global AGENTS.md** … in the repo OR the user's global scope".

### 5.3 Claiming, and concurrent sessions (row 31)

**DOCUMENTED.** `wayfinder/SKILL.md:67` — "A session **claims** a ticket by assigning it to the dev driving the map, **first**, before any work, so concurrent sessions skip it. That assignee _is_ the claim: an open, unassigned ticket is unclaimed."; `:128` — "The user may run unblocked tickets in parallel, so expect other sessions to be editing the tracker concurrently." `ask-matt/SKILL.md:26` — "on a real tracker the edges become native blocking links, so any ticket whose blockers are done can be grabbed."

### 5.4 Domain docs (row 32)

**DOCUMENTED.** `setup-matt-pocock-skills/domain.md:5-9` — "## Before exploring, read these — **`GLOSSARY.md`** at the repo root, or **`GLOSSARY-MAP.md`** … **`docs/adr/`**: read ADRs that touch the area you're about to work in."; `:11` — "If any of these files don't exist, **proceed silently**." Readers: `diagnosing-bugs/SKILL.md:10`, `tdd/SKILL.md:10`, `to-spec/SKILL.md:13`, `to-tickets/SKILL.md:21`, `triage/SKILL.md:70`, `improve-codebase-architecture/SKILL.md:14,25`, `pr/SKILL.md:37` ("Use the user's domain language from `GLOSSARY.md`."), `wait-what/SKILL.md:7` ("use the ubiquitous language from `GLOSSARY.md` (follow `GLOSSARY-MAP.md` to the right one if the repo has more than one)"). Writers: `domain-modeling/SKILL.md:40` — "Create files lazily: only when you have something to write."; `:62` — "When a term is resolved, update `GLOSSARY.md` right there. Don't batch these up"; `improve-codebase-architecture/SKILL.md:68` — "Add the term to `GLOSSARY.md`. Create the file lazily if it doesn't exist."; `triage/SKILL.md:76` — "updating `GLOSSARY.md`/ADRs inline as decisions land".

## 6. Shell, git, filesystem, network

### 6.1 Shell and git (rows 34–35)

**DOCUMENTED.** `implement/SKILL.md:13` — "Run typechecking regularly, single test files regularly, and the full test suite once at the end."; `:15` — "Once done, commit your work to the current branch." `code-review/SKILL.md:21` — "The diff is `git diff --merge-base <fixed-point>` plus the untracked files (`git ls-files --others --exclude-standard`). List the commits with `git log <fixed-point>..HEAD --oneline`."; `:23` — "confirm the fixed point resolves (`git rev-parse <fixed-point>`)". `diagnosing-bugs/SKILL.md:29` — "**Headless browser script** (Playwright / Puppeteer) that drives the UI and asserts on DOM/console/network."; `:33` — "automate \"boot at state X, check, repeat\" so you can `git bisect run` it". `improve-codebase-architecture/SKILL.md:23` — "walk back a good stretch of the commit history (`git log --oneline`)". `prototype/SKILL.md:22` — "A UI prototype starts from one command in the project's task runner: `pnpm <name>`, `python <path>`, `bun <path>`, etc."; `:26` — "commit it to a throwaway branch, out of main, and leave a context pointer to that branch on the implementation issue". `setup-matt-pocock-skills/SKILL.md:23` — "`git remote -v` and `.git/config`"; `:25` — "offer to `git mv` it"; `:51` — "(`git init` if needed, `git remote add origin <url>`) … Done when `gh repo view` / `glab repo view` prints the project from inside this directory". `wizard/SKILL.md:41` — "`bash -n <script>`; run `shellcheck` if available."

### 6.2 Filesystem, including outside the repo (row 36)

**DOCUMENTED.** `handoff/SKILL.md:8` — "Save to the temporary directory of the user's OS (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows) - not the current workspace." `improve-codebase-architecture/SKILL.md:39` — "Write a self-contained HTML file to the OS temp directory so nothing lands in the repo. Resolve the temp dir from `$TMPDIR`, falling back to `/tmp` (or `%TEMP%` on Windows)"; `improve-codebase-architecture/HTML-REPORT.md:3` — the same. `implement-spec/SKILL.md:25` — "in a directory outside the repo, accessible by all future subagents". `teach/SKILL.md:12` — "Treat the current directory as a teaching workspace. Workspace paths (`./lessons/` and the rest) resolve from the directory `/teach` was run in; only the `*-FORMAT.md` links resolve from this skill's folder." `to-questionnaire/SKILL.md:16` — "Write it to `to-questionnaire-<slug>.md` in the current directory (slug from the topic) and report the path." `triage/OUT-OF-SCOPE.md` — the `.out-of-scope/` knowledge base, read and written during triage.

### 6.3 Opening things for the user (row 37)

**DOCUMENTED.** `improve-codebase-architecture/SKILL.md:39` — "Open it for the user (`xdg-open <path>` on Linux, `open <path>` on macOS, `start <path>` on Windows) and tell them the absolute path." `teach/SKILL.md:55` — "If possible, open the lesson file for the user by running a CLI command." `prototype/LOGIC.md:54` — "Send them the file, or open it for them."; `:37` — "it opens by double-click and survives being emailed around". `wizard/SKILL.md:10` — "cross-platform URL opening (including WSL)".

### 6.4 External primary sources (row 38)

**DOCUMENTED (requirement) / UNKNOWN (mechanism).** `research/SKILL.md:10` — "Investigate the question against **primary sources** (official docs, source code, specs, first-party APIs), not a secondary write-up of them. Follow every claim back to the source that owns it." `wayfinder/SKILL.md:77` — "**Research** (AFK): Reading documentation, third-party APIs, or local resources like knowledge bases to surface a fact a decision waits on. … Use when knowledge outside the current working directory is required." `teach/SKILL.md:30` — "Before the `RESOURCES.md` is well-populated, your focus should be to find high-quality resources … Never trust your parametric knowledge."; `:95` — "Lessons should be littered with citations - links to external resources to back up any claim made."; `:120` — "You should attempt to find high-reputation communities the user can join." `wizard/SKILL.md:29` — "Where you don't actually know the current UI or the exact command, say so and ask the user or check the docs: never invent steps that may not exist." No skill names a search or fetch tool.

### 6.5 Artifacts, guardrails, MCP (rows 33, 39, 40)

**DOCUMENTED.** `pr/SKILL.md:21` — "- **Before:** <screenshot/output/failing test run>"; `:162` — "Screenshots are S-tier - when the environment is set up for it and the change is visual." `diagnosing-bugs/SKILL.md:55` — "(b) a redacted captured artifact (HAR file, log dump, core dump, screen recording with timestamps)". `retro/SKILL.md:18` — "A repo with no **guardrail** (no pre-commit hook and no CI job running its lint/typecheck/test command) is itself a finding"; `:19` — "a **mechanical** one … gets a deterministic check, full stop: a custom rule in the repo's own linter, a new pre-commit hook, or a new CI job". `retro/SKILL.md:21` — "Is there any custom tooling (CLI's, MCP's) that is particularly token-inefficient?" — the only mention of MCP in the set, and it is an audit category, not a requirement.

## 7. Boundary: which folders are in scope

**In scope (28 folders).** The 26 skills named by `ask-matt/SKILL.md`: `grill-with-docs`, `handoff`, `prototype`, `to-spec`, `to-tickets`, `implement`, `implement-spec`, `tdd`, `code-review`, `pr`, `retro`, `triage`, `diagnosing-bugs`, `wayfinder`, `improve-codebase-architecture`, `codebase-design`, `domain-modeling`, `grill-me`, `grilling`, `research`, `to-questionnaire`, `wizard`, `wait-what`, `teach`, `writing-for-agents`, `setup-matt-pocock-skills`; plus `ask-matt` itself (the router) and `auto-matt`.

**`auto-matt` is not named by `ask-matt`.** It is treated as in scope here because its whole body is about driving this flow (`auto-matt/SKILL.md:6` — "Read `../ask-matt/SKILL.md` to route the work, then drive the flow yourself"), and it adds requirements of its own (rows 7, 8, 26). It is also the only skill in the set that reaches a user-invoked skill, and it does so by reading the file rather than by calling the Skill tool.

**Corroboration for the boundary (DOCUMENTED).** The 28 in-scope folders are exactly the 28 that contain `agents/openai.yaml`; none of the 12 folders below has one. No in-scope file mentions any of the 12 names below.

**Out of scope (12 folders), with what they are** — from each `SKILL.md` frontmatter `description`:

| Folder | What it is |
| --- | --- |
| `create-agentsmd` | "Prompt for generating an AGENTS.md file for a repository" |
| `create-readme` | "Create a README.md file for the project" |
| `cua-driver` | Drive a native GUI app (macOS, Windows, Linux) via the cua-driver CLI or MCP server: accessibility snapshots, element tokens, menu paths, window geometry, pixel coordinates |
| `cua-sandboxes` | Create, use and clean up cua sandboxes (disposable Linux or macOS computers) with the `cua` CLI or SDK, and browse the web inside one |
| `cua-spaces` | Work inside cua Spaces through the cua MCP server: run commands, move files, show a desktop or window, start coding agents inside it |
| `cua-volume` | Cua Volume, the shared volume every Space and agent mounts; for anything that must outlive a Space |
| `documentation-writer` | "Diátaxis Documentation Expert" — technical writing guided by the Diátaxis framework |
| `gemini-frontend-design` | Design and build polished websites and web apps: layout, colour, typography, imagery, motion |
| `gui-automation` | Visual GUI interaction: test buttons, fill forms, verify layouts, fuzz web pages, automate flows, take screenshots, end-to-end QA; needs the `cua` CLI |
| `mcp-builder` | Guide for creating MCP servers in Python (FastMCP) or Node/TypeScript |
| `skill-creator` | Create, modify and improve skills; run evals and benchmarks; optimise a skill's description |
| `supercomputer` | Treat the user's computers as one supercomputer: run training, fine-tuning, evals and GPU work with `cua run` |

## 8. Unverified / not found

- **The mechanism for external sources is unnamed.** `research`, `wayfinder` and `teach` require reading official docs, source code, third-party APIs and communities; no skill names a web-search or web-fetch tool, and no skill says how a URL is fetched. Whether a harness must provide one, and which, is not stated in the skills.
- **"Session logs on this machine" (`retro/SKILL.md:13`) has no stated location or format.** No skill gives a path, a filename pattern or a schema.
- **Whether `agents/openai.yaml` must be read by anything.** It is present in all 28 in-scope folders and its `policy.allow_implicit_invocation` mirrors `disable-model-invocation` exactly, but no `SKILL.md` sentence refers to it.
- **Whether "the Skill tool" is a harness tool or a convention.** The skills name it as a tool with a skill-name argument; they never describe its result, its parameters beyond the name, or whether it blocks. The "twice" form (`grill-with-docs/SKILL.md:7`) implies two invocations in one step, but nothing says whether they run sequentially or together.
- **No skill states a concurrency limit.** `codebase-design/DESIGN-IT-TWICE.md:21` asks for "3+ sub-agents in parallel" and `implement-spec` asks for "maximum concurrency" across a task-graph frontier; no skill names a cap, a queue or a timeout.
- **No skill states how a subagent's permission or tool scope is set.** `code-review/SKILL.md:65` establishes that the subagent cannot see the parent's context; nothing says which tools a subagent has, or how it is restricted.
- **Foreground/background is unspecified for three dispatch sites.** `improve-codebase-architecture/SKILL.md:27`, `grilling/SKILL.md:28` and `codebase-design/DESIGN-IT-TWICE.md:21` say "spawn"/"dispatch"/"parallel" without saying whether the parent waits. (`grilling` previously said "Don't block on it: a running exploration is an unsettled prerequisite…"; that sentence is not in the 22:21 version.)
- **The tree is not stable.** 43 of the 80 in-scope files were rewritten at 2026-12-10 22:21, during this read, and `teach/GLOSSARY-FORMAT.md` was deleted (it was present minutes earlier and `teach/SKILL.md` no longer links it). Nothing has changed since 22:21:13, but every line number in this note is only valid for the manifest in §9.
- **Person names in the skill files appear as `{{PERSON_xxxxxxxx}}` tokens in this session's tool output** (an anonymisation layer between the files and this note; the token value differs between reads). The files themselves do not contain those tokens — a `grep` for `PERSON_` over the tree returns nothing — so quotes in this note that contain such a token are quoted as displayed, not as stored.
- **Not read:** the 12 out-of-scope folders beyond their `SKILL.md` frontmatter `description`; `skill-creator/agents/*.md`, `skill-creator/references/schemas.md`, `mcp-builder/reference/*`, `cua-driver/*` and `gui-automation/references/command-reference.md` were not opened.

## 9. Sources

All local, all read on 2026-12-10. Manifest: `path | mtime (local) | sha256[0:12]`.

<details>
<summary>80 files across 28 folders (50 Markdown, 2 shell scripts, 28 <code>agents/openai.yaml</code>)</summary>

```
ask-matt/PHASE-BOUNDARIES.md | 2026-12-10T22:21 | a8aa20158609
ask-matt/SKILL.md | 2026-12-10T22:21 | e2256c5fe1e7
ask-matt/agents/openai.yaml | 2026-12-10T22:21 | bdffbc5a0a99
auto-matt/SKILL.md | 2026-12-02T22:16 | 1f2838ecb0f1
auto-matt/agents/openai.yaml | 2026-12-02T22:16 | 900262ef88d3
code-review/SKILL.md | 2026-12-10T22:21 | 034f9ad06a22
code-review/agents/openai.yaml | 2026-12-10T22:21 | 8229ca854e11
codebase-design/DEEPENING.md | 2026-11-28T11:16 | f3dd099ce992
codebase-design/DESIGN-IT-TWICE.md | 2026-11-28T11:16 | c222ab5a82e0
codebase-design/SKILL.md | 2026-11-28T11:16 | 2c20617f87ec
codebase-design/agents/openai.yaml | 2026-11-28T11:16 | edebc9e4fcfe
diagnosing-bugs/SKILL.md | 2026-11-28T11:16 | 849198df88cd
diagnosing-bugs/agents/openai.yaml | 2026-11-28T11:16 | 3e430dbe4334
diagnosing-bugs/scripts/hitl-loop.template.sh | 2026-11-28T11:16 | 35103539fc36
domain-modeling/ADR-FORMAT.md | 2026-12-10T22:21 | 76f8be226ec3
domain-modeling/GLOSSARY-FORMAT.md | 2026-12-10T22:21 | 479bb4d9cae0
domain-modeling/SKILL.md | 2026-12-10T22:21 | d0ad21ef16c6
domain-modeling/agents/openai.yaml | 2026-12-10T22:21 | f6bf2aa996c6
grill-me/SKILL.md | 2026-11-28T11:16 | caaf8b8de168
grill-me/agents/openai.yaml | 2026-11-28T11:16 | c061e39c3e0f
grill-with-docs/SKILL.md | 2026-11-28T11:16 | 7de372c13488
grill-with-docs/agents/openai.yaml | 2026-11-28T11:16 | 94cd0ab161fb
grilling/SKILL.md | 2026-12-10T22:21 | f0596f6b01bf
grilling/agents/openai.yaml | 2026-12-10T22:21 | 1411d7df7d99
handoff/SKILL.md | 2026-12-10T22:21 | b6976f8159ee
handoff/agents/openai.yaml | 2026-12-10T22:21 | 5c479fd562c6
implement-spec/SKILL.md | 2026-12-10T22:21 | 345e208863ad
implement-spec/agents/openai.yaml | 2026-12-10T22:21 | fd41efb42c60
implement/SKILL.md | 2026-12-10T22:21 | 2012221c05ea
implement/agents/openai.yaml | 2026-12-10T22:21 | 8970a8596ade
improve-codebase-architecture/HTML-REPORT.md | 2026-12-10T22:21 | 581e8bb5a521
improve-codebase-architecture/SKILL.md | 2026-12-10T22:21 | 94c7082a62ba
improve-codebase-architecture/agents/openai.yaml | 2026-12-10T22:21 | c8cb20f68ebf
pr/CREDITS.md | 2026-11-28T11:16 | a7a087127665
pr/SKILL.md | 2026-11-28T11:16 | ab63f1cf7864
pr/agents/openai.yaml | 2026-11-28T11:16 | 2295b586624d
prototype/LOGIC.md | 2026-12-10T22:21 | f61c7d249e78
prototype/SKILL.md | 2026-12-10T22:21 | 04a5df3294f0
prototype/UI.md | 2026-12-10T22:21 | 723211e878ac
prototype/agents/openai.yaml | 2026-12-10T22:21 | 5af65e43ab41
research/SKILL.md | 2026-11-28T11:16 | 1f629e18ab89
research/agents/openai.yaml | 2026-11-28T11:16 | 9b4c470d6322
retro/SKILL.md | 2026-12-10T22:21 | 627dbb53d8d9
retro/agents/openai.yaml | 2026-12-10T22:21 | cb6fb9d7e6b4
setup-matt-pocock-skills/SKILL.md | 2026-12-10T22:21 | 14c6910d9475
setup-matt-pocock-skills/agents/openai.yaml | 2026-12-10T22:21 | 9527de011054
setup-matt-pocock-skills/domain.md | 2026-12-10T22:21 | 593a70422186
setup-matt-pocock-skills/issue-tracker-github.md | 2026-12-10T22:21 | e1e8bb49fbc9
setup-matt-pocock-skills/issue-tracker-gitlab.md | 2026-12-10T22:21 | 947602d33a80
setup-matt-pocock-skills/issue-tracker-local.md | 2026-12-10T22:21 | 7dcda20a2eb4
setup-matt-pocock-skills/triage-labels.md | 2026-12-10T22:21 | ae512af838c7
tdd/SKILL.md | 2026-11-28T11:16 | 5505d25bbaa8
tdd/agents/openai.yaml | 2026-11-28T11:16 | ea6f01cf1b8c
tdd/mocking.md | 2026-11-28T11:16 | 3ceb807fdf4a
tdd/tests.md | 2026-11-28T11:16 | 859f9e592c18
teach/LEARNING-RECORD-FORMAT.md | 2026-12-10T22:21 | 30873a44cb8c
teach/MISSION-FORMAT.md | 2026-12-10T22:21 | 8cacbb3c0644
teach/RESOURCES-FORMAT.md | 2026-12-10T22:21 | e9cacf34026e
teach/SKILL.md | 2026-12-10T22:21 | 550482c2d674
teach/agents/openai.yaml | 2026-12-10T22:21 | 5856f3ae8aec
to-questionnaire/SKILL.md | 2026-11-28T11:16 | b5eb929842ee
to-questionnaire/agents/openai.yaml | 2026-11-28T11:16 | 9e8a06c38c88
to-spec/SKILL.md | 2026-11-28T11:16 | 43ad9cf318e5
to-spec/agents/openai.yaml | 2026-11-28T11:16 | 1c5b4d1e3d8e
to-tickets/SKILL.md | 2026-12-01T01:09 | d952e2e773ac
to-tickets/agents/openai.yaml | 2026-12-01T01:09 | 21bc6215fffc
triage/AGENT-BRIEF.md | 2026-11-28T11:16 | 7f5f87fed303
triage/OUT-OF-SCOPE.md | 2026-11-28T11:16 | 1fbf9b432130
triage/SKILL.md | 2026-11-28T11:16 | 917b0baf74be
triage/agents/openai.yaml | 2026-11-28T11:16 | 2e683717720c
wait-what/SKILL.md | 2026-11-28T11:16 | d961bb37defd
wait-what/agents/openai.yaml | 2026-11-28T11:16 | b41faadf741d
wayfinder/SKILL.md | 2026-12-10T22:21 | 5faf3fc7b4be
wayfinder/agents/openai.yaml | 2026-12-10T22:21 | 88bc81a11a6d
wizard/SKILL.md | 2026-12-10T22:21 | bdf31d48211e
wizard/agents/openai.yaml | 2026-12-10T22:21 | 98f44d682d58
wizard/template.sh | 2026-12-10T22:21 | d7f7010abe1d
writing-for-agents/SKILL-MECHANICS.md | 2026-11-28T11:16 | c768e6307c7c
writing-for-agents/SKILL.md | 2026-11-28T11:16 | 551adca94222
writing-for-agents/agents/openai.yaml | 2026-11-28T11:16 | eacb24b2a618
```

</details>

Out-of-scope folders, read only for their frontmatter `description`: `create-agentsmd` (1 file), `create-readme` (1), `cua-driver` (11), `cua-sandboxes` (1), `cua-spaces` (1), `cua-volume` (1), `documentation-writer` (1), `gemini-frontend-design` (1), `gui-automation` (2), `mcp-builder` (11), `skill-creator` (18), `supercomputer` (2).

No web source was used.

## 10. How to verify

Every claim is a line in a local file, so re-deriving it is a grep. From `C:/Users/byte/.agents/skills`:

```bash
IN='ask-matt auto-matt code-review codebase-design diagnosing-bugs domain-modeling grill-me \
  grill-with-docs grilling handoff implement implement-spec improve-codebase-architecture pr prototype \
  research retro setup-matt-pocock-skills tdd teach to-questionnaire to-spec to-tickets triage \
  wait-what wayfinder wizard writing-for-agents'

# 0. Is the tree still the one this note describes?
find . -type f -newermt '2026-12-10 22:22:00' -printf '%TH:%TM  %p\n' | sort   # expect: no output
sha256sum ask-matt/SKILL.md implement-spec/SKILL.md code-review/SKILL.md          # expect the §9 prefixes

# 1. The only named tool, and every call site (expect 20 lines in 11 files)
grep -rn --include='*.md' 'Skill tool' $IN

# 2. No other tool name exists anywhere (expect only ordinary English: "Read", "Write", "Agent 1", "Task (HITL or AFK)")
grep -rnE '\b(Bash|Read|Write|Edit|Grep|Glob|Task|Agent|AskUserQuestion|WebSearch|WebFetch|TodoWrite|ExitPlanMode|SendMessage|Monitor|TaskStop|Skill)\b' \
  --include='*.md' $IN | grep -v 'Skill tool'

# 3. Subagents: fresh context, parallel, foreground, background, worktrees
grep -rniE 'sub-?agent|background agent|worktree|fresh context window' --include='*.md' $IN

# 4. Session model
grep -rnE '/clear|/compact|fresh session|session logs|smart zone|100K token' --include='*.md' $IN

# 5. Tracker and repo config
grep -rnE 'provided to you|CLAUDE\.md|AGENTS\.md|gh issue|glab issue|native blocking|add-assignee' --include='*.md' $IN

# 6. Frontmatter surface, and the second packaging surface
for d in $IN; do awk 'NR==1&&$0=="---"{fm=1;next} fm&&$0=="---"{exit} fm&&/^[a-z-]+:/{print}' $d/SKILL.md; done | sed 's/:.*//' | sort | uniq -c
for d in $IN; do grep -l 'disable-model-invocation: true' $d/SKILL.md | sed 's#/SKILL.md##'; done | sort > /tmp/a
for d in $IN; do grep -l 'allow_implicit_invocation: false' $d/agents/openai.yaml | sed 's#/agents/openai.yaml##'; done | sort > /tmp/b
diff /tmp/a /tmp/b        # expect: identical (16 folders)

# 7. The boundary
ls -d */agents/openai.yaml | sed 's#/agents/openai.yaml##' | sort   # expect: exactly the 28 in-scope folders
```
