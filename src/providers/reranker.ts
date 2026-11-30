import type { LibScopeConfig } from "../config.js";
import { RerankerError } from "../errors.js";
import { getLogger } from "../logger.js";
import { mapSequential } from "../utils/async.js";
import {
  MODEL_FILES,
  ensureModelFiles,
  loadOnnxModel,
  type LoadedModel,
  type ModelDownloadEvent,
} from "./model-files.js";

/** Scores how well each passage answers a query, reading the two together. */
export interface Reranker {
  readonly name: string;
  readonly model: string;
  /** One probability (0-1) per passage, in input order. @throws RerankerError */
  score(query: string, passages: readonly string[]): Promise<number[]>;
}

/** The cross-encoder of the local reranker: Hugging Face repository and pinned revision. */
export const RERANKER_MODEL = {
  model: "cross-encoder/ms-marco-MiniLM-L6-v2",
  repo: "cross-encoder/ms-marco-MiniLM-L6-v2",
  revision: "233902d25c440f23af6f7d6e94d2946bac0bee0a",
  maxTokens: 512,
  maxQueryTokens: 64,
} as const;

/** Default of `search.rerankTopN`: how many top results the reranker scores. */
export const DEFAULT_RERANK_TOP_N = 20;

const REMEDY =
  'Run "libscope config set search.reranker none" to turn the reranker off, ' +
  "or search with rerank: false (CLI: --no-rerank).";

/**
 * Token ids and segment ids of a (query, passage) pair: `[CLS] query [SEP] passage [SEP]`.
 * `queryIds` starts with [CLS] and ends with [SEP]; `passageIds` has no special tokens.
 * The query is cut to `maxQueryTokens` and the passage to what is left of `maxTokens`.
 */
export function buildPairInput(
  queryIds: number[],
  passageIds: number[],
  maxTokens: number,
  maxQueryTokens: number,
): { ids: number[]; typeIds: number[] } {
  const sep = queryIds.at(-1);
  if (sep === undefined || queryIds.length < 2) {
    throw new RerankerError("The query has no [CLS] and [SEP] tokens");
  }
  const query =
    queryIds.length > maxQueryTokens ? [...queryIds.slice(0, maxQueryTokens - 1), sep] : queryIds;
  const passage = passageIds.slice(0, Math.max(0, maxTokens - query.length - 1));
  const ids = [...query, ...passage, sep];
  const typeIds = ids.map((_, i) => (i < query.length ? 0 : 1));
  return { ids, typeIds };
}

export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/**
 * Local reranker: RERANKER_MODEL run in-process on the ONNX Runtime WebAssembly build.
 * Downloads the model on first use.
 */
export class LocalReranker implements Reranker {
  readonly name = "local";
  readonly model = RERANKER_MODEL.model;

  private loading: Promise<LoadedModel> | null = null;

  /** Called while the model is downloaded (not when it is already cached), e.g. to show progress. */
  onDownloadProgress: ((event: ModelDownloadEvent) => void) | undefined;

  /** The loaded model, loading it on first call. A failed load is retried on the next call. */
  private load(): Promise<LoadedModel> {
    this.loading ??= this.loadModel().catch((err: unknown) => {
      this.loading = null;
      throw new RerankerError(`Failed to load the reranker model ${this.model}. ${REMEDY}`, err);
    });
    return this.loading;
  }

  private async loadModel(): Promise<LoadedModel> {
    const log = getLogger();
    log.info(`Loading reranker model (${this.model})...`);
    const modelDir = await ensureModelFiles(RERANKER_MODEL, MODEL_FILES, this.onDownloadProgress);
    const loaded = await loadOnnxModel(modelDir);
    log.info("Reranker model loaded successfully");
    return loaded;
  }

  async score(query: string, passages: readonly string[]): Promise<number[]> {
    if (passages.length === 0) return [];
    if (!query.trim()) {
      throw new RerankerError("The query to rerank for must not be empty");
    }
    const { tokenizer, session, Tensor } = await this.load();
    const queryIds = tokenizer.encode(query).ids;
    return await mapSequential(passages, async (passage) => {
      if (!passage.trim()) return 0;
      const { ids, typeIds } = buildPairInput(
        queryIds,
        tokenizer.encode(passage, { add_special_tokens: false }).ids,
        RERANKER_MODEL.maxTokens,
        RERANKER_MODEL.maxQueryTokens,
      );
      const shape = [1, ids.length];
      let logit: unknown;
      try {
        const output = await session.run({
          input_ids: new Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
          attention_mask: new Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
          token_type_ids: new Tensor("int64", BigInt64Array.from(typeIds, BigInt), shape),
        });
        logit = (output["logits"]?.data as Float32Array | undefined)?.[0];
      } catch (err) {
        throw new RerankerError(`Reranking failed: ${String(err)}. ${REMEDY}`, err);
      }
      if (typeof logit !== "number" || !Number.isFinite(logit)) {
        throw new RerankerError(`The reranker returned no finite score. ${REMEDY}`);
      }
      return sigmoid(logit);
    });
  }
}

/** The reranker selected by `search.reranker`, or undefined when it is "none" or unset. */
export function createReranker(config: LibScopeConfig): Reranker | undefined {
  switch (config.search?.reranker) {
    case "local":
      return new LocalReranker();
    case "none":
    case undefined:
      return undefined;
  }
}
