# bash-timeout

Optional opencode-style default timeout for Pi's built-in `bash` and `powershell`
tools — one extension in this repo.

Pi's built-in `bash` runs with no timeout unless the model passes one, so a single
runaway foreground command (`find /`) can wedge the agent for hours. This extension
enforces a fixed 120-second kill on every `bash`/`powershell` call through one
`tool_call` hook, and discloses it through one `before_agent_start` section:

- **Fixed timeout** — a `tool_call` hook unconditionally writes `timeout: 120`
  into every `bash`/`powershell` call. Whatever the model passed is overwritten:
  omitted, `0`, negative, non-finite, non-number, a shorter guess like `30`, a
  longer guess like `600`/`1800`, milliseconds read as seconds like `10000`/
  `120000`/`600000`, or a platform-sized value — all become `120`. There is no
  branch, no clamp, no opt-out, and no negotiation: every foreground call is
  killed after 120 seconds.
- **Disclosure** — the system-prompt section tells the model every bash and
  powershell call is killed after 120 seconds and that the `timeout` parameter is
  ignored. When `background_run` is active it also says to use `background_run` for
  commands that need longer; with `background-terminal` absent the section names no
  other extension's tool and stays self-contained.

The extension registers no tools or commands and leaves tool results unchanged.

## Install

Part of this repo's git package:

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Restart or reload Pi. There is nothing to configure and nothing to invoke — the
default is simply there.

> [!TIP]
> **Don't want the default? Turn this entry off in `pi config`.** It is standalone by
> design (split out of `@bytetrue/pi-background-terminal` in its 0.12.0): this
> package contains no background tools, and `background-terminal` contains no
> foreground-timeout hook. Architectures whose setup checks statically scan installed
> source and reject foreground-timeout hooks can disable this entry and keep
> `background-terminal`.

## Uninstall

Disable `bash-timeout` in `pi config`, or remove the whole package with
`pi remove git:github.com/ByteTrue/pi-extensions-collection`.

The built-in `bash`/`powershell` tools return to their exact built-in behavior — no
default timeout. The extension registers no tools and no commands, and its single
system-prompt section goes with it, so there is nothing else to clean up.

## How it works

`bash-timeout.ts` is the entire runtime — one file, zero imports (the type-only
import disappears at load; the runtime guards compare `event.toolName` directly).
Pi loads the entry file listed in the root manifest via jiti, so the runtime
artifact is exactly the file you see here, tests aside:

```text
bash-timeout.ts        hook implementations + default-export entry (registerBashTimeout)
bash-timeout.test.ts   development test suite (cloned, but not loaded by Pi)
package.json           private, never published — exists only so workspace CI runs tests
```

## Deliberate limits

- No configurable timeout (120s is written unconditionally; the model's `timeout` parameter is ignored)
- No per-call, per-tool, or per-project opt-out, and no runtime switch — an install either enforces the fixed 120s kill or it does not; disable the entry in `pi config` to remove it
- No override of any built-in tool; no tool registration at all
- No npm publishing or separate extension releases — updates and tag/commit pinning use the git package
- Independent of `background-terminal`: enable either entry, or both, through `pi config`
