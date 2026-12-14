#!/usr/bin/env node
// Run BySpace's opt-in Pi integration tests against this checkout.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const byspace = resolve(process.env.BYSPACE_TEST_DIR ?? join(root, "../byspace"));
const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const cli = process.env.BYSPACE_TEST_PI_CLI ?? join(dirname(piEntry), "bundle", "cli.js");
const extension = process.env.BYSPACE_TEST_BACKGROUND_TERMINAL
  ?? join(root, "background-terminal", "background-terminal.ts");
// BySpace's subagent contract test (status.json, launch details, subagent-notify) reads this
// extension; the Go side that consumes it is tracked separately in the BySpace repo.
const subagentExtension = process.env.BYSPACE_TEST_SUBAGENT
  ?? join(root, "subagent", "subagent.ts");

for (const [label, path] of [
  ["BySpace checkout", byspace],
  ["Pi CLI", cli],
  ["background-terminal extension", extension],
  ["subagent extension", subagentExtension],
]) {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
}

function version(command, args) {
  const result = spawnSync(command, args, { cwd: byspace, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `Cannot identify ${command}`);
  return result.stdout.trim();
}

console.log("Pi:", version(process.execPath, [cli, "--version"]));
console.log("BySpace:", version("git", ["rev-parse", "HEAD"]));
const result = spawnSync("go", ["test", "-count=1", "./internal/agent/pi"], {
  cwd: byspace,
  env: {
    ...process.env,
    BYSPACE_TEST_PI_CLI: cli,
    BYSPACE_TEST_BACKGROUND_TERMINAL: extension,
    BYSPACE_TEST_SUBAGENT: subagentExtension,
  },
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
