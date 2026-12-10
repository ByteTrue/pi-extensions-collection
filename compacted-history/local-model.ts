import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Quantized multilingual-e5-small, loaded in process. The weights are not in the repository. */
export const MODEL_ID = "Xenova/multilingual-e5-small";
export const MODEL_DTYPE = "q8" as const;

export function passageText(text: string): string {
  return `passage: ${text}`;
}

export function queryText(text: string): string {
  return `query: ${text}`;
}

export interface QuantizedLoad {
  task: "feature-extraction";
  model: string;
  dtype: typeof MODEL_DTYPE;
}

export function quantizedLoad(): QuantizedLoad {
  return { task: "feature-extraction", model: MODEL_ID, dtype: MODEL_DTYPE };
}

export function modelMarkerPath(): string {
  const root = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(root, "compacted-history-model.json");
}

export function semanticModelInstalled(): boolean {
  try {
    readFileSync(modelMarkerPath(), "utf8");
    return true;
  } catch {
    return false;
  }
}

export function markSemanticModelInstalled(): void {
  const path = modelMarkerPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ model: MODEL_ID, dtype: MODEL_DTYPE }));
}

export type VectorFn = (text: string) => Promise<readonly number[]>;

export interface DeferredEmbedder {
  embed(text: string): readonly number[] | undefined;
  /** True after setup has recorded that the weights were downloaded. */
  installed(): boolean;
  /** Start loading from the local cache. Does nothing until setup has installed the model, and a second call does not load again. */
  ensure(): void;
  ready(): boolean;
  settled(): Promise<void>;
  /** Embeds with the model prefix. A query vector is not readable back through `embed`, so it cannot be stored as a passage. Undefined while loading. */
  store(text: string, kind: "query" | "passage"): Promise<readonly number[] | undefined>;
}

export function createDeferredEmbedder(
  load: () => Promise<VectorFn>,
  options?: { installed?: () => boolean },
): DeferredEmbedder {
  const installed = options?.installed ?? (() => true);
  let embedFn: VectorFn | undefined;
  let pending: Promise<void> | undefined;
  const cache = new Map<string, readonly number[]>();
  return {
    embed() {
      return undefined;
    },
    installed() {
      return installed();
    },
    ready() {
      return embedFn !== undefined;
    },
    ensure() {
      if (!installed() || pending || embedFn) return;
      pending = load()
        .then((fn) => {
          embedFn = fn;
        })
        .catch(() => {
          pending = undefined;
        });
    },
    settled() {
      return pending ?? Promise.resolve();
    },
    async store(text, kind) {
      if (kind === "query") {
        const cached = cache.get(text);
        if (cached) return cached;
      }
      if (!embedFn) return undefined;
      const vector = await embedFn(kind === "query" ? queryText(text) : passageText(text));
      if (kind === "query") cache.set(text, vector);
      return vector;
    },
  };
}

/** Loads the quantized model. Not called from tests. */
export async function loadQuantizedEmbedder(allowDownload = false): Promise<VectorFn> {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.allowRemoteModels = allowDownload;
  const spec = quantizedLoad();
  const extractor = await pipeline(spec.task, spec.model, { dtype: MODEL_DTYPE });
  return async (text) => {
    const output = await extractor(text, { pooling: "mean", normalize: true });
    return Array.from(output.data as ArrayLike<number>);
  };
}
