import { ConfigError, EmbeddingError } from "../errors.js";
import type { EmbeddingProvider } from "./embedding.js";
import { getLogger } from "../logger.js";
import { mapSequential } from "../utils/async.js";
import {
  MODEL_FILES,
  ensureModelFiles,
  loadOnnxModel,
  type LoadedModel,
  type ModelDownloadEvent,
} from "./model-files.js";

/** A model that the local provider can run. */
interface LocalModel {
  /** Model identifier, recorded with the vector index. */
  model: string;
  /** Hugging Face repository and pinned revision of the ONNX export. */
  repo: string;
  revision: string;
  /** The model's max_seq_length in sentence-transformers. Longer input is truncated. */
  maxTokens: number;
  /** How the token vectors become the vector of the text. */
  pooling: "mean" | "cls";
  dimensions: number;
}

/** The supported local models, keyed by their `embedding.model` name. */
export const LOCAL_MODELS: ReadonlyMap<string, LocalModel> = new Map([
  [
    "all-MiniLM-L6-v2",
    {
      model: "sentence-transformers/all-MiniLM-L6-v2",
      repo: "Xenova/all-MiniLM-L6-v2",
      revision: "751bff37182d3f1213fa05d7196b954e230abad9",
      maxTokens: 256,
      pooling: "mean",
      dimensions: 384,
    },
  ],
  [
    "bge-small-en-v1.5",
    {
      model: "BAAI/bge-small-en-v1.5",
      repo: "Xenova/bge-small-en-v1.5",
      revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
      maxTokens: 512,
      pooling: "cls",
      dimensions: 384,
    },
  ],
  [
    "bge-base-en-v1.5",
    {
      model: "BAAI/bge-base-en-v1.5",
      repo: "Xenova/bge-base-en-v1.5",
      revision: "4d6cd88e18e51a5e020c2c305726d76ada9c03cf",
      maxTokens: 512,
      pooling: "cls",
      dimensions: 768,
    },
  ],
]);

/** The key of LOCAL_MODELS used when `embedding.model` is not set. */
export const DEFAULT_LOCAL_MODEL = "all-MiniLM-L6-v2";

/**
 * Truncate token ids that start with [CLS] and end with [SEP] to `maxTokens`,
 * keeping the final [SEP] as sentence-transformers does.
 */
export function truncateTokenIds(ids: number[], maxTokens: number): number[] {
  if (ids.length <= maxTokens) return ids;
  return [...ids.slice(0, maxTokens - 1), ...ids.slice(-1)];
}

function scaleToUnitLength(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((acc, x) => acc + x * x, 0));
  return vector.map((x) => x / norm);
}

/** Mean of the token vectors (shape [tokens, dimensions], row-major), scaled to unit length. */
export function meanPoolNormalized(
  hidden: Float32Array,
  tokens: number,
  dimensions: number,
): number[] {
  const sum = new Array<number>(dimensions).fill(0);
  for (let t = 0; t < tokens; t++) {
    for (let d = 0; d < dimensions; d++) {
      sum[d]! += hidden[t * dimensions + d]!;
    }
  }
  return scaleToUnitLength(sum);
}

/** Vector of the first token, [CLS] (shape [tokens, dimensions], row-major), scaled to unit length. */
export function clsPoolNormalized(hidden: Float32Array, dimensions: number): number[] {
  return scaleToUnitLength(Array.from(hidden.subarray(0, dimensions)));
}

/**
 * Local embedding provider: one of LOCAL_MODELS run in-process on the ONNX Runtime
 * WebAssembly build, with truncation and pooling as in sentence-transformers.
 * Downloads the model on first use.
 */
export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly name = "local";
  readonly model: string;
  readonly dimensions: number;

  private readonly localModel: LocalModel;
  private loading: Promise<LoadedModel> | null = null;

  /** @throws ConfigError when `modelName` is not a key of LOCAL_MODELS. */
  constructor(modelName: string = DEFAULT_LOCAL_MODEL) {
    const localModel = LOCAL_MODELS.get(modelName);
    if (!localModel) {
      throw new ConfigError(
        `embedding.model "${modelName}" is not a model of the local provider. ` +
          `Supported models: ${[...LOCAL_MODELS.keys()].join(", ")}. ` +
          'Run "libscope config set embedding.model <model>" or ' +
          '"libscope config unset embedding.model". ' +
          "If LIBSCOPE_EMBEDDING_MODEL or a project .libscope.json sets it, change it there.",
      );
    }
    this.localModel = localModel;
    this.model = localModel.model;
    this.dimensions = localModel.dimensions;
  }

  /** Called while the model is downloaded (not when it is already cached), e.g. to show progress. */
  onDownloadProgress: ((event: ModelDownloadEvent) => void) | undefined;

  /** The loaded model, loading it on first call. A failed load is retried on the next call. */
  private load(): Promise<LoadedModel> {
    this.loading ??= this.loadModel().catch((err: unknown) => {
      this.loading = null;
      throw new EmbeddingError("Failed to load local embedding model", err);
    });
    return this.loading;
  }

  private async loadModel(): Promise<LoadedModel> {
    const log = getLogger();
    log.info(`Loading local embedding model (${this.model})...`);
    const modelDir = await ensureModelFiles(this.localModel, MODEL_FILES, this.onDownloadProgress);
    const loaded = await loadOnnxModel(modelDir);
    log.info("Local embedding model loaded successfully");
    return loaded;
  }

  async embed(text: string): Promise<number[]> {
    if (!text.trim()) {
      throw new EmbeddingError("Input text must not be empty");
    }
    const { tokenizer, session, Tensor } = await this.load();
    try {
      const ids = truncateTokenIds(tokenizer.encode(text).ids, this.localModel.maxTokens);
      const shape = [1, ids.length];
      const output = await session.run({
        input_ids: new Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
        attention_mask: new Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
        token_type_ids: new Tensor("int64", new BigInt64Array(ids.length), shape),
      });
      const hidden = output["last_hidden_state"]!.data as Float32Array;
      if (hidden.length !== ids.length * this.dimensions) {
        throw new EmbeddingError(
          `Expected embedding dimension ${this.dimensions}, got ${hidden.length / ids.length}`,
        );
      }
      switch (this.localModel.pooling) {
        case "mean":
          return meanPoolNormalized(hidden, ids.length, this.dimensions);
        case "cls":
          return clsPoolNormalized(hidden, this.dimensions);
      }
    } catch (err) {
      throw new EmbeddingError(`Failed to generate embedding: ${String(err)}`, err);
    }
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      throw new EmbeddingError("Input texts array must not be empty");
    }
    for (const t of texts) {
      if (!t.trim()) {
        throw new EmbeddingError("Input text must not be empty");
      }
    }
    // Process sequentially to avoid memory issues with local model
    return await mapSequential(texts, (text) => this.embed(text));
  }
}
