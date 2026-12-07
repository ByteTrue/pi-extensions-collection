import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { quoteForCmd, runWithPi } from "./with-pi.mjs";

function recorder(...statuses) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    return { status: statuses.shift() ?? 0 };
  };
  return { calls, run };
}

test("installs the requested Pi, runs the command, then restores the lockfile", () => {
  const { calls, run } = recorder();
  assert.equal(runWithPi("1.8.0", ["npm", "test"], run), 0);
  assert.deepEqual(calls, [
    "npm install --no-save --package-lock=false @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-tui@1.8.0",
    "npm test",
    "npm ci",
  ]);
});

test("restores the lockfile and reports the failure when the install fails", () => {
  const { calls, run } = recorder(1);
  assert.equal(runWithPi("9.9.9", ["npm", "test"], run), 1);
  assert.deepEqual(calls, [
    "npm install --no-save --package-lock=false @earendil-works/pi-coding-agent@9.9.9 @earendil-works/pi-tui@9.9.9",
    "npm ci",
  ]);
});

test("reports a failed restore even when the install failed", (t) => {
  t.mock.method(console, "error", () => {});
  const { calls, run } = recorder(3, 1);
  assert.equal(runWithPi("9.9.9", ["npm", "test"], run), 1);
  assert.equal(calls.at(-1), "npm ci");
});

test("returns the command's status after restoring", () => {
  const { calls, run } = recorder(0, 7);
  assert.equal(runWithPi("latest", ["npm", "test"], run), 7);
  assert.equal(calls.at(-1), "npm ci");
});

test("reports a failed restore even when the command passed", (t) => {
  t.mock.method(console, "error", () => {});
  const { run } = recorder(0, 0, 1);
  assert.equal(runWithPi("1.7.0", ["npm", "test"], run), 1);
});

test("quotes only the arguments cmd.exe would read as syntax", () => {
  assert.deepEqual(
    quoteForCmd(["npm", "test", "--filter", "a b", "-t", "x&y", 'say "hi"']),
    ["npm", "test", "--filter", '"a b"', "-t", '"x&y"', '"say ""hi"""'],
  );
});

test("rejects arguments without a version, --, or command", () => {
  const script = fileURLToPath(new URL("./with-pi.mjs", import.meta.url));
  for (const args of [[], ["1.8.0"], ["1.8.0", "npm", "test"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage: node scripts\/with-pi\.mjs/);
  }
});
