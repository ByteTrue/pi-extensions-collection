# ADR 0006: Drop the compacted-history extension for a session-history reference skill

- Status: Accepted
- Date: 2026-12-14

## Context

In practice, `search_compacted_history` had zero invocations across 603 sessions (`docs/research/auto-compact-400k-threshold.md`) and failed real multi-word, context-window, and `toolResult` queries unless a local embedding model was downloaded. Meanwhile, Pi natively exposes `$PI_SESSION_FILE` to `bash` and persists entries synchronously, so a model that knows the JSONL v3 format can query the session transcript directly without an extension or native runtime dependency.

## Decision

Drop the `compacted-history` extension from `pi-extensions-collection` and replace it with a pure reference skill (`session-history`, maintained in `ByteTrue/skills` under `skills/in-progress/session-history/`) documenting Pi's `$PI_SESSION_FILE` JSONL v3 tree format so the agent composes targeted queries directly via shell commands.

## Considered Options

- **In-process search tool with local quantized `multilingual-e5-small` embeddings and sidecar index (former ADR 0004):** We built and dropped it. Telemetry across 603 sessions showed 0 tool calls and 0 embedded chunks; it was the repository's only native dependency (`@huggingface/transformers` / `onnxruntime-node`, requiring a root `allowScripts` override), and keyword-only mode suffered from contiguous literal matching, 40-char truncation, silent hit capping, excluded `toolResult`, and `sessionId`-keyed storage that did not track `/tree` branches.
- **Upgrading the extension's keyword search or bundling a fixed CLI script:** Dropped because a fixed query interface always misses ad-hoc inspection shapes, whereas Pi already exposes `$PI_SESSION_FILE` with synchronous persistence and a concise format reference lets the agent query active branches, compaction cutoffs, user turn indices, or `toolResult`s directly with zero dependencies.

## Consequences

There is no 1-turn post-compaction system reminder, no local semantic embedding index, and no transcript lookup in `--no-session` or `bash`-less runs. Accepted because Pi's compaction summary already signals compaction, scanning active-branch user messages handles paraphrased recall cleanly, and `pi-extensions-collection` drops `@huggingface/transformers` and `onnxruntime-node` (leaving only the reviewed denial for `protobufjs`, reached through the `@earendil-works/pi-coding-agent` peer dependency, in `allowScripts`).
