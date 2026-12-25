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

const scratch = mkdtempSync(join(tmpdir(), "pi-compat-"));
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.PI_SUBAGENT_CHILD;
try {
  const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
  const load = async () => {
    const { extensions, errors } = await discoverAndLoadExtensions([root], scratch, process.env.PI_CODING_AGENT_DIR);
    assert.deepEqual(errors, []);
    return extensions;
  };
  const paths = (extensions) => extensions.map((extension) => extension.resolvedPath).sort();
  const names = (extensions, key) => extensions.flatMap((extension) => [...extension[key].keys()]).sort();
  const expectedPaths = manifest.pi.extensions.map((path) => resolve(root, path)).sort();

  const extensions = await load();
  assert.deepEqual(paths(extensions), expectedPaths);
  assert.deepEqual(names(extensions, "tools"), [
    "ask_user", "background_kill", "background_run", "background_status",
    "cron_create", "cron_delete", "cron_list",
    "goal_create", "goal_get", "goal_update",
    "schedule_wakeup",
    "subagent", "subagent_status", "subagent_steer", "subagent_stop",
  ]);
  assert.deepEqual(names(extensions, "commands"), ["background", "goal", "loop", "subagent", "subagent-config"]);

  // A subagent child session loads the same package but exposes neither a dialog tool
  // nobody can answer, nor goal management, nor a second level of subagents.
  process.env.PI_SUBAGENT_CHILD = "1";
  const childExtensions = await load();
  assert.deepEqual(paths(childExtensions), expectedPaths);
  assert.deepEqual(names(childExtensions, "tools"), [
    "background_kill", "background_run", "background_status",
  ]);
  assert.deepEqual(names(childExtensions, "commands"), ["background"]);

  console.log(`${version}: loaded ${extensions.length} extensions, child session exposes ${names(childExtensions, "tools").length} tools`);
} finally {
  delete process.env.PI_SUBAGENT_CHILD;
  rmSync(scratch, { recursive: true, force: true });
}
