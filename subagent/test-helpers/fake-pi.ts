import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Shared by every fake child: `fs`, and `emit` for one newline-delimited JSON event.
const PRELUDE = [
  'const fs = require("node:fs");',
  'const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
].join("\n");

/**
 * Writes a stand-in for `pi --mode rpc` to `<dir>/fake-pi.cjs` and returns its path.
 * Pass one source line per array element and write events with `emit({ type: ... })`;
 * the only `"\\n"` escapes in a test then belong to this file, not to a generated script.
 */
export function fakePiScript(lines: readonly string[]): string {
  return [PRELUDE, ...lines].join("\n") + "\n";
}

/** Writes `fakePiScript(lines)` to `<dir>/fake-pi.cjs` and returns its path. */
export function writeFakePiScript(dir: string, lines: readonly string[]): string {
  const file = join(dir, "fake-pi.cjs");
  writeFileSync(file, fakePiScript(lines));
  return file;
}
