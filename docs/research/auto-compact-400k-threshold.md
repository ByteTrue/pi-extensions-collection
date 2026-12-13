# Auto-compact at 400K on 1M-window models

- Status: research note (facts and trade-off analysis; no decision — see options in section 7)
- Date: 2026-12-13
- Scope: origin and empirical validity of the `400_000`-token rule in `auto-compact/auto-compact.ts`; 2025–2026 API pricing tiers and prompt-cache math on 1M-window models; long-context quality ("context rot") benchmarks; peer harness compaction defaults (Claude Code, OpenAI Codex CLI, OpenCode, Pi `1.10.0`); why local compactions spiked after commit `6d7cd59`; and decision options for `auto-compact`.
- Method: primary sources only.
  - **This repository**: `auto-compact/{auto-compact.ts,README.md,auto-compact.test.ts}`, `compacted-history/{compacted-history.ts,search.ts,README.md}`, `docs/adr/0004-compacted-history-search.md`, `GLOSSARY.md`, and git commits `e867c88`, `bb197cd`, `f29332d`, `93aaf6a`, `a45861e`, `2a6905b`, `6d7cd59`, `f92b3cc`.
  - **Pi host**: installed `@earendil-works/pi-coding-agent` **1.10.0** (`dist/core/{compaction/compaction.js,compaction/utils.js,settings-defaults.js,settings-manager.js,agent-session.js}`, `docs/{compaction,settings,models}.md`, `CHANGELOG.md` head `1.10.0`); workspace `node_modules/@earendil-works/pi-coding-agent` is `1.8.0`.
  - **Local telemetry**: read-only aggregate scan over all **603** session `.jsonl` files and **8** `.compacted-history.json` sidecars in `~/.pi/agent/sessions/`, plus `~/.pi/agent/{settings,models}.json` metadata. All session data is anonymized (`S1`–`S13`) with zero prompts, code snippets, file paths, project names, or gateway hostnames.
  - **First-party model docs (fetched 2026-12-13)**: Anthropic (`claude.com/pricing`, `claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything`, `anthropic.com/research/effective-context-engineering-for-ai-agents`, `anthropic.com/news/claude-opus-4-6`, `code.claude.com/docs/en/{model-config,prompt-caching,costs,env-vars}.md`); OpenAI (`developers.openai.com/api/docs/{pricing,guides/compaction,models/gpt-5.4,models/gpt-6.1-sol}.md`, `openai.com/index/introducing-gpt-5-4/`); Google (`aistudio.google.com/docs/pricing`); DeepSeek (`api-docs.deepseek.com/quick_start/pricing`); MiniMax (`platform.minimax.io/docs/pricing/overview.md`).
  - **Peer harness sources (fetched 2026-12-13)**: `anthropics/claude-code` `CHANGELOG.md` + npm registry metadata (`@anthropic-ai/claude-code`); `openai/codex` at tag `rust-v0.177.4`; `anomalyco/opencode` at tag `v2.5.1`.
  - **Benchmarks**: NVIDIA RULER (`NVIDIA/RULER`, `arXiv:2404.06654`), Adobe NoLiMa (`adobe-research/NoLiMa`, ICML 2025, `arXiv:2502.05167`), Chroma *Context Rot* (2025-07-14), OpenAI MRCR v2 / GraphWalks (`introducing-gpt-5-4`), Anthropic MRCR v2 (`claude-opus-4-6`).

Terms follow `GLOSSARY.md`: **Compacted History** is transcript content replaced by a compaction summary; a **History Hit** is a passage returned by `search_compacted_history`; a **Subagent Task** is an isolated child session and an **Async Run** is one execution of it. Claims are labelled **DOCUMENTED** (official docs or source code), **MEASURED** (direct counts/logs from local sessions or published benchmarks), **MODELLED** (worked arithmetic over verified per-token rates), **REPORTED** (commit/issue rationale), or **UNKNOWN**.

---

## 1. Answer in brief

1. **Where did "~400K" come from, and does it hold up?**
   - **DOCUMENTED / REPORTED**: In this repository, `COMPACT_AT_TOKENS = 400_000` originated on **2026-11-04** (`e867c88`, inside `pi-context-guard`), **27 days before** Claude Code `v2.1.334` shipped its own `auto` = `400K` (~`367K` trigger) default for native 1M Anthropic models on **2026-12-01** (`2a6905b` deleted `auto-compact` on 2026-11-20; `6d7cd59` restored it on 2026-12-09).
   - **MEASURED**: Neither Anthropic, OpenAI, Google, nor any primary long-context benchmark identifies `400K` as a physical accuracy knee. Degradation in benchmarks is smooth and task-dependent: NoLiMa drops most models below 50% of baseline by `32K`; Chroma *Context Rot* shows continuous decline from short lengths on semantic/distractor tasks; `GPT-5.4` on 8-needle MRCR v2 drops `97.3%` (`4K–8K`) -> `79.3%` (`128K–256K`) -> `57.5%` (`256K–512K`) -> `36.6%` (`512K–1M`), while `Claude Opus 4.6` scores `76%` at `1M` (vs `Sonnet 4.5` at `18.5%`). Anthropic's `400K` default in Claude Code is a **cost-and-latency heuristic paired with cache-safe summarization**, not a universal sweet spot.

2. **On 1M-context models, is compacting at 400K in Pi good or bad?**
   - **MODELLED / MEASURED**: Usually **net-negative on cost in Pi**, and **strictly suboptimal** on tiered models:
     - **Wrong threshold on >200K / >272K tiered models (`GPT-6.1/6.2 Sol`, `GPT-5.4`, `Gemini 3.1 Pro`)**: API calls above `272K` (OpenAI) or `200K` (Gemini 3.1 Pro) bill the **entire request** at **2x input / 2x cached input / 1.5x output**. Compacting at `400K` pays the 2x surcharge anyway on `272K–400K`; compacting pre-cliff at `250K` (`GPT-5.4` 80-step model: `$7.60` vs `$11.96` at `400K`) or `190K` (`Gemini 3.1 Pro`: `$6.35` vs `$11.70`) dominates `400K` by ~36–46%.
     - **Hostile to Pi's cache-busting summarizer on flat-tier 1M models (`Anthropic 1M GA`, `Gemini 4`, `DeepSeek V4.1-Flash`, `MiniMax-M4`)**: Pi's `completeSummarization` forces `cacheRetention: "none"` and serializes conversation into text (`compaction.js:483-487, 526-535`), yielding **0% cache hit** on the summary call (`S2#1`: `$1.627` summary; `S12#2`: `$0.602` summary + `$0.139` cold next turn). With 2026's **20x–50x** cache discounts, one Pi compaction costs **13.6–42.8 warm 400K turns** upfront (`20.7`–`48.9` turns to break even). On `DeepSeek V4.1-Flash` (50x discount), compacting at `400K` over an 80-step (`820K`) session costs **21.7% more** than not compacting (`$0.612` vs `$0.503`). On `Opus 5.5` (20x), Pi `@400K` saves only `3.2%` across 80 ideal steps and loses money if the session takes even `3` extra re-read steps per compaction (`$11.84` vs `$11.70`), whereas Claude Code's cache-safe fork saves `19.9%` (`$9.37`).

