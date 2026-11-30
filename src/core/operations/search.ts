import type Database from "better-sqlite3";
import { z } from "zod";
import { ValidationError } from "../../errors.js";
import { evaluateSearch, type EvalReport } from "../evaluation.js";
import { answer, type RagOptions } from "../rag.js";
import type { Confidence } from "../relevance.js";
import {
  DOCUMENT_STATUS_MODES,
  SEARCH_DETAILS,
  firstChunkId,
  getRelatedChunks,
  searchDocuments,
  type SearchResult,
} from "../search.js";
import { excerptResults } from "../snippets.js";
import { topicForFilter } from "./documents.js";
import * as s from "./schemas.js";
import { defineOperation, type ListResult, type OperationContext } from "./types.js";

const minRating = z.number().min(1).max(5).optional().describe("Minimum average rating");

const documentStatus = z
  .enum(DOCUMENT_STATUS_MODES)
  .default("default")
  .describe(
    "default: documents marked wrong are left out and superseded ones rank lower; " +
      "any: status is ignored",
  );

/** `rerank: true` asks for a reranker, so one must be configured. */
function assertRerankerFor(ctx: OperationContext, rerank: boolean | undefined): void {
  if (rerank === true && ctx.reranker === undefined) {
    throw new ValidationError(
      'rerank: true needs a reranker. Run "libscope config set search.reranker local"',
    );
  }
}

/** Chunk to start a "related" search from: `ref` as a chunk ID, else a document's first chunk. */
function relatedSeedChunk(db: Database.Database, ref: string): string {
  if (db.prepare("SELECT 1 FROM chunks WHERE id = ?").get(ref)) return ref;
  return firstChunkId(db, ref);
}

interface SearchFilters {
  version?: string | undefined;
  sourceType?: string | undefined;
  minRating?: number | undefined;
}

/** Filters getRelatedChunks does not apply in SQL. */
function matchesFilters(r: SearchResult, f: SearchFilters): boolean {
  if (f.version !== undefined && r.version !== f.version) return false;
  if (f.sourceType !== undefined && r.sourceType !== f.sourceType) return false;
  return f.minRating === undefined || (r.avgRating ?? 0) >= f.minRating;
}

/** A page of search hits. `confidence` and `reranked` are set for query searches only. */
export interface SearchPage extends ListResult<SearchResult> {
  /** The best relevance level on this page; "none" when nothing on it matches the query. */
  confidence?: Confidence | undefined;
  /** True when at least one hit on this page was scored by the reranker. */
  reranked?: boolean | undefined;
}

export const searchOperation = defineOperation({
  name: "search",
  group: "search",
  summary:
    "Search the knowledge base by meaning and keywords, or find content related to a document or chunk",
  input: z.object({
    query: z.string().min(1).max(10_000).optional().describe("What to search for"),
    relatedTo: z
      .string()
      .min(1)
      .optional()
      .describe("Document or chunk ID: return similar content instead of running a query"),
    ...s.documentFilters,
    minRating,
    limit: s.limit(10, 100),
    offset: s.offset,
    maxChunksPerDocument: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("At most this many chunks per document (default: no limit)"),
    contextChunks: z
      .number()
      .int()
      .min(0)
      .max(2)
      .default(0)
      .describe("Neighbouring chunks to include before and after each result"),
    diversity: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Query search: MMR reranking, 0 = relevance only (default), 1 = most diverse. " +
          "No effect when the configured reranker runs",
      ),
    documentStatus,
    rerank: z
      .boolean()
      .optional()
      .describe(
        "false: skip the configured reranker for this search. " +
          "Queries with fewer than 3 search terms are never reranked",
      ),
    detail: z
      .enum(SEARCH_DETAILS)
      .default("full")
      .describe("snippet: a short excerpt around the match; full: the whole chunk"),
  }),
  annotations: { readOnly: true },
  http: { method: "GET", path: "/search" },
  validate(ctx, input): void {
    if (input.rerank === true && input.relatedTo !== undefined) {
      throw new ValidationError("rerank applies to a query search, not to relatedTo");
    }
    assertRerankerFor(ctx, input.rerank);
  },
  async handler(ctx, input): Promise<SearchPage> {
    if ((input.query === undefined) === (input.relatedTo === undefined)) {
      throw new ValidationError("Give either query or relatedTo");
    }
    const topic = topicForFilter(ctx, input.topic);
    if (input.relatedTo !== undefined) {
      const related = getRelatedChunks(ctx.db, {
        chunkId: relatedSeedChunk(ctx.db, input.relatedTo),
        limit: input.offset + input.limit,
        ...(topic === undefined ? {} : { topic }),
        ...(input.library === undefined ? {} : { library: input.library }),
        ...(input.tags === undefined ? {} : { tags: input.tags }),
        documentStatus: input.documentStatus,
      });
      const matches = related.chunks.filter((r) => matchesFilters(r, input));
      const items = matches.slice(input.offset, input.offset + input.limit);
      return {
        items: input.detail === "snippet" ? excerptResults(ctx.db, items, []) : items,
        total: matches.length,
        limit: input.limit,
        offset: input.offset,
      };
    }
    const response = await searchDocuments(ctx.db, ctx.provider, {
      query: input.query ?? "",
      topic,
      library: input.library,
      version: input.version,
      source: input.sourceType,
      tags: input.tags,
      minRating: input.minRating,
      limit: input.limit,
      offset: input.offset,
      maxChunksPerDocument: input.maxChunksPerDocument,
      contextChunks: input.contextChunks,
      diversity: input.diversity,
      documentStatus: input.documentStatus,
      reranker: input.rerank === false ? undefined : ctx.reranker,
      rerankTopN: ctx.config.search?.rerankTopN,
      detail: input.detail,
    });
    return {
      items: response.results,
      total: response.totalCount,
      limit: input.limit,
      offset: input.offset,
      confidence: response.confidence,
      reranked: response.reranked,
    };
  },
});

