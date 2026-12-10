# compacted-history

Search **Compacted History**: the original user and assistant text a compaction replaced with a summary.

`searchCompactedHistory` takes that text plus a query and returns the keyword group of **History Hits**. A hit is the matching passage plus a little of the original text around it. Matching is a case-insensitive substring. The group is capped at four; past that it keeps the earliest and latest matches and fills the rest by how often the query occurs. Tool output, thinking blocks, and text still in the live context are not searched.

The extension entry loads and registers nothing yet. The tool, the post-compaction reminder, and the semantic group are later tickets.

## Install

Part of [pi-extensions-collection](../#install):

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```
