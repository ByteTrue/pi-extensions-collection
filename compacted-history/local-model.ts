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

export type VectorFn = (text: string) => Promise<readonly number[]>;

export interface DeferredEmbedder {
  embed(text: string): readonly number[] | undefined;
  /** Start loading once. Does not wait, and a second call does not load again. */
  ensure(): void;
  ready(): boolean;
  settled(): Promise<void>;
  /** Embeds with the model prefix. A query vector is not readable back through `embed`, so it cannot be stored as a passage. Undefined while loading. */
  store(text: string, kind: "query" | "passage"): Promise<readonly number[] | undefined>;
}

export function createDeferredEmbedder(load: () => Promise<VectorFn>): DeferredEmbedder {
  let embedFn: VectorFn | undefined;
  let pending: Promise<void> | undefined;
  const cache = new Map<string, readonly number[]>();
  return {
    embed() {
      return undefined;
    },
    ready() {
      return embedFn !== undefined;
    },
    ensure() {
      if (pending) return;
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
export async function loadQuantizedEmbedder(): Promise<VectorFn> {
  const { pipeline } = await import("@huggingface/transformers");
  const spec = quantizedLoad();
  const extractor = await pipeline(spec.task, spec.model, { dtype: MODEL_DTYPE });
  return async (text) => {
    const output = await extractor(text, { pooling: "mean", normalize: true });
    return Array.from(output.data as ArrayLike<number>);
  };
}
