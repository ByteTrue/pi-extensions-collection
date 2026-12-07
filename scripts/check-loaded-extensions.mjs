#!/usr/bin/env node
// Package-loading gate shared by local tests and CI.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = JSON.parse(readFileSync(join(root, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8")).version;
const expectedVersion = process.env.EXPECTED_PI_VERSION;
// "latest" is a floating dist-tag: report the version npm resolved instead of pinning it.
if (expectedVersion && expectedVersion !== "locked" && expectedVersion !== "latest") assert.equal(version, expectedVersion);

const scratch = mkdtempSync(join(tmpdir(), "pi-compat-"));
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_SUBAGENT_CHILD;
try {
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const { extensions, errors } = await discoverAndLoadExtensions([root], scratch, process.env.PI_CODING_AGENT_DIR);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    extensions.map((extension) => extension.resolvedPath).sort(),
    manifest.pi.extensions.map((path) => resolve(root, path)).sort(),
  );
  assert.deepEqual(extensions.flatMap((extension) => [...extension.tools.keys()]).sort(), [
    "ask_user", "background_kill", "background_run", "background_status",
    "goal_done", "subagent", "subagent_status", "subagent_steer", "subagent_stop",
  ]);
  assert.deepEqual(
    extensions.flatMap((extension) => [...extension.commands.keys()]).sort(),
    ["background", "goal", "subagent", "subagent-config", "tool-groups"],
  );
  console.log(`${version}: loaded ${extensions.length} extensions`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
