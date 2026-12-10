import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MODEL_DTYPE,
  MODEL_ID,
  createDeferredEmbedder,
  markSemanticModelInstalled,
  quantizedLoad,
  semanticModelInstalled,
  type VectorFn,
} from "./local-model.js";

function walk(dir: string, found: string[]) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, found);
    else if (name.endsWith(".onnx")) found.push(path);
  }
}

describe("local embedding model", () => {
  it("names the quantized multilingual model and does not commit its files", () => {
    expect(quantizedLoad()).toEqual({
      task: "feature-extraction",
      model: MODEL_ID,
      dtype: MODEL_DTYPE,
    });
    expect(MODEL_ID).toBe("Xenova/multilingual-e5-small");
    expect(MODEL_DTYPE).toBe("q8");
    const found: string[] = [];
    walk(join(import.meta.dirname, ".."), found);
    expect(found).toEqual([]);
  });

  it("does not embed until the download finishes, and only loads once", async () => {
    const seen: string[] = [];
    let loads = 0;
    let release: (fn: VectorFn) => void = () => {};
    const embedder = createDeferredEmbedder(
      () =>
        new Promise((resolve) => {
          loads += 1;
          release = resolve;
        }),
    );
    expect(embedder.embed("沙盒")).toBeUndefined();
    embedder.ensure();
    embedder.ensure();
    expect(loads).toBe(1);
    expect(embedder.ready()).toBe(false);
    expect(await embedder.store("沙盒", "passage")).toBeUndefined();

    release(async (text) => {
      seen.push(text);
      return [1, 0];
    });
    await embedder.settled();
    expect(await embedder.store("沙盒", "passage")).toEqual([1, 0]);
    expect(seen).toEqual(["passage: 沙盒"]);
    expect(embedder.embed("沙盒")).toBeUndefined();
    expect(await embedder.store("环境", "query")).toEqual([1, 0]);
    expect(seen).toEqual(["passage: 沙盒", "query: 环境"]);
    expect(embedder.embed("环境")).toBeUndefined();
    embedder.ensure();
    expect(loads).toBe(1);
  });

  it("does not load until setup has installed the model", () => {
    let loads = 0;
    let installed = false;
    const embedder = createDeferredEmbedder(
      async () => {
        loads += 1;
        return async () => [1, 0];
      },
      { installed: () => installed },
    );
    embedder.ensure();
    expect(loads).toBe(0);
    installed = true;
    embedder.ensure();
    expect(loads).toBe(1);
  });

  it("records setup in the agent directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "compacted-history-model-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      expect(semanticModelInstalled()).toBe(false);
      markSemanticModelInstalled();
      expect(semanticModelInstalled()).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
