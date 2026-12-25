import assert from "node:assert/strict";
import test from "node:test";
import { installHooks } from "./install-hooks.mjs";

// `npm run hooks` configures a clone to run the local pre-commit gate. The failure that matters
// is a hook git cannot execute: the script would print success while every commit silently
// skipped the gates, which is exactly the state this repository shipped with once.

const silent = () => {};
const harness = (overrides = {}) => {
  const messages = [];
  const calls = { chmod: [], run: [] };
  const code = installHooks({
    hooksPath: "/repo/.githooks",
    preCommit: "/repo/.githooks/pre-commit",
    stat: () => ({ mode: 0o644 }),
    chmod: (path, mode) => calls.chmod.push([path, mode]),
    run: (command, args) => calls.run.push([command, ...args]),
    log: (line) => messages.push(line),
    error: (line) => messages.push(line),
    ...overrides,
  });
  return { code, messages, calls };
};

test("makes a non-executable hook executable and points git at it", () => {
  let mode = 0o644;
  const { code, messages, calls } = harness({
    stat: () => ({ mode }),
    chmod: () => {
      mode = 0o755;
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls.run, [["git", "config", "core.hooksPath", "/repo/.githooks"]]);
  assert.match(messages.at(-1), /commits now run/);
});

test("leaves an executable hook alone", () => {
  const { code, calls } = harness({ stat: () => ({ mode: 0o755 }) });
  assert.equal(code, 0);
  assert.deepEqual(calls.chmod, []);
});

test("fails when the hook cannot be made executable", () => {
  const { code, messages } = harness({
    chmod: () => {
      throw new Error("EACCES");
    },
  });
  assert.equal(code, 1);
  assert.match(messages[0], /cannot make .* executable \(EACCES\)/);
});

test("fails when git refuses to configure the hooks path", () => {
  const { code, messages } = harness({
    stat: () => ({ mode: 0o755 }),
    run: () => {
      throw new Error("not a git repository");
    },
  });
  assert.equal(code, 1);
  assert.match(messages[0], /core\.hooksPath failed/);
});

test("fails when the hook is still not executable afterwards", () => {
  // The chmod "succeeds" and nothing changes - a read-only checkout, or a filesystem that
  // ignores the mode. Reporting success here would leave every commit ungated.
  const { code, messages } = harness({ stat: () => ({ mode: 0o644 }), chmod: silent });
  assert.equal(code, 1);
  assert.match(messages[0], /still not executable; commits will skip it/);
});

test("makes every listed hook executable and fails if any stays non-executable", () => {
  const modes = new Map([
    ["/repo/.githooks/pre-commit", 0o755],
    ["/repo/.githooks/commit-msg", 0o644],
  ]);
  const ok = harness({
    preCommit: undefined,
    hooks: [...modes.keys()],
    stat: (file) => ({ mode: modes.get(file) }),
    chmod: (file, mode) => modes.set(file, mode),
  });
  assert.equal(ok.code, 0);
  assert.equal(modes.get("/repo/.githooks/commit-msg"), 0o755);

  const stuck = harness({
    preCommit: undefined,
    hooks: ["/repo/.githooks/pre-commit", "/repo/.githooks/commit-msg"],
    stat: (file) => ({ mode: file.endsWith("commit-msg") ? 0o644 : 0o755 }),
    chmod: silent,
  });
  assert.equal(stuck.code, 1);
  assert.match(stuck.messages[0], /commit-msg is still not executable/);
});
