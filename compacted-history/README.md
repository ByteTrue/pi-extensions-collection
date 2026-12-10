# compacted-history

Search **Compacted History**: the original user and assistant text a compaction replaced with a summary.

`searchCompactedHistory` takes that text plus a query and returns two groups of **History Hits**.

The keyword group matches a case-insensitive substring. Each match is its own hit, with a little of the original text around it. The semantic group is empty unless the caller supplies an embedder. A message longer than 200 characters is split into overlapping chunks first, and a hit is the chunk the embedder places near the query, not the whole message. Passages whose cosine similarity is below 0.5 are left out. Tests pass a fake embedder and never load a model.

Each group is capped at four. Matches in a group are equally treated, so past the cap the earliest matches fill the open slots and the latest match is always kept. Tool output, thinking blocks, and text still in the live context are not searched.

`createHistoryIndex` keeps every generation. A later compaction appends text and does not embed the earlier generation again. Search reads only the branch it is given, so another branch's text is not returned.

The `search_compacted_history` tool takes `query` and returns both groups. Its `details` payload is `{ keyword: string[], semantic: string[] }`. A successful compaction appends the covered user and assistant text and writes a snapshot beside the session file, so resuming that session reuses it. Another session file does not. The turn after compaction adds one system section, `compacted-history`, naming the tool and stating no facts; the following turn removes it. The semantic group uses quantized `Xenova/multilingual-e5-small` (`dtype: q8`), loaded in process the first time a compaction needs it. The weights are downloaded to the local cache and are not in this repository. Compaction does not wait for that download: until it finishes, the semantic group is empty and the keyword group still returns. Resuming a session that already has vectors starts the same cached load, and a search before it is ready still returns only the keyword group. A query vector is never stored as a passage vector.

## Install

Part of [pi-extensions-collection](../#install):

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```
