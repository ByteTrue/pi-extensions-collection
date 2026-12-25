import assert from "node:assert/strict";
import test from "node:test";
import { checkCommitMessage, hasUtf8Bom } from "./check-commit-msg.mjs";

const harness = (bytes) => {
  const errors = [];
  const code = checkCommitMessage("/tmp/COMMIT_EDITMSG", {
    readFile: () => bytes,
    error: (line) => errors.push(line),
  });
  return { code, errors };
};

test("rejects commit messages starting with a UTF-8 BOM", () => {
  const { code, errors } = harness(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("feat: test\n")]));
  assert.equal(code, 1);
  assert.match(errors[0], /UTF-8 BOM/);
});

test("accepts plain UTF-8 commit messages including non-ASCII text", () => {
  const { code, errors } = harness(Buffer.from("docs: 说明\n", "utf8"));
  assert.equal(code, 0);
  assert.deepEqual(errors, []);
});

test("accepts empty and short commit messages without BOM", () => {
  assert.equal(hasUtf8Bom(Buffer.alloc(0)), false);
  assert.equal(hasUtf8Bom(Buffer.from([0xef, 0xbb])), false);
  assert.equal(harness(Buffer.alloc(0)).code, 0);
});

test("fails when the commit message file path is missing", () => {
  const errors = [];
  const code = checkCommitMessage(undefined, { error: (line) => errors.push(line) });
  assert.equal(code, 1);
  assert.match(errors[0], /missing commit message file path/);
});
