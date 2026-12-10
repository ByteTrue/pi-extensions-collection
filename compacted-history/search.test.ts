import { describe, expect, it } from "vitest";
import { createDeferredEmbedder, type VectorFn } from "./local-model.js";
import { createHistoryIndex, searchCompactedHistory } from "./search.js";

describe("searchCompactedHistory", () => {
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
    expect(result.semantic).toEqual([]);
  });

  it("returns an empty keyword group for a blank query", () => {
    const result = searchCompactedHistory(
      [{ role: "user", text: "sandbox is ready", compacted: true }],
      "   ",
    );

    expect(result.keyword).toEqual([]);
  });

  it("returns a close passage in the semantic group when the query shares no words", () => {
    const embedder = {
      embed(text: string): number[] {
        if (text === "没有 Linux" || text.includes("沙盒")) return [1, 0];
        return [0, 1];
      },
    };
    const result = searchCompactedHistory(
      [{ role: "user", text: "可以用沙盒", compacted: true }],
      "没有 Linux",
      embedder,
    );

    expect(result.keyword).toEqual([]);
    expect(result.semantic).toEqual([{ group: "semantic", text: "可以用沙盒" }]);
  });

  it("returns the matching chunk from the second half of a long message", () => {
    const embedder = {
      embed(text: string): number[] {
        if (text === "运行端到端" || text.includes("第二段标记")) return [1, 0];
        return [0, 1];
      },
    };
    const text = "开头标记" + "甲".repeat(800) + "第二段标记" + "乙".repeat(100);
    const result = searchCompactedHistory(
      [{ role: "user", text, compacted: true }],
      "运行端到端",
      embedder,
    );

    expect(result.keyword).toEqual([]);
    expect(result.semantic.length).toBeGreaterThan(0);
    for (const hit of result.semantic) {
      expect(hit.group).toBe("semantic");
      expect(hit.text).toContain("第二段标记");
      expect(hit.text).not.toContain("开头标记");
      expect(hit.text.length).toBeLessThan(text.length);
    }
  });

  it("keeps the earliest and latest semantic matches when more are close than the cap", () => {
    const texts = ["S0", "S1", "S2", "S3", "S4", "S5"].map((label) => label + " 隔离");
    const embedder = {
      embed(text: string): number[] {
        if (text === "找环境" || text.includes("隔离")) return [1, 0];
        return [0, 1];
      },
    };
    const result = searchCompactedHistory(
      texts.map((text) => ({ role: "user", text, compacted: true })),
      "找环境",
      embedder,
    );

    expect(result.keyword).toEqual([]);
    expect(result.semantic.map((hit) => hit.text)).toEqual(["S0 隔离", "S1 隔离", "S2 隔离", "S5 隔离"]);
  });
});

describe("history index", () => {
  it("keeps an earlier generation searchable after a later one is added", () => {
    const index = createHistoryIndex();
    index.add("main", [{ role: "user", text: "可以用沙盒", compacted: true }]);
    index.add("main", [{ role: "user", text: "后来改用容器", compacted: true }]);

    expect(index.search("main", "沙盒").keyword.map((hit) => hit.text)).toEqual(["可以用沙盒"]);
    expect(index.search("main", "容器").keyword.map((hit) => hit.text)).toEqual(["后来改用容器"]);
  });

  it("does not return text that exists only on another branch", () => {
    const index = createHistoryIndex();
    index.add("main", [{ role: "user", text: "这条分支可以用沙盒", compacted: true }]);
    index.add("other", [{ role: "user", text: "另一条分支禁止沙盒", compacted: true }]);

    const result = index.search("main", "沙盒");
    expect(result.keyword.map((hit) => hit.text)).toEqual(["这条分支可以用沙盒"]);
  });

  it("does not embed an earlier generation again when a later one is added", () => {
    const embedded: string[] = [];
    const embedder = {
      embed(text: string): number[] {
        embedded.push(text);
        return text.includes("沙盒") ? [1, 0] : [0, 1];
      },
    };
    const index = createHistoryIndex(embedder);
    index.add("main", [{ role: "user", text: "可以用沙盒", compacted: true }]);
    embedded.length = 0;
    index.add("main", [{ role: "user", text: "后来改用容器", compacted: true }]);

    expect(embedded).toEqual(["后来改用容器"]);
    expect(index.search("main", "沙盒").semantic.map((hit) => hit.text)).toContain("可以用沙盒");
  });

  it("returns empty groups for a blank query and does not embed it", () => {
    const embedded: string[] = [];
    const index = createHistoryIndex({
      embed(text: string): number[] {
        embedded.push(text);
        return [1, 0];
      },
    });
    index.add("main", [{ role: "user", text: "可以用沙盒", compacted: true }]);
    embedded.length = 0;

    const result = index.search("main", "   ");
    expect(result).toEqual({ keyword: [], semantic: [] });
    expect(embedded).toEqual([]);
  });

  it("reloads a saved index without embedding the stored text again", () => {
    const embedded: string[] = [];
    const embedder = {
      embed(text: string): number[] {
        embedded.push(text);
        return text.includes("沙盒") ? [1, 0] : [0, 1];
      },
    };
    const index = createHistoryIndex(embedder);
    index.add("main", [{ role: "user", text: "可以用沙盒", compacted: true }]);
    const saved = index.snapshot();
    embedded.length = 0;
    const restored = createHistoryIndex(embedder);
    restored.restore(saved);

    expect(embedded).toEqual([]);
    expect(restored.search("main", "沙盒").keyword.map((hit) => hit.text)).toEqual(["可以用沙盒"]);
    expect(embedded).toEqual(["沙盒"]);
  });

  it("does not keep a query vector as the passage vector", async () => {
    const seen: string[] = [];
    let release: (fn: VectorFn) => void = () => {};
    const embedder = createDeferredEmbedder(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    embedder.ensure();
    release(async (text) => {
      seen.push(text);
      return text.startsWith("query:") ? [1, 0] : [0, 1];
    });
    await embedder.settled();
    await embedder.store("可以用沙盒", "query");
    const index = createHistoryIndex(embedder);
    index.add("main", [{ role: "user", text: "可以用沙盒", compacted: true }]);

    expect(index.snapshot().branches.flatMap((branch) => branch.chunks)).toEqual([]);
    await index.backfill("main", (text) => embedder.store(text, "passage"));
    expect(index.snapshot().branches[0]?.chunks.map((chunk) => chunk.vector)).toEqual([[0, 1]]);
    expect(seen).toContain("passage: 可以用沙盒");
  });
});
