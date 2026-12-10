import { describe, expect, it } from "vitest";
import { searchCompactedHistory } from "./search.js";

describe("searchCompactedHistory keyword", () => {
  it("returns the matching passage with its surroundings as a keyword hit", () => {
    const text =
      "FARSTART" + "x".repeat(80) + " NEARBEFORE sandbox NEARAFTER " + "y".repeat(80) + "FAREND";
    const result = searchCompactedHistory([{ role: "user", text, compacted: true }], "sandbox");

    expect(result.keyword).toEqual([
      { group: "keyword", text: expect.stringContaining("NEARBEFORE sandbox NEARAFTER") },
    ]);
    expect(result.keyword[0]?.text).not.toContain("FARSTART");
    expect(result.keyword[0]?.text).not.toContain("FAREND");
  });

  it("matches regardless of letter case", () => {
    const result = searchCompactedHistory(
      [{ role: "assistant", text: "Use the Sandbox for this.", compacted: true }],
      "sandbox",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "Use the Sandbox for this." }]);
  });

  it("ignores tool output, thinking, and text still in the live context", () => {
    const result = searchCompactedHistory(
      [
        { role: "tool", text: "tool says sandbox", compacted: true },
        { role: "thinking", text: "thinking about sandbox", compacted: true },
        { role: "user", text: "live sandbox", compacted: false },
        { role: "assistant", text: "covered sandbox", compacted: true },
      ],
      "sandbox",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "covered sandbox" }]);
  });

  it("returns the earliest and latest match inside one message", () => {
    const text = "OLD sandbox" + "x".repeat(80) + "NEW sandbox";
    const result = searchCompactedHistory([{ role: "user", text, compacted: true }], "sandbox");

    expect(result.keyword.map((hit) => hit.text)).toEqual([
      expect.stringContaining("OLD sandbox"),
      expect.stringContaining("NEW sandbox"),
    ]);
    expect(result.keyword[0]?.text).not.toContain("NEW sandbox");
    expect(result.keyword[1]?.text).not.toContain("OLD sandbox");
  });

  it("keeps the earliest and latest matches when more match than the cap", () => {
    const texts = ["M0", "M1", "M2", "M3", "M4", "M5"].map((label) => label + " sandbox");
    const result = searchCompactedHistory(
      texts.map((text) => ({ role: "user", text, compacted: true })),
      "sandbox",
    );

    expect(result.keyword.map((hit) => hit.text)).toEqual([
      "M0 sandbox",
      "M1 sandbox",
      "M2 sandbox",
      "M5 sandbox",
    ]);
  });

  it("matches an unbroken Chinese phrase", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "先做端到端测试再改", compacted: true }],
      "端到端测试",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "先做端到端测试再改" }]);
  });

  it("returns an empty keyword group when nothing matches", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "no shared words here", compacted: true }],
      "sandbox",
    );

    expect(result.keyword).toEqual([]);
  });

  it("returns an empty keyword group for a blank query", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "sandbox is ready", compacted: true }],
      "   ",
    );

    expect(result.keyword).toEqual([]);
  });
});