const askInput = z.object({
  question: z.string().min(1).max(10_000).describe("The question"),
  ...s.documentFilters,
  minRating,
  topK: z.number().int().min(1).max(20).default(5).describe("Chunks to retrieve as context"),
  systemPrompt: z
    .string()
    .min(1)
    .max(10_000)
    .optional()
    .describe("System prompt for the LLM (default: answer from the context and cite titles)"),
});

/** RAG options for a parsed `ask` input (topic names resolved). Shared with streaming ask. */
export function toRagOptions(ctx: OperationContext, input: z.output<typeof askInput>): RagOptions {
  return {
    question: input.question,
    topK: input.topK,
    topic: topicForFilter(ctx, input.topic),
    library: input.library,
    version: input.version,
    sourceType: input.sourceType,
    tags: input.tags,
    minRating: input.minRating,
    systemPrompt: input.systemPrompt,
    reranker: ctx.reranker,
    rerankTopN: ctx.config.search?.rerankTopN,
  };
}

export const askOperation = defineOperation({
  name: "ask",
  group: "search",
  summary:
    "Answer a question from the knowledge base with an LLM, or (passthrough) return the context to answer from",
  input: askInput,
  annotations: { readOnly: true },
  http: { method: "POST", path: "/ask" },
  handler: (ctx: OperationContext, input) =>
    answer(
      ctx.db,
      ctx.provider,
      { passthrough: ctx.isPassthrough(), llm: ctx.isPassthrough() ? null : ctx.getLlm() },
      toRagOptions(ctx, input),
    ),
});

export const evaluateSearchOperation = defineOperation({
  name: "evaluate-search",
  group: "search",
  summary:
    "Run queries with known expected documents against the index and report recall@k and MRR",
  input: z.object({
    queries: z
      .array(
        z.object({
          query: z.string().min(1).max(10_000).describe("What to search for"),
          expected: z
            .array(z.string().min(1))
            .min(1)
            .max(100)
            .describe("The relevant documents, each by document ID, URL or title"),
        }),
      )
      .min(1)
      .max(1000)
      .describe("Queries to run, each with the documents a good search returns"),
    k: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(5)
      .describe("Documents per query that count: recall@k and MRR look at the top k"),
    rerank: z
      .boolean()
      .optional()
      .describe(
        "false: skip the configured reranker. " +
          "Queries with fewer than 3 search terms are never reranked",
      ),
    documentStatus,
  }),
  annotations: { readOnly: true, longRunning: true },
  http: { method: "POST", path: "/search/evaluate" },
  validate(ctx, input): void {
    assertRerankerFor(ctx, input.rerank);
  },
  handler: (ctx, input): Promise<EvalReport> =>
    evaluateSearch(ctx.db, ctx.provider, input.queries, {
      k: input.k,
      reranker: input.rerank === false ? undefined : ctx.reranker,
      rerankTopN: ctx.config.search?.rerankTopN,
      documentStatus: input.documentStatus,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
    }),
});

export const searchOperations = [searchOperation, askOperation, evaluateSearchOperation] as const;