3. **Why has compaction fired much more frequently since Dec 9?**
   - **MEASURED**: Both policy and workload changed together. During the 19-day removal window (`428` sessions), **0 compactions** occurred (only `1` session exceeded `400K`, peaking at `709,134`). In the 3.7 days after `6d7cd59` (`117` sessions), **14 compactions** occurred across `10` sessions (`8.5%`), **13 of 14 triggered by `auto-compact`**. Simultaneously, session context grew sharply (`p50: 80,886 -> 126,110`; `p90: 152,864 -> 331,623`; `>400K: 0.2% -> 8.5%`) as `codemode` usage jumped from `59.6%` to `97.4%` (`384 KB` avg output/session) and thinking volume rose `3.6x` (`43 -> 153 KB/session`).
   - Three amplifiers made compactions waste work or repeat: **(a)** **46.2%** (`6/13`) of post-Dec-9 `auto-compact` events fired at the end of a run with **0 subsequent turns** (`agent_settled` dead-end waste); **(b)** Pi's preserve-first update prompt bloated summaries across repeated compactions (`S5`: `13.8k -> 20.0k -> 42.3k -> 59.2k` chars, pushing the post-compaction floor to `52.6K`); and **(c)** `agent_settled` did not stop a long `toolUse` loop from hitting `953,147` (`S12#1`). **`compacted-history` did not cause the spike** (`search_compacted_history` has `0` calls across all `603` sessions).

4. **Does `auto-compact` still justify its existence?**
   - **DOCUMENTED**: Not in its current form. Since Pi `0.86.0` (`2026-09-19`, `#8133`), Pi natively supports `compaction.modelOverrides["provider/modelId"].reserveTokens` in `settings.json` (`docs/compaction.md:439-463` even illustrates `reserveTokens: 400000` for a 1M model). A fixed `400_000` extension on `agent_settled` duplicates built-in per-model threshold configuration while adding dead-end triggers, missing `200K`/`272K` cliffs, and busting prompt caches.

| Dimension | `auto-compact` (this repo) | Claude Code (`2.1.334+`) | OpenAI Codex CLI (`rust-v0.177.4`) | OpenCode (`v2.5.1`) | Pi `1.10.0` native |
| :- | :- | :- | :- | :- | :- |
| **Default trigger on 1M model** | `> 400,000` (if `window > 400K`) | `~367,000` (`auto = 400K`) | `90%` (`450K` on `500K` Sol; `244.8K` on `272K` Astra; `784.8K` if `max 872K`) | `850,000` (`window - max(15%, 16K)`) | `983,616` (`window - 16,384`); configurable via `compaction.modelOverrides` |
| **When it checks / triggers** | `agent_settled` (after queues & settle hooks) | Pre/between-turn + `idleCompaction` (`200K`) | Pre-turn / mid-turn + async at `65%` | Between turns + background `precompute` at `ceiling - 60K` | `_prepareRun` (pre-prompt) & `_handlePostAgentRun` (`agent_end`) |
| **Summary call prompt caching** | **Uncached** (`cacheRetention: "none"`, text serialization) | **Cache-safe fork** (replays warm prefix + instruction) | Remote stateless `responses.compact` or local | **Cache-safe** (full prefix + `[prompt]`) | **Uncached** (`cacheRetention: "none"`, text serialization) |
| **Re-compaction bloat guard** | None (Pi `UPDATE_SUMMARIZATION_INSTRUCTIONS`) | Unknown | Unknown | Rewrites legacy checkpoints concisely (`#48058`) | None (`PRESERVE all existing information...`) |

---

## 2. Origin of the 400K threshold vs. 2025–2026 primary sources

### 2.1 Repository genealogy (`e867c88` -> `6d7cd59`)

- **DOCUMENTED / REPORTED**: `COMPACT_AT_TOKENS = 400_000` first entered this repository on **2026-11-04** in `e867c88` inside `pi-context-guard/pi-context-guard.ts` (split from `ByteTrue/pi-package-mono`). The file comment stated only: *"Compact once the context passes this many tokens — but only for models whose window is larger, so small-window models keep Pi's own compaction policy."* No benchmark or paper is cited there.
- **DOCUMENTED**: Commit `f29332d` (2026-11-09) imported Magic Context's pruning/nudge ratios (`60_000` floor, `25_000` reclaimable minimum, `{ gentle: 0.2, firm: 0.4, urgent: 0.6 }` bands), while explicitly noting *"The 400k compaction is unchanged."* Those nudge constants came from Magic Context; `400_000` did not.
- **DOCUMENTED**: Timeline relative to Pi and Claude Code:
  1. `2026-09-19`: Pi `0.86.0` shipped `compaction.modelOverrides` (`#8133`, `CHANGELOG.md:1202`).
  2. `2026-11-04`: `e867c88` introduced `COMPACT_AT_TOKENS = 400_000` in `pi-context-guard`.
  3. `2026-11-11`: `bb197cd` split `pi-auto-compact` out of `pi-context-guard`; `93aaf6a` renamed it `auto-compact/`.
  4. `2026-11-13`: `a45861e` deleted `context-prune` after 9 A/B runs on `deepseek-flash` (1M, 50x cache discount) showed pruning cut peak context 35% but raised total cost **47%** due to prefix cache rewrites (`f92b3cc:bywork/memory/context-prune-removal.md`, also citing 294 sessions with peak `p90 = 252k`, max `697k`, `8/294` compacted).
  5. `2026-11-20`: `2a6905b` deleted `auto-compact`.
  6. `2026-12-01`: Anthropic published `@anthropic-ai/claude-code@2.1.334` (`2026-12-01T18:55:49Z` on npm), changing `auto` on native 1M models to compact near **400K** (~`367K`) *"to lower the cost of long sessions"* (`CHANGELOG.md` `## 2.1.334`).
  7. `2026-12-09`: `6d7cd59` restored `auto-compact` verbatim (`COMPACT_AT_TOKENS = 400_000`).

Thus `auto-compact`'s initial `400_000` pre-dated Claude Code `2.1.334` by four weeks (plausibly matching the 400K window size of GPT-5-era models or a round heuristic), whereas its Dec 9 restoration coincided within a week of Claude Code publicizing `400K` as its `auto` default.

### 2.2 Long-context quality & "context rot" benchmarks

**MEASURED**: Across primary long-context evaluations published in 2024–2026, **no benchmark identifies ~400K tokens as a sweet spot or inflection point**. Instead, non-literal reasoning degrades far earlier (~2K–32K) while literal/multi-needle retrieval degrades roughly monotonically from 4K to 1M:

