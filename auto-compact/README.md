# auto-compact

One context rule for Pi: a model whose context window is larger than 400k tokens
compacts once the context passes 400k, instead of Pi's default
`window - reserveTokens`. Models with a smaller window are not touched; Pi's own
compaction policy applies there.

Compaction itself stays Pi's own: synchronous, on the current model. This
extension only decides when to start it for large windows, and registers no
tools, commands, or prompt sections.

The check runs on an idle `input` event, before the arriving prompt enters the
context. A session that simply stops after a long reply therefore does not pay
for a dead-end summary: compaction starts when the next prompt arrives, and the
prompt waits for the summary before being sent. Mid-stream `steer`/`followUp`
messages do not trigger compaction, and neither do runs started by custom
messages (`triggerTurn`) or automatic continuations; those keep Pi's own
compaction policy until the next user prompt.

## Install

Part of [pi-extensions-collection](../#install):

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Pi reads the root manifest and loads it. To drop it on one machine, run `pi config`
and toggle it off; nothing is deleted.

## Interaction with other extensions

It registers no tools, so it conflicts with nothing.

## How it works

`auto-compact.ts` is the entire runtime — one type-only import and one
`input` handler:

```text
auto-compact.ts        the rule (`shouldCompact`) + default-export entry (registerAutoCompact)
auto-compact.test.ts   development test suite (cloned, but not loaded by Pi)
package.json           private, never published — exists only so workspace CI runs tests
```

`ctx.compact()` is fire-and-forget inside Pi, so the handler awaits the
`onComplete`/`onError` callback: the arriving prompt waits (and non-interactive
runs such as `--print` and RPC stay alive) until the summary is written. A
failed compaction is logged and does not block the prompt.

## Deliberate limits

- The threshold is fixed at 400k; there is no config file, flag, or per-session override
- Only idle prompts that pass through Pi's `input` event trigger it; mid-stream messages and runs started by custom messages or automatic continuations do not
- Only models whose window is larger than 400k are touched — small-window models keep Pi's policy
- No control over the compaction prompt or model; Pi's own summary stays in charge
- No tools, commands, or prompt sections; `pi config` toggles the whole entry
