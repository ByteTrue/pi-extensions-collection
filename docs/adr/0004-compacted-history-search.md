# ADR 0004: Search Compacted History instead of keeping a memory

A long session loses one-off facts because compaction replaces them with a summary, and the summary may drop a sentence as no longer relevant. The model then acts as if it was never said. We keep the session's own transcript as the authority and give the model a tool that searches **Compacted History**, rather than extracting a separate memory.

## Decision

1. **No extracted memory.** The tool returns passages of the original transcript. Nothing is rewritten into notes, so there is nothing to correct and no foreign context to import.
2. **One query, two result groups.** The model submits what it is looking for and does not choose a method. The tool always returns a keyword group and a semantic group, each labeled. A keyword hit can be the wrong sense of a word; the semantic group is still there beside it.
3. **The semantic index is built when compaction succeeds**, over the user and assistant text that compaction just covered. Tool output and thinking blocks are not indexed. Messages still inside the live context are not searchable.
4. **Every generation stays.** A later compaction appends the text it covers. Earlier **Compacted History** is never dropped, because a fact missing from the previous summary would otherwise be gone for good.
5. **Search only the current branch.** Text on another branch is not this branch's history.
6. **The embedding model is quantized `multilingual-e5-small`**, loaded in-process with Transformers.js at the quantized dtype. Its files are not committed; the first time a semantic index is needed they download to the local cache. Until that download finishes, compaction still completes and the semantic group comes back empty. The keyword group does not need the model.
7. **Oversized messages are embedded in overlapping chunks.** A hit points at a chunk, not the whole message. Keyword matching is a case-insensitive substring, with no Chinese tokenizer.
8. **Each group returns a few short hits and always keeps its earliest and latest** when more matches exist than the cap, so a later reversal is not cut off. The turn after a compaction tells the model the earlier text is still available through the tool.

## Considered Options

- **A memory layer that writes its own notes** (the shape of Magic Context and similar tools): it recorded the wrong thing, kept hallucinating, and pulled in other roles. Dropped because the transcript is already the record.
- **Keyword search only:** fails when the model knows what it needs but not the words the transcript used.
- **Semantic search only:** turns an exact phrase into a similarity guess and can surface a nearby but different passage.
- **Run semantic search only when the keyword group is empty:** a word that matches many unrelated passages never reaches the semantic group.
- **Keep only the newest generation of covered text:** the earlier original is then represented solely by a summary that is allowed to omit it.
- **A larger multilingual embedding model:** the ones with stronger Chinese retrieval are several times the size once quantized. `bge-small-zh` is small but its card says Chinese, not Chinese and English.

## Consequences

Compaction now pays for embedding the user and assistant text it covers, and the index grows for the life of the branch. A query can still miss a fact that was said only inside tool output. The semantic group is empty until the model files are cached, and the hint after compaction is the only nudge the model gets to call the tool.
