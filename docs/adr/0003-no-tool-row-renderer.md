# ADR 0003: No tool row renderer

- Status: Accepted
- Date: 2026-12-08

## Context

Long sessions bury the conversation in tool output, and it becomes hard to tell which user message a later answer belongs to. The `tool-groups` extension attacked that by taking over tool row rendering with `pi.registerToolRenderer`: it folded adjacent tool calls into one summary row, toggled the latest group with `Alt+O`, and offered `/tool-groups` to pick a historical group.

Owning every tool row is the most invasive surface an extension can take. The renderer draws its own rows (`renderShell: "self"`), so native output is re-laid out, and folded versus expanded rows change height between frames while mouse coordinates are still computed from the previous frame's height. Every message update rebuilt the whole group list. Rows retained by the TUI across session replacement can still call `render()` after the extension runtime is invalidated, outside the host's catch around `renderCall` and `renderResult`, so a stale renderer throws into the frame. The result was recurring stability problems in exchange for a readability gain the host already covers: Pi's full-screen mode has built-in prompt navigation (`tui.altScreen.previousPrompt` / `nextPrompt`, `ctrl+shift+up` / `ctrl+shift+down`, plus `ctrl+up` / `ctrl+down` on Windows and WSL) that jumps between user messages.

## Decision

Extensions in this repo do not take over tool row rendering. `tool-groups` is removed with no replacement: jumping back to the user's previous message is the host's prompt navigation, and tool rows stay native.

## Alternatives considered

- **Keep `tool-groups` and fix its lifecycle bugs:** the retained-renderer and height-change problems are inherent to drawing tool rows; each fix adds host-specific state handling for a feature the host's own navigation makes unnecessary.
- **Replace it with a read-only `/prompt-log` command showing only user messages and assistant text:** a custom overlay re-rendering transcript content duplicates what prompt navigation already answers, and overlay scrolling has to be hand-written because the host truncates overlay content at `maxHeight`. Not worth the maintenance for a personal tool.
- **A filtered transcript view through host renderer hooks:** no host API filters existing transcript entries; `registerToolRenderer` only replaces tool rows, so this is not available.

## Consequences

Tool rows render exactly as the host renders them, and no extension in this repo holds state that can throw into a frame after runtime invalidation. The `/tool-groups` command, the `Alt+O` toggle, and group summaries are gone; reading history back is prompt navigation plus Pi's global expand/collapse (`Ctrl+O`). Anyone tempted to fold tool rows again has to argue against this ADR first.
