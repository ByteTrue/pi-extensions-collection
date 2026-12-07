import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { reapOrphans } from "./background-terminal.js";
import { removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const DIR = join(tmpdir(), "background-terminal");
const created: string[] = [];

function track(path: string): string {
  created.push(path);
  return path;
}

afterEach(() => {
  for (const path of created.splice(0)) rmSync(path, { force: true, recursive: true });
});

describe("background state directory boundary", () => {
  it("does not follow journal paths outside the state directory", async () => {
    mkdirSync(DIR, { recursive: true });
    const id = "bg_deadbeefdeadbeef";
    const journalPath = track(join(DIR, `${id}.journal.json`));
    const outputPath = track(join(tmpdir(), `background-outside-output-${process.pid}`));
    const pidPath = track(join(tmpdir(), `background-outside-pid-${process.pid}`));
    for (const path of [outputPath, pidPath]) writeFileSync(path, "do not delete");
    writeFileSync(journalPath, JSON.stringify({
      taskId: id,
      ownerPid: 999_999,
      outputPath,
      pidPath,
      startedAt: Date.now(),
    }));

    await reapOrphans();

    for (const path of [outputPath, pidPath]) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("do not delete");
    }
  });
});