| Benchmark (Primary Source) | Models & Span Tested | Key Quantitative Findings | Supports a "400K sweet spot"? |
| :- | :- | :- | :- |
| **NVIDIA RULER** (`NVIDIA/RULER`, `arXiv:2404.06654`) | 17 open-source models + GPT-4 / Gemini 1.5 Pro, **4K–128K** | Roughly half of models claiming 32K+ dropped below effective threshold by **32K**; `Gemini-1.5-Pro` maintained `94.4%` at `128K` (`96.7%` at `4K`). | **No** — never tested >128K; collapse on weak models happens by 32K. |
| **Adobe NoLiMa** (`adobe-research/NoLiMa`, ICML 2025, `arXiv:2502.05167`) | 12 models incl. GPT-4.1 (1M claimed), GPT-4o, Claude 3.5 Sonnet, **1K–128K** | With literal lexical overlap removed, 10 of 12 models fell **below 50%** of short-context baseline by **32K**. Even `GPT-4.1` (1M claimed) had an effective length (85% threshold) of **16K** (`97.0%` base -> `84.9%` at `16K` -> `64.7%` at `128K`); `GPT-4o` was **8K**. | **No** — non-literal association degrades well before 64K–128K. |
| **Chroma *Context Rot*** (Hong, Troynikov, Huber; `trychroma.com/research/context-rot`, 2025-07-14) | 18 models incl. `GPT-4.1`, `Claude 4`, `Gemini 2.5`, `Qwen3` | Context reliability degrades **continuously as input length, semantic gap, distractor count, or haystack incoherence increases**; LongMemEval (focused ~300 tok vs full ~113K tok) shows sharp drops across all families. | **No** — argues against a fixed token threshold; rot depends on distractor density and task structure, starting far below 400K. |
| **Anthropic MRCR v2** (`anthropic.com/news/claude-opus-4-6`) | `Claude Opus 4.6`, `Sonnet 4.5` at **1M (8-needle)** | `Opus 4.6` scores **76%** on 8-needle 1M MRCR v2 vs `Sonnet 4.5` **18.5%**. | **No** — generational architecture jump (`18.5% -> 76%`), no 400K cliff reported. |
| **OpenAI MRCR v2 & GraphWalks** (`openai.com/index/introducing-gpt-5-4/`) | `GPT-5.4` across **4K–1M** | **8-needle MRCR v2**: `97.3%` (`4K–8K`), `91.4%` (`8K–16K`), `97.2%` (`16K–32K`), `90.5%` (`32K–64K`), `86.0%` (`64K–128K`), `79.3%` (`128K–256K`), **`57.5%` (`256K–512K`)**, **`36.6%` (`512K–1M`)**. **GraphWalks BFS**: `93.0%` (`0–128K`) -> `21.4%` (`256K–1M`); **parents**: `89.8%` -> `32.4%`. | **Partial/No** — shows steep decline already underway across `256K–512K` (`79.3% -> 57.5%`), *not* flat to 400K then broken after. |

Anthropic's *Effective Context Engineering for AI Agents* (`2025-09-29`, updated `2026-10-18`) likewise gives **zero numeric token threshold**; it frames compaction around minimizing distractor/stale-tool accumulation and preserving key architectural decisions ("smallest set of high-signal tokens").

---

## 3. API pricing tiers, prompt-cache math, and worked session cost models

### 3.1 First-party 2026 1M-model pricing landscape (per 1M tokens, USD, Standard tier)

**DOCUMENTED** across official pricing pages fetched `2026-12-13`:

| Provider / Model | Context Window | Tier Breakpoint | Uncached Input (`Short -> Long`) | Cache Write | Cache Read (`Short -> Long`) | Output (`Short -> Long`) | Cache Read Discount (vs Input) |
| :- | :-: | :- | :-: | :-: | :-: | :-: | :-: |
| **Anthropic `Claude Opus 5.5`** | 1M (native) | None (flat) | `$4.00` | `$5.00` (5m) / `$8.00` (1h) | `$0.20` | `$20.00` | **20x** (`0.05x`) |
| **Anthropic `Claude Sonnet 5.5`** | 1M (native) | None (flat) | `$2.00` | `$2.50` (5m) / `$4.00` (1h) | `$0.10` | `$10.00` | **20x** (`0.05x`) |
| **Anthropic `Claude Fable 5.2`** | 1M (native) | None (flat) | `$8.00` | `$10.00` (5m) / `$16.00` (1h) | `$0.20` | `$40.00` | **40x** (`0.025x`) |
| **Anthropic `Claude Opus 4.6–5`** | 1M (`4.6 [1m]`, `4.7+` native) | None (GA flat; `4.6` beta `$10` >200K removed) | `$5.00` | `$6.25` (5m) / `$10.00` (1h) | `$0.50` | `$25.00` | **10x** (`0.10x`) |
| **Anthropic `Claude Sonnet 4.6`** | 1M (`[1m]`) | None (flat) | `$3.00` | `$3.75` (5m) / `$6.00` (1h) | `$0.30` | `$15.00` | **10x** (`0.10x`) |
| **Anthropic `Claude Haiku 5.5`** | 1M (native) | **`>100K` (5x step!)** | `$0.10 -> $0.50` | `$0.125 -> $0.625` (5m) | `$0.01 -> $0.05` | `$0.50 -> $2.50` | **10x** (`0.10x`) |
| **OpenAI `GPT-6.1 / 6.2 Sol`** | 1.05M (`500K` Codex/ChatGPT) | **`>272K` (2x in / 1.5x out)** | `$2.00 -> $4.00` | `$2.50 -> $5.00` (30m) / `$5 -> $10` (12h) | `$0.10 -> $0.20` | `$10.00 -> $15.00` | **20x** (`0.05x`) |
| **OpenAI `GPT-6.3 Astra`** | 1.05M (`272K` Codex default) | **`>272K` (2x in / 1.5x out)** | `$8.00 -> $16.00` | `$10.00 -> $20.00` (30m) | `$0.40 -> $0.80` | `$40.00 -> $60.00` | **20x** (`0.05x`) |
| **OpenAI `GPT-5.4`** | 1.05M | **`>272K` (2x in / 1.5x out)** | `$2.50 -> $5.00` | `$0` (no explicit write fee listed) | `$0.25 -> $0.50` | `$15.00 -> $22.50` | **10x** (`0.10x`) |
| **Google `Gemini 4 Hydrogen`** | 1M | None (flat) | `$1.50` | `$0` today (`1.25x` eff. 2027-01-12) | `$0.075` | `$7.50` | **20x** (`0.05x`) |
| **Google `Gemini 4 Neon / Carbon`** | 1M | None (flat) | `$3.00` / `$4.00` | `$0` today (`1.25x` eff. 2027-01-12) | `$0.15` / `$0.20` | `$15.00` / `$20.00` | **20x** (`0.05x`) |
| **Google `Gemini 3.1 Pro Preview`** | 1M | **`>200K` (2x in / 1.5x out)** | `$2.00 -> $4.00` | `+ $4.50/M/hr` storage (explicit) | `$0.20 -> $0.40` | `$12.00 -> $18.00` | **10x** (`0.10x`) |
| **DeepSeek `V4.1-Flash` (Peak / Off-Peak)** | 1M | None (flat) | `$0.30` / `$0.15` | `$0` (implicit) | `$0.006` / `$0.003` | `$1.20` / `$0.60` | **50x** (`0.02x`) |
| **MiniMax `MiniMax-M4`** | 1M | None (flat; legacy M3 `>512K` removed) | `$0.80` | `$0` (implicit) | `$0.05` | `$3.10` | **16x** (`0.0625x`) |

