/**
 * bash-timeout — opencode-style default timeout for Pi's built-in bash/powershell tools.
 *
 * Loaded from the root pi manifest as part of this repository’s git package.
 * No build step or runtime imports; jiti loads TypeScript directly.
 *
 * Why it exists: Pi's built-in bash runs with no timeout unless the model passes one, so
 * a single runaway foreground command (`find /`) can wedge the agent for hours. opencode's
 * shell tool defaults foreground calls to 2 minutes; this hook enforces exactly 120 seconds
 * on pi's built-in tools, unconditionally. Models routinely fill the optional `timeout`
 * parameter with shorter guesses, longer guesses, milliseconds read as seconds, or `0`
 * trying to disable the limit; every value is overwritten with 120.
 *
 * A tool_call hook writes timeout: 120 into every bash and powershell call.
 * No tool is registered, overridden, or executed here.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Fixed foreground timeout in seconds for every bash/powershell call. */
export const SHELL_TIMEOUT_SECONDS = 120;

/** System-prompt section carrying the disclosure. Constant text, so it stays inside
 * the cached prefix; keyed by name, so a re-run on resume replaces it, not appends. */
export const TIMEOUT_SECTION = "bash-timeout";

/** What the model is told about the fixed timeout. When `background_run` is active, point
 * long commands at it; otherwise stay self-contained so this entry still works with
 * background-terminal absent (README, "Deliberate limits"). */
export function timeoutSection(backgroundRunAvailable = false): string {
  const backgroundHint = backgroundRunAvailable
    ? " For a command that needs longer, use background_run instead of bash."
    : "";
  return (
    `Every bash and powershell call is killed after ${SHELL_TIMEOUT_SECONDS} seconds; ` +
    "the timeout parameter is ignored and cannot raise or remove that limit." +
    backgroundHint
  );
}

type ShellToolInput = {
  timeout?: number;
};

export function registerBashDefaultTimeout(pi: ExtensionAPI): void {
  // Direct tool-name checks keep this hook free of runtime imports.
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    (event.input as ShellToolInput).timeout = SHELL_TIMEOUT_SECONDS;
  });
}

/** Extension entry point (jiti loads the default export). */
export default function registerBashTimeout(pi: ExtensionAPI): void {
  registerBashDefaultTimeout(pi);
  // The model cannot see a limit it is never told about: an undisclosed 120s kill
  // reads as "the command failed" rather than "the call was cut". Disclosed here, in
  // the entry that owns the value, so it is true with or without the other extensions.
  pi.on("before_agent_start", (event) => {
    const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
    event.systemPromptOptions.sections[TIMEOUT_SECTION] = timeoutSection(active.includes("background_run"));
  });
}
