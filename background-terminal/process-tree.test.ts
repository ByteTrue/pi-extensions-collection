import { describe, expect, it } from "vitest";
import {
  approximateProcessStartMs,
  createProcessStartMatcher,
  killProcessTree,
  killProcessTreeSync,
  parseLinuxStartTime,
  processStartMatches,
  processStartMatchesSync,
  PROCESS_START_TOLERANCE_MS,
} from "../shared/process-tree.js";

describe("shared process-tree helpers", () => {
  it("parses a Linux /proc stat line whose comm contains spaces and parentheses", () => {
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    const stat = `4321 (node (worker) pool) ${beforeStart} 987654 0 0`;
    expect(parseLinuxStartTime(stat)).toBe(987654);
    expect(parseLinuxStartTime("not a stat line")).toBeUndefined();
  });

  it("derives the current process start time from uptime", () => {
    const expected = Date.now() - process.uptime() * 1000;
    expect(Math.abs(approximateProcessStartMs() - expected)).toBeLessThan(PROCESS_START_TOLERANCE_MS);
  });

  it("returns undefined identity for unsupported platforms instead of guessing", async () => {
    await expect(processStartMatches(1234, 1, "freebsd")).resolves.toBeUndefined();
    expect(processStartMatchesSync(1234, 1, "darwin")).toBeUndefined();
  });

  it("memoises checks and compares the current process locally", async () => {
    const matches = createProcessStartMatcher();
    await expect(matches(process.pid, approximateProcessStartMs())).resolves.toBe(true);
    await expect(matches(process.pid, 1)).resolves.toBe(false);
  });

  it("rejects invalid pids without signalling", async () => {
    await expect(killProcessTree(0)).resolves.toBe(false);
    expect(killProcessTreeSync(-1)).toBe(false);
  });
});