Key pricing observations:
1. **Anthropic eliminated the beta `>200K` 2x surcharge across its current flagship 1M lineup** (`code.claude.com/docs/en/model-config.md:883`: *"the 1M context window uses standard model pricing with no premium for tokens beyond 200K, except on Haiku 5.5"*), while deepening cache read discounts from **10x** (4.6/5) to **20x** (`Opus 5.5`, `Sonnet 5.5`) and **40x** (`Fable 5.2`).
2. **OpenAI kept the `>272K` cliff on every 1.05M model** (`pricing.md:33-49`, `gpt-5.4.md:34`, `gpt-6.1-sol.md:46`): prompts `>272K` pay **2x** input/cache rates and **1.5x** output **for the entire request**, AND suffer rate-limit reductions (e.g., `gpt-5.4.md:115-133`: Launch RPM drops `10,000 -> 2,000` [5x], Build RPM drops `5,000 -> 500` [10x]). Local `~/.pi/agent/models.json` does **not** model `>272K` tier rates for `gpt-6.1-sol` (charging `$2/$10/$0.10/$2.50` flat locally), masking real API cost spikes above 272K.
3. **`400K` is mismatched to both worlds**: on flat-tier models (`Opus 5.5`, `Gemini 4`, `DeepSeek`, `MiniMax-M4`), `400K` abandons 60% of a flat-priced window while destroying a **99.5%–99.9%** warm cache; on tiered models (`OpenAI >272K`, `Gemini 3.1 Pro >200K`, `Haiku 5.5 >100K`), `400K` sits **far past the 2x pricing cliff**.

### 3.2 Prompt-cache invalidation mechanics: Pi vs. Claude Code / OpenCode

**DOCUMENTED**: In Pi `1.10.0`, `completeSummarization` (`dist/core/compaction/compaction.js:480-492`) and `generateSummaryWithUsage` (`:516-545`) serialize messages with `serializeConversation` into a `<conversation>` text block inside `buildSummarizationContext(promptText)` and set **`cacheRetention: "none"`**. Because both the prompt structure (a fresh system prompt + serialized text rather than the API message array) and `cacheRetention` differ from the live session request:
- **Pi compaction gets 0% cache hit on the summary request itself** (confirmed in telemetry: `cacheRead = 0` on every `compaction.usage` entry for `S1`, `S2`, `S4`, `S10`–`S13`, and `~300–488` residual tokens only on `S5`–`S9`).
- **The post-compaction turn also misses/rebuilds the conversation cache**, paying uncached input or `1.25x`–`2x` cache write on the new `~35K–124K` floor (retained `keepRecentTokens = 20,000` + summary + system/tools).
- By contrast, **Claude Code** (`prompt-caching.md:186`) and **OpenCode** (`compaction.ts:486-490`) send the **exact warm prefix** (system prompt + tools + conversation history + trailing summarization prompt) while the cache is live, reading the 400K history at **`0.05x`–`0.10x`** instead of **`1.0x`**.

### 3.3 Quantitative cost & break-even model (400K compaction vs. continuing warm)

**MODELLED** from verified Standard pricing (assumptions: `400K` context at compaction trigger; Pi uncached summary serializes `65%` of context = `260K` input [observed range in Pi: `44%` in `S12#2`, `51%` in `S13#1`, `83%` in `S2#1`] + `8K` output; Claude Code cache-safe fork reads `400K` cached + `2K` prompt + `8K` output; post-compaction floor = `50K`; each normal step adds `9.2K` new input + `0.8K` output = `10K` growth/request within cache TTL):

#### A. Upfront compaction penalty & break-even request count

| Model (Tier & Cache Discount) | Summary Call `$` | Next-Turn Rebuild `$` | Total Upfront Penalty `$` | Warm `400K` Read Cost / Req `$` | Penalty in Warm `400K` Req Equiv | Break-Even Subsequent Requests `N*` (to amortize vs. `+350K` prefix) |
| :- | :-: | :-: | :-: | :-: | :-: | :-: |
| **`Claude Opus 5.5` — Pi uncached (`5m`, 20x)** | `$1.200` | `$0.250` | **`$1.450`** | `$0.080` | **18.1 reqs** | **20.7 reqs** |
| **`Claude Opus 5.5` — Cache-safe fork (`5m`, 20x)** | `$0.248` | `$0.250` | **`$0.498`** | `$0.080` | **6.2 reqs** | **7.1 reqs** |
| **`Claude Sonnet 4.6` — Pi uncached (`5m`, 10x)** | `$0.900` | `$0.188` | **`$1.088`** | `$0.120` | **9.1 reqs** | **10.4 reqs** |
| **`Claude Sonnet 5.5` — Pi uncached (`5m`, 20x)** | `$0.600` | `$0.125` | **`$0.725`** | `$0.040` | **18.1 reqs** | **20.7 reqs** |
| **`Gemini 4 Hydrogen` — Pi uncached (20x, `$0` write today)** | `$0.450` | `$0.075` | **`$0.525`** | `$0.030` | **17.5 reqs** | **20.0 reqs** |
| **`MiniMax-M4` — Pi uncached (16x)** | `$0.233` | `$0.040` | **`$0.273`** | `$0.020` | **13.6 reqs** | **15.6 reqs** |
| **`DeepSeek V4.1-Flash` Peak — Pi uncached (50x)** | `$0.088` | `$0.015` | **`$0.103`** | `$0.0024` | **42.8 reqs** | **48.9 reqs** |
| **`GPT-6.1 Sol` — Pi uncached (`>272K` 2x tier, 20x)** | `$0.600` | `$0.125` | **`$0.725`** | `$0.080` | **9.1 reqs** | **10.4 reqs** (at `>272K` rate) |
| **`GPT-5.4` — Pi uncached (`>272K` 2x tier, 10x)** | `$0.770` | `$0.125` | **`$0.895`** | `$0.200` | **4.5 reqs** | **5.1 reqs** (at `>272K` rate) |

