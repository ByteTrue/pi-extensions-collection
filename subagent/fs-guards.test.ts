import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exists, listSessionDir, readJsonFile, readText } from "./subagent.js";

// Every one of these reads state another process can remove between the check and the read: the
// session directory of a task that was cleaned up, a status file from a run that was reaped, an
// output log that was swept. The contract is "absent", never "throw", and none of it can change a
// delivered result - so each path is reached here with a path that is simply not there.
describe("file guards", () => {
  it("treats a missing session directory as an empty listing", () => {
    expect(listSessionDir(join(tmpdir(), "pi-agent-no-such-session-dir"))).toBeUndefined();
  });

  it("treats a missing or unparsable JSON file as absent", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-agent-json-guard-"));
    try {
      expect(readJsonFile(join(root, "missing.json"))).toBeUndefined();
      writeFileSync(join(root, "broken.json"), "{ nope");
      expect(readJsonFile(join(root, "broken.json"))).toBeUndefined();
      writeFileSync(join(root, "scalar.json"), "42");
      expect(readJsonFile(join(root, "scalar.json"))).toBeUndefined();
      writeFileSync(join(root, "ok.json"), JSON.stringify({ state: "running" }));
      expect(readJsonFile(join(root, "ok.json"))).toEqual({ state: "running" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a missing text file as empty rather than throwing", () => {
    expect(readText(join(tmpdir(), "pi-agent-no-such-log"))).toBe("");
  });

  it("reports a path that is not a regular file as absent", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-agent-exists-guard-"));
    try {
      expect(exists(join(root, "missing"))).toBe(false);
      expect(exists(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
