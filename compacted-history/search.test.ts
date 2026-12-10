import { describe, expect, it } from "vitest";
import { searchCompactedHistory } from "./search.js";

describe("searchCompactedHistory keyword", () => {
  it("returns the matching passage with its surroundings as a keyword hit", () => {
    const text =
      "FARSTART" + "x".repeat(80) + " NEARBEFORE sandbox NEARAFTER " + "y".repeat(80) + "FAREND";
    const result = searchCompactedHistory([{ role: "user", text, covered: true }], "sandbox");

    expect(result.keyword).toEqual([
      { group: "keyword", text: expect.stringContaining("NEARBEFORE sandbox NEARAFTER") },
    ]);
    expect(result.keyword[0]?.text).not.toContain("FARSTART");
    expect(result.keyword[0]?.text).not.toContain("FAREND");
  });

  it("matches regardless of letter case", () => {
    const result = searchCompactedHistory(
      [{ role: "assistant", text: "Use the Sandbox for this.", covered: true }],
      "sandbox",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "Use the Sandbox for this." }]);
  });

  it("ignores tool output, thinking, and text still in the live context", () => {
    const result = searchCompactedHistory(
      [
        { role: "tool", text: "tool says sandbox", covered: true },
        { role: "thinking", text: "thinking about sandbox", covered: true },
        { role: "user", text: "live sandbox", covered: false },
        { role: "assistant", text: "covered sandbox", covered: true },
      ],
      "sandbox",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "covered sandbox" }]);
  });

  it("keeps the earliest and latest matches when more match than the cap", () => {
    const texts = [
      "once sandbox",
      "sandbox sandbox sandbox",
      "weak sandbox",
      "sandbox sandbox",
      "also weak sandbox",
      "last sandbox",
    ];
    const result = searchCompactedHistory(
      texts.map((text) => ({ role: "user", text, covered: true })),
      "sandbox",
    );

    expect(result.keyword.map((hit) => hit.text)).toEqual([
      "once sandbox",
      "sandbox sandbox sandbox",
      "sandbox sandbox",
      "last sandbox",
    ]);
  });

  it("matches an unbroken Chinese phrase", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "先做端到端测试再改", covered: true }],
      "端到端测试",
    );

    expect(result.keyword).toEqual([{ group: "keyword", text: "先做端到端测试再改" }]);
  });

  it("returns an empty keyword group when nothing matches", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "no shared words here", covered: true }],
      "sandbox",
    );

    expect(result.keyword).toEqual([]);
  });

  it("returns an empty keyword group for a blank query", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "sandbox is ready", covered: true }],
      "   ",
    );

    expect(result.keyword).toEqual([]);
  });
});