*(Formula: `N* = Total Upfront Penalty / ((ContextSaved = 350K) × CacheReadRate)`. On `Opus 5.5`, if the session has fewer than **~21 subsequent LLM requests** after compacting at `400K`, Pi's compaction is a pure net loss — and on `DeepSeek V4.1-Flash`, any session under **49 subsequent requests** loses money.)*

#### B. Full 80-request coding session (`20K -> 820K` cumulative growth, `10K` tokens/req)

| Model | No Compact (Warm to `820K`) | Pi `@400K` Uncached (`2` compactions) | Pi `@400K` + `3` Re-Read Reqs / Compact | Cache-Safe Fork `@400K` (`2` compactions) | Tiered Pre-Cliff (`@250K` / `@190K`) |
| :- | :-: | :-: | :-: | :-: | :-: |
| **`Claude Opus 5.5` (`5m`, flat 20x)** | `$11.696` | `$11.316` (-3.2%) | **`$11.838` (+1.2% loss)** | **`$9.368` (-19.9%)** | `$10.514` (`@250K`) |
| **`Claude Opus 5.5` (`1h` write `$8`, flat)** | `$13.964` | `$13.884` (-0.6%) | `> $14.3` (loss) | **`$11.948` (-14.4%)** | — |
| **`Claude Sonnet 4.6` (`5m`, flat 10x)** | `$13.749` | `$10.965` (-20.2%) | `$11.469` (-16.6%) | `$9.627` (-30.0%) | `$9.532` (`@250K`) |
| **`Gemini 4 Hydrogen` (flat 20x)** | `$4.102` | `$3.922` (-4.4%) | `$4.098` (break-even) | **`$3.190` (-22.2%)** | `$3.603` (`@250K`) |
| **`MiniMax-M4` (flat 16x)** | `$2.462` | `$2.185` (-11.3%) | `$2.282` (-7.3%) | `$1.803` (-26.8%) | `$1.952` (`@250K`) |
| **`DeepSeek V4.1-Flash` Peak (flat 50x)** | **`$0.503`** | **`$0.612` (+21.7% loss)** | **`$0.639` (+27.0% loss)** | `$0.458` (-8.9%) | `$0.595` (+18.3% loss) |
| **`GPT-6.1 Sol` (`>272K` 2x/1.5x)** | `$10.303` | `$7.352` | `$7.613` | `$6.550` | **`$5.257` (`@250K`, -49.0%)** |
| **`GPT-5.4` (`>272K` 2x/1.5x)** | `$20.165` | `$11.960` | `$12.357` | `$11.177` | **`$7.597` (`@250K`, -62.3%)** |
| **`Gemini 3.1 Pro` (`>200K` 2x/1.5x)** | `$16.616` | `$11.698` | `$12.016` | `$9.910` | **`$6.346` (`@190K`, -61.8%)** |

#### C. Latency impact

**DOCUMENTED / MEASURED**: When compaction triggers on Pi, the user waits for **(1)** an uncached `~140K–450K` prefill + `~3K–24K` output summarization pass (`S5` outputs up to `24,584` tokens; OpenCode comments `30–60 s`, `compaction.ts:159`), PLUS **(2)** an uncached cold prefill of the new `~40K–124K` checkpoint on the next turn (and in `auto-compact.ts:30-38`, `--print`/RPC blocks until `onComplete`). Meanwhile, staying warm at `400K–800K` reads from KV/prompt cache (TTFT scales with the small `~2K–10K` incremental suffix rather than full re-prefill, though attention/prefill of `>400K` warm tokens still adds modest server overhead and on OpenAI `>272K` drops RPM limits 5x–10x).

---

## 4. Peer harness defaults (primary source & official docs)

**DOCUMENTED**:

1. **Claude Code (`v2.1.334`–`v2.1.346`, `code.claude.com/docs/en/{model-config,prompt-caching,env-vars}.md`, `CHANGELOG.md`)**:
   - **Threshold**: Native 1M models (`Fable`, `Sonnet 5+`, `Haiku 5.5`, `Opus 4.7+`) default `auto` to `400K` (compacting at **`~367K`**, ~`33K` buffer; `model-config.md:973-993`). Opt-out via `/autocompact 1M` (`~967K`) or `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (`env-vars.md:222`). Subagents support per-agent `autoCompactWindow` (`>=100K`, `v2.1.296`).
   - **Critical guards Claude Code has that `auto-compact` lacks**:
     1. *Cache-safe prefix-forked summarization* (`prompt-caching.md:186`): summary call hits the warm cache instead of billing uncached input.
     2. *Loop-prevention lift* (`model-config.md:1027-1034`): raises threshold above 400K if system+tools+instructions exceed `~180K`, or on resuming a `>400K` session until compacted (`:1028`).
     3. *Idle compaction* (`prompt-caching.md:194`, `env-vars.md:347`): separates idle 1h-TTL expiry compaction (`default: 200,000`) from active-session compaction.

2. **OpenAI Codex CLI (`openai/codex` @ `rust-v0.177.4`, `2026-12-12`)**:
   - **Formula**: `ModelInfo::auto_compact_token_limit()` defaults to **`(resolved_context_window * 9) / 10` (90%)** (capped by `config.auto_compact_token_limit` if lower), with `effective_context_window_percent = 95` (`codex-rs/protocol/src/openai_models.rs:488, 575-598`).
   - **Per-model catalog (`codex-rs/models-manager/models.json`)**:
     - `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6-astra`, `gpt-5.6-sol/terra/luna`: `context_window = 272_000` -> `auto_compact = 244_800` (**deliberately below the `>272K` 2x API surcharge**), `max_context_window = 872_000`.
     - `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6.1-terra`: `context_window = 500_000` -> `auto_compact = 450_000` (`gpt-6.1-sol.md:50`: Codex/ChatGPT subscriptions carry no long-context surcharge).
   - **Execution**: Supports stateless `RemoteCompactionSupport` (`responses.compact`) and asynchronous background compaction starting at `65%` (`async_compaction.rs:73-81`).

3. **OpenCode (`anomalyco/opencode` @ `v2.5.1`, `2026-12-09`)**:
   - **Formula (`packages/core/src/session/compaction.ts:129-135, 1225-1233`)**: `RESERVE_SHARE = 0.15`, `RESERVE_MIN = 16_000`. `calculateCeiling` returns `window - max(floor(window * 0.15), 16_000)` -> **`850,000` tokens** on a 1M model (`170,000` on 200K).
   - **Cache & bloat engineering**: Background `precompute` starts at `ceiling - 60_000` (`PRECOMPUTE_LEAD`, `:163, 376`) ONLY while at least `30_000 ms` of the 5m cache TTL remains (`:165-167`). Summarization sends `[system][history][prompt]` keeping the prefix intact so the summary reuses prompt cache (`:486-490`). In Sep 2026 (`#48058`, `:236-247`), OpenCode explicitly removed its preserve-first update rule because *"The preserve-first update prompt would carry that detail forward indefinitely."*

4. **Pi `1.10.0` core (`dist/core/`)**:
   - **Formula**: `shouldCompact`: `contextTokens > contextWindow - settings.reserveTokens` (`compaction.js:173-177`). Defaults (`settings-defaults.js:8-12`): `reserveTokens: 16_384` -> **`983,616`** on 1M, `keepRecentTokens: 20_000`.
   - **Per-model overrides**: Added in Pi `0.86.0` (`#8133`, `settings-manager.js:675-705`): `compaction.modelOverrides["provider/modelId"]` resolves independently before global defaults. `docs/compaction.md:443-457` literally demonstrates `reserveTokens: 400000` (`600K` trigger on a 1M model).
   - **Trigger timing**: Runs `_checkCompaction` in `_prepareRun` (`agent-session.js:1592`, pre-prompt) and `_handlePostAgentRun` (`agent-session.js:1666`, post-agent-loop after `agent_end`, before `_runBeforeSettleBoundary`). Neither Pi's Case 3 threshold check nor `auto-compact`'s `agent_settled` handler fires inside a `toolUse` loop.
   - **Cache warming**: Pi `1.10.0` defaults `cacheWarming: "idle"` (`settings.md:24-26`, keeping prompt caches warm for up to 30m between runs) — a design that favors **preserving** warm caches rather than tearing them down at `400K`.

---

## 5. Why compaction fired more frequently in practice (telemetry & code mechanics)

### 5.1 Epoch comparison over 603 local sessions (`~/.pi/agent/sessions/**/*.jsonl`)

**MEASURED** (classified by each session's final timestamp relative to `2a6905b` removal at `2026-11-20T03:47:14Z` and `6d7cd59` restore at `2026-12-09T10:19:02Z`):

| Metric | `preRemove` (<= Nov 20) | `removed` (Nov 20 – Dec 9) | `restored` (Dec 9 – Dec 13) | Change (`removed -> restored`) |
| :- | :-: | :-: | :-: | :-: |
| Session files (with usage) | 58 (55) | 428 (266) | **117 (116)** | — |
| Peak tokens `p50` (all / non-zero) | 65,708 / 66,627 | 32,379 / 80,886 | **126,110 / 126,110** | **+55.9%** (non-zero) |
| Peak tokens `p90` / `p95` (non-zero) | 131,626 / 174,836 | 152,864 / 184,835 | **331,623 / 425,551** | **+117% / +130%** |
| Max peak tokens | 750,176 | 709,134 | **953,147** | +34.4% |
| Sessions `> 200K` / `> 300K` | 2 (3.4%) / 2 (3.4%) | 13 (3.0%) / 1 (0.2%) | **37 (31.6%) / 23 (19.7%)** | **10x / 84x** share |
| Sessions `> 400K` | 2 (3.4%) | 1 (0.2%) | **10 (8.5%)** | **37x** share |
| **Compacted sessions / events** | 3 / 5 (4 `auto-compact`, 1 `length`) | **0 / 0** | **10 (8.5%) / 14** (`13` `auto-compact`, `1` overflow) | **`0 -> 14`** in 3.7 days |
| Sessions using `codemode` | 60.3% (`35/58`) | 59.6% (`255/428`) | **97.4% (`114/117`)** | **+37.8 pp** |
| Avg tool / `codemode` chars (`KB`/sess) | 291 / 96 KB | 236 / 236 KB | **410 / 384 KB** | **+74% / +63%** |
| Avg thinking chars / assistant msgs | 87 KB / 95 | 43 KB / 43 | **153 KB / 74** | **3.6x** thinking |
| Dominant models | `deepseek-flash` (13), `gpt-6.2-sol` (12) | `deepseek-flash` (175), `kimi-k3.1-pro` (45) | `minimax-m4` (44), `gpt-6.1-sol` (39), `grok-4.7` (13) | Shift to `minimax-m4` + `gpt-6.1-sol` (70.9%) |

**Two forces combined on Dec 9**:
1. **Policy reactivation (`6d7cd59`)**: Without `auto-compact` (`428` sessions), **0 compactions** ran — the lone session past `400K` (`709,134`) completed cleanly without overflowing Pi's `983,616` default. Immediately after `6d7cd59`, **13 of 14 compactions** were triggered by `auto-compact`'s `400_000` ceiling.
2. **Structural workload growth**: Between `removed` and `restored`, `codemode` adoption jumped from `59.6%` to `97.4%` (`384 KB`/session, frequently returning ~`41–43 KB` batches and single payloads up to `474,787` and `614,101` chars), and thinking text more than tripled (`43 -> 153 KB`), driving `p90` context from `153K` to `332K` (`>400K` from `0.2%` to `8.5%`).

### 5.2 Anonymized ledger of all 19 compaction events (`S1`–`S13`)

**MEASURED**: Across all `603` sessions, only `13` sessions (`19` compactions total) ever compacted:

| Session#Comp (Period) | Model | Trigger Kind | `tokensBefore` | Summary Input / Output / CacheRead (`$`) | Summary Chars (`readFiles` / `modFiles`) | Next Turn Tokens (`CacheHit%` = `cr/(in+cr)`) | Subsequent Turns (Asst / User) |
| :- | :- | :- | :-: | :-: | :-: | :-: | :-: |
| `S1#1` (`preRemove`) | `deepseek-flash` | `auto-compact` | `567,377` | `449,699` / `11,053` / `0` (`$0.148`) | `16,018` (`4` / `32`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S2#1` (`preRemove`) | `claude-opus-5-5` | `auto-compact` | `446,885` | `371,908` / `6,976` / `0` (`$1.627`) | `15,448` (`18` / `21`) | `70,139` (`cw: 50,624`, `cr: 19,211`, `cw+miss`) | `983` / `14` |
| `S2#2` (`preRemove`) | `qwen3.8-max` | `auto-compact` | `403,302` | `439,954` / `6,415` / `0` (`$0.000`) | `18,974` (`20` / `73`) | `40,646` (`32.5%`) | `719` / `5` |
| `S2#3` (`preRemove`) | `deepseek-flash` | `auto-compact` | `403,373` | `300,775` / `11,482` / `0` (`$0.104`) | `23,376` (`22` / `88`) | `48,797` (`25.8%`) | `289` / `1` |
| `S3#1` (`preRemove`) | `qwen3.8-max` | `pi_recovery(length)` | `151,035` | `48,443` / `7,057` / `0` (`$0.000`) | `13,780` (`16` / `0`) | `17,613` (`48.3%`) | `4` / `0` |
| `S4#1` (`restored`) | `deepseek-flash` | `pi_recovery(400)` | `876,997` | `417,020` / `11,983` / `0` (`$0.000`) | `25,546` (`60` / `100`) | `24,148` (`1.1%`) | `14` / `1` |
| `S5#1` (`restored`) | `minimax-m4` | `auto-compact` | `419,332` | `141,645` / `12,235` / `400` (`$0.000`) | `13,826` (`17` / `47`) | `42,684` (`17.2%`) | `173` / `3` |
| `S5#2` (`restored`) | `minimax-m4` | `auto-compact` | `401,688` | `144,757` / `12,652` / `368` (`$0.000`) | `19,994` (`24` / `90`) | `40,436` (`26.6%`) | `173` / `17` |
| `S5#3` (`restored`) | `minimax-m4` | `auto-compact` | `402,033` | `146,464` / `22,854` / `488` (`$0.000`) | `42,319` (`37` / `113`) | `48,019` (`14.4%`) | `197` / `0` |
| `S5#4` (`restored`) | `minimax-m4` | `auto-compact` | `400,593` | `168,801` / `24,584` / `368` (`$0.000`) | **`59,181`** (`35` / `173`) | **`52,622`** (`15.0%`) | `327` / `9` |
| `S6#1` (`restored`) | `minimax-m4` | `auto-compact` | `482,488` | `234,199` / `17,914` / `312` (`$0.000`) | `20,653` (`28` / `40`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S7#1` (`restored`) | `minimax-m4` | `auto-compact` | `511,078` | `71,761` / `2,218` / `292` (`$0.000`) | `11,183` (`60` / `0`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S8#1` (`restored`) | `minimax-m4` | `auto-compact` | `408,294` | `102,868` / `10,600` / `312` (`$0.000`) | `15,696` (`22` / `26`) | `35,436` (`10.6%`) | `123` / `6` |
| `S9#1` (`restored`) | `minimax-m4` | `auto-compact` | `425,551` | `145,803` / `8,118` / `184` (`$0.000`) | `9,516` (`2` / `28`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S10#1` (`restored`) | `gpt-6.1-sol` | `auto-compact` | `443,866` | `32,650` / `1,901` / `0` (`$0.084*`) | `10,452` (`39` / `0`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S11#1` (`restored`) | `gpt-6.1-sol` | `auto-compact` | `554,480` | `37,272` / `2,088` / `0` (`$0.095*`) | `11,881` (`64` / `0`) | *(session ended)* | **0 / 0 (Dead-end)** |
| `S12#1` (`restored`) | `gpt-6.1-sol` | `auto-compact` | **`953,147`** | `cw: 70,635` / `3,438` / `0` (`$0.211*`) | `16,925` (`64` / `30`) | `124,209` (`24.8%`) | `427` / `3` |
| `S12#2` (`restored`) | `gpt-6.1-sol` | `auto-compact` | `584,214` | `259,175` / `8,353` / `0` (`$0.602*`) | `38,067` (`118` / `66`) | `68,489` (**`0.0%`**) | `157` / `6` |
| `S13#1` (`restored`) | `gpt-6.1-sol` | `auto-compact` | `415,002` | `210,651` / `5,189` / `0` (`$0.473*`) | `11,044` (`28` / `4`) | *(session ended)* | **0 / 0 (Dead-end)** |

*\*Note: `S10`–`S13` logged `$` comes from local `~/.pi/agent/models.json` flat `$2/$10/$0.10/$2.50`; `minimax-m4` logged `$0` locally during these runs.*

### 5.3 Concrete inefficiency & feedback loops observed

1. **46.2% dead-end waste with zero cache justification**: `6 of 13` post-Dec-9 `auto-compact` runs (`S6`, `S7`, `S9`, `S10`, `S11`, `S13`) and `7 of 17` overall fired at the end of a settled session with **zero subsequent turns** (`asstsAfter = 0`). Look at `S10`/`S11`: 2-user-turn tasks (`13.3` and `14.4` min) that ended right after answering, yet `agent_settled` immediately burned an extra summarization call (`$0.473` in `S13`). Worse, because Pi sets `cacheRetention: "none"` (`compaction.js:485`), running compaction eagerly at `agent_settled` does **not** even save summary tokens vs. deferring until the next `before_agent_start`.
2. **Cache-bust shock**: Pre-compaction cache hit rate was `99.8%` in `S2#1` (`$0.132`/turn at `447K`), `99.76%–99.99%` across `S5#1–#4`, and `99.56%` in `S12#2` (`$0.067`/turn at `584K`). Compaction dropped cache hit on the next turn to **`0%`–`26.6%`**, while `S12#2`'s uncached summary + cold next turn (`$0.602 + $0.139 = $0.741`) cost **11.1x** the `584K` warm turn (`$0.067`), and `S2#1`'s summary + cold next turn (`$1.627 + $0.263 = $1.890`) cost **14.3x** the `447K` warm turn (`$0.132`).
3. **Preserve-first summary bloat shrinks headroom (`S5`)**: Pi's `UPDATE_SUMMARIZATION_INSTRUCTIONS` (`compaction.js:414-450`) demands `"PRESERVE all existing information"` and `extractFileOperations` (`compaction.js:16-39`) cumulatively unions `readFiles`/`modifiedFiles`. In `S5`, across 4 compactions (`2.6h`, `16.5h`, `17.8h`, `6.7h`), summary length quadrupled (`13,826 -> 19,994 -> 42,319 -> 59,181` chars, ~`15K+` tokens), `modifiedFiles` climbed `47 -> 90 -> 113 -> 173`, and the post-compaction floor rose `40,436 -> 52,622`, shrinking available headroom before `400K`.
4. **Mid-loop overshoot (`S12#1`) and external limit mismatch (`S4`)**: Because `agent_settled` does not inspect mid-loop `toolUse` turns, `S12#1` climbed past `400K` all the way to **`953,147`** before settling. (`S12` also showed transient proxy usage-reporting spikes such as `203,476 -> 575,368 -> 213,849` inside one run.) Conversely, `S4` (`deepseek-flash`) failed with upstream `HTTP 400 (400003 context_length_exceeded)` when local count was `876,997` (including one `474,787`-char `codemode` output), triggering Pi's native overflow recovery.
5. **`compacted-history` is not the culprit**: `search_compacted_history` was invoked **0 times** across all 603 sessions. `compacted-history.ts:23, 214-222` injects only a single-sentence `REMINDER_SECTION` on the first post-compaction turn and deletes it the next turn; all 8 `.compacted-history.json` sidecars (`3.0 KB`–`110.3 KB`, `1`–`158` branch entries) have `0` semantic `chunks`.

---

## 6. Does `auto-compact` still justify its existence?

**DOCUMENTED**: No, not in its current shape:

1. **Redundant mechanism**: Pi `0.86.0`+ already provides per-model `compaction.modelOverrides["provider/modelId"].reserveTokens` (`settings-manager.js:675-705`), checked natively in `_prepareRun` and `_handlePostAgentRun` without duplicating policy in an extension.
2. **Wrong constant for mixed-tier fleets**: Hard-coding `400_000` whenever `contextWindow > 400_000` fires **too late** on `>272K` OpenAI / `>200K` Gemini 3.1 Pro 2x-tier models, fires **too early** on flat-tier 20x–50x-cached models (`Opus/Sonnet 5.5`, `Gemini 4`, `DeepSeek V4.1-Flash`, `MiniMax-M4`), and fails to trigger on `Haiku 5.5` (`100K` cliff) or during long `toolUse` loops (`S12#1` hitting `953K`).
3. **Wrong lifecycle hook (`agent_settled`)**: Firing synchronously on `agent_settled` after the final `stop` turn converts ~`46%` of compactions into wasted dead-end summaries while providing zero cache-warming advantage under Pi's `cacheRetention: "none"` summarizer.

What *is* still missing in Pi core — and would justify an extension if desired — is **not** a static `400_000` threshold, but **(a)** lazy pre-prompt compaction gating (avoiding dead-end compactions at session end), **(b)** cache-safe prefix-forked summarization via `session_before_compact` so compaction stops paying `1.0x` input rates, and **(c)** non-bloating re-compaction summaries (`OpenCode #48058` style).

---

## 7. Decision options

No decision is made here (that belongs to a maintainer review / `/grill-with-docs` session and ADR). Concrete options:

1. **Option 1 — Remove `auto-compact` and use Pi's native `compaction.modelOverrides` selectively.**
   - *Mechanics*: Drop `auto-compact` from the repo/packages. Leave flat-tier 1M models (`Anthropic 1M GA`, `Gemini 4`, `DeepSeek V4.1-Flash`, `MiniMax-M4`) at Pi's default `reserveTokens: 16384` (or `~150_000` for an OpenCode-like `850K` ceiling), and configure `reserveTokens` explicitly in `~/.pi/agent/settings.json` only for models with real price cliffs (e.g. `contextWindow - 250_000` for OpenAI `>272K` API models).
   - *Trade-off*: Eliminates `95%`+ of unnecessary compactions, removes all `46%` dead-end compaction costs on `DeepSeek`/`MiniMax-M4`, and lets `cacheWarming` work uninterrupted; gives up capping long flat-tier runs at `400K` if latency/context-rot past `600K–850K` becomes objectionable.

2. **Option 2 — Keep an extension, but switch to lazy `before_agent_start` timing + pricing-tier-aware thresholds.**
   - *Mechanics*: Compact only when a user sends a follow-on prompt (`before_agent_start` / `_prepareRun` path) rather than on `agent_settled`, eliminating **all** dead-end compactions (`6/13` in recent telemetry) with **zero** cache penalty because Pi already summarizes uncached. Set per-tier targets (e.g. `~250K` for `>272K`-tiered models, disabled or `~750K–850K` for flat-tier models with `>16x` cache discounts).
   - *Trade-off*: Prevents end-of-session waste and aligns with real API pricing cliffs; adds a pause right before the user's follow-on prompt is processed instead of after the previous answer settles.

3. **Option 3 — Fix Pi's compaction cost and bloat mechanics first (`session_before_compact` / upstream PR).**
   - *Mechanics*: Implement cache-safe prefix-forked summarization (sending the live conversation prefix + summarization instruction with caching enabled, as Claude Code and OpenCode do) and replace `UPDATE_SUMMARIZATION_INSTRUCTIONS`'s preserve-first rule with concise reconciliation (`OpenCode #48058`).
   - *Trade-off*: Cuts summary call cost ~3x on 20x-discounted 1M models (`$1.45 -> $0.50` upfront in the `Opus 5.5` model) and stops `S5`-style summary bloat, making earlier compaction economically viable (`7`-turn break-even instead of `21`). Requires careful provider compatibility work across Anthropic/OpenAI/OpenRouter/gateway backends.

4. **Option 4 — Retain `auto-compact` at `400_000` as-is.**
   - *Mechanics*: No change (`agent_settled`, `COMPACT_AT_TOKENS = 400_000`).
   - *Trade-off*: Preserves parity with Claude Code's `400K` mental ceiling and avoids late-session latency above `~400K`, while knowingly paying `46%` dead-end compaction overhead, missing `200K/272K` pricing cliffs, and increasing net cost on high-discount flat-tier providers (`DeepSeek` +21.7% modelled).

---

## 8. Unverified / not found

- **`cortexkit/magic-context` upstream source**: Repository tree query returned HTTP `403` and guessed raw paths returned `404`; attribution of only the pruning/nudge ratios (not `400_000`) to Magic Context relies on commit `f29332d` and `pi-context-guard.ts` comments in this repo.
- **Exact billing of local gateway vs. vendor list prices**: Local `minimax-m4` and `qwen3.8-max` entries recorded `$0.0000` cost in session JSONL, and `~/.pi/agent/models.json` lacked `>272K` tier scaling for `gpt-6.1-sol`. Section 3 uses published first-party list pricing rather than unlogged local gateway invoices.
- **`S12` transient usage spikes**: Entries `[216]` (`661K`) and `[220]` (`575K`) jumped ~3x above `[213]` (`197K`) / `[218]` (`203K`) with matching char growth only of `+360K` chars (`[216]`) -> flat (`[218]`..`[226]`), indicating upstream proxy/gateway usage reporting variance rather than monotonically held context until `[256]–[275]`; root cause inside the upstream proxy was not inspected.
- **Gemini 2.5 Pro**: `aistudio.google.com/docs/pricing` now marks `gemini-2.5-pro` deprecated/auto-routed to `gemini-3.8-flash` (only `gemini-2.5-pro-preview-tts` remains on that page), so current `Gemini 3.1 Pro Preview` and `Gemini 4` tables are reported instead.
- **Pi `generateSummary` git rationale before `0.86.0`**: Upstream `earendil-works/pi` source commits for why Pi uses `cacheRetention: "none"` (beyond the comment in `compaction.js:481-482`: *"Avoid cache writes for one-off summaries"*) were not traced further back.

---

## 9. Primary sources

All web and repository sources accessed `2026-12-13`.

- **This repository** (`ByteTrue/pi-extensions-collection`): `auto-compact/auto-compact.ts` (`L12-40`), `auto-compact/README.md`, `auto-compact/auto-compact.test.ts`, `compacted-history/compacted-history.ts` (`L19-69, 172-222`), `compacted-history/search.ts`, `docs/adr/0004-compacted-history-search.md`, `GLOSSARY.md`, commits `e867c88` (2026-11-04), `bb197cd` (2026-11-11), `f29332d` (2026-11-09), `93aaf6a` (2026-11-11), `a45861e` (2026-11-13), `2a6905b` (2026-11-20), `6d7cd59` (2026-12-09), `f92b3cc:bywork/memory/context-prune-removal.md`.
- **Pi `1.10.0`** (`~/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/`): `dist/core/compaction/compaction.js` (`L16-39, 65-67, 173-177, 414-452, 480-492, 516-545, 612-645`), `dist/core/settings-defaults.js` (`L8-12`), `dist/core/settings-manager.js` (`L675-705`), `dist/core/agent-session.js` (`L755-779, 1525-1695, 2386-2675, 2992-3003, 3656-3690`), `docs/compaction.md` (`L417-463`), `docs/settings.md` (`L20-27, 72-86`), `CHANGELOG.md` (`## [0.86.0] - 2026-09-19`, `#8133`, `#9668`).
- **Anthropic**: `https://claude.com/pricing`, `https://code.claude.com/docs/en/model-config.md` (`L869-1055`), `https://code.claude.com/docs/en/prompt-caching.md` (`L179-358`), `https://code.claude.com/docs/en/costs.md`, `https://code.claude.com/docs/en/env-vars.md` (`L202-482`), `https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything`, `https://www.anthropic.com/research/effective-context-engineering-for-ai-agents` (`2025-09-29`, updated `2026-10-18`), `https://www.anthropic.com/news/claude-opus-4-6`, `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md` (`2.1.75`, `2.1.296`, `2.1.334`, `2.1.335`), npm `@anthropic-ai/claude-code` publish timestamps (`2.1.334` = `2026-12-01T18:55:49.579Z`).
- **OpenAI / Codex CLI**: `https://developers.openai.com/api/docs/pricing.md` (`L31-207`), `https://developers.openai.com/api/docs/guides/compaction.md`, `https://developers.openai.com/api/docs/models/gpt-5.4.md` (`L17-133`), `https://developers.openai.com/api/docs/models/gpt-6.1-sol.md` (`L25-126`), `https://openai.com/index/introducing-gpt-5-4/`, `https://github.com/openai/codex` @ `rust-v0.177.4` (`codex-rs/protocol/src/openai_models.rs:487-598`, `codex-rs/models-manager/models.json`, `codex-rs/core/src/session/{context_window,async_compaction}.rs`).
- **Google / DeepSeek / MiniMax**: `https://aistudio.google.com/docs/pricing`, `https://api-docs.deepseek.com/quick_start/pricing`, `https://platform.minimax.io/docs/pricing/overview.md` (`L75-99`).
- **OpenCode**: `https://github.com/anomalyco/opencode` @ `v2.5.1` (`packages/core/src/session/compaction.ts:129-177, 234-250, 353-376, 482-501, 1220-1240`).
- **Benchmarks**: `https://github.com/NVIDIA/RULER` (`arXiv:2404.06654`), `https://github.com/adobe-research/NoLiMa` (`arXiv:2502.05167`, ICML 2025), `https://trychroma.com/research/context-rot` (`2025-07-14`).
