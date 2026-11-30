# Coding Standards

Read during `/code-review`. Mechanical rules (manifest sync, host-coupled identifiers, TypeScript types) are enforced by `npm test`.

## Host-agnostic surfaces

Extensions expose state and control exclusively through Pi's native primitives:
- `ctx.ui.setStatus`, `ctx.ui.select`, `ctx.ui.input`, `ctx.ui.editor`
- Registered tools and their structured `details` payload
- Registered slash commands (`pi.registerCommand`)
- Session custom messages (`pi.sendMessage`) and `run-*` **Async Run** directories

Keep host-specific adaptation in the host consumer, never in the extension.

## Contract and README co-update

When a change modifies a tool's parameters, tool `details` shape, slash command arguments, or RPC status payload inside `<workspace>/`, update `<workspace>/README.md` in the same diff.
