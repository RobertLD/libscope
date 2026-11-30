/**
 * Retrieval evaluation: run queries whose relevant documents are known against the index and
 * report recall@k and MRR, so a change (embedding model, reranker) can be measured.
 */
import type Database from "better-sqlite3";
import { ValidationError } from "../errors.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import type { Reranker } from "../providers/reranker.js";
import type { Confidence } from "./relevance.js";
import { searchDocuments, type DocumentStatusMode } from "./search.js";
import { mapSequential } from "../utils/async.js";

/** Chunks fetched per wanted document, so that k distinct documents are found. */
const OVERFETCH_FACTOR = 4;
const MIN_SEARCH_LIMIT = 20;

export interface EvalQuery {
  query: string;
  /** Relevant documents, each named by document ID, URL or title. */
  expected: string[];
}

export interface EvalQueryResult {
  query: string;
  /** The expected entries, trimmed and without duplicates. */
  expected: string[];
  /** Expected entries that name no document in the knowledge base. */
  unresolved: string[];
  /** Expected entries with a document in the top k. */
  found: string[];
  /** found / expected. */
  recall: number;
  /** 1 / rank of the first relevant document in the top k; 0 when there is none. */
  reciprocalRank: number;
  firstRelevantRank: number | null;
  confidence: Confidence;
  reranked: boolean;
  /** The top k documents, best first. */
  results: Array<{ rank: number; documentId: string; title: string; relevant: boolean }>;
}

export interface EvalReport {
  k: number;
  queryCount: number;
  /** Mean recall@k over the queries. */
  recall: number;
  /** Mean reciprocal rank over the queries. */
  mrr: number;
  /** Queries whose results were ordered by the reranker. */
  rerankedQueries: number;
  embedding: { provider: string; model?: string | undefined };
  queries: EvalQueryResult[];
}

export interface EvaluateOptions {
  /** Documents per query that count. */
  k: number;
  reranker?: Reranker | undefined;
  rerankTopN?: number | undefined;
  documentStatus?: DocumentStatusMode | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: { done: number; total: number }) => void) | undefined;
}

/** Resolves an expected entry to the IDs of the documents it names. */
type Resolver = (entry: string) => readonly string[];

function documentResolver(db: Database.Database): Resolver {
  const rows = db.prepare("SELECT id, url, title FROM documents").all() as Array<{
    id: string;
    url: string | null;
    title: string;
  }>;
  const ids = new Set(rows.map((r) => r.id));
  const byUrl = new Map<string, string[]>();
  const byTitle = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, id: string): void => {
    map.set(key, [...(map.get(key) ?? []), id]);
  };
  for (const row of rows) {
    if (row.url !== null) add(byUrl, row.url, row.id);
    add(byTitle, row.title.toLowerCase(), row.id);
  }
  return (entry) => {
    if (ids.has(entry)) return [entry];
    return byUrl.get(entry) ?? byTitle.get(entry.toLowerCase()) ?? [];
  };
}

/** `query` with its expected entries trimmed and de-duplicated. */
function normalizeQuery(query: EvalQuery): EvalQuery {
  const expected = [...new Set(query.expected.map((e) => e.trim()).filter((e) => e !== ""))];
  if (expected.length === 0) {
    throw new ValidationError(`Query "${query.query}" has no expected documents`);
  }
  return { query: query.query, expected };
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

async function evaluateQuery(
  db: Database.Database,
  provider: EmbeddingProvider,
  query: EvalQuery,
  resolve: Resolver,
  options: EvaluateOptions,
): Promise<EvalQueryResult> {
  const { expected } = query;
  const resolved = new Map(expected.map((entry) => [entry, resolve(entry)]));
  const relevant = new Set([...resolved.values()].flat());

  const response = await searchDocuments(db, provider, {
    query: query.query,
    limit: Math.max(options.k * OVERFETCH_FACTOR, MIN_SEARCH_LIMIT),
    maxChunksPerDocument: 1,
    analyticsEnabled: false,
    reranker: options.reranker,
    rerankTopN: options.rerankTopN,
    documentStatus: options.documentStatus,
  });
  const titles = new Map<string, string>();
  for (const hit of response.results) {
    if (titles.size === options.k) break;
    if (!titles.has(hit.documentId)) titles.set(hit.documentId, hit.title);
  }
  const results = [...titles].map(([documentId, title], i) => ({
    rank: i + 1,
    documentId,
    title,
    relevant: relevant.has(documentId),
  }));

  const found = expected.filter((entry) => resolved.get(entry)?.some((id) => titles.has(id)));
  const firstRelevantRank = results.find((r) => r.relevant)?.rank ?? null;
  return {
    query: query.query,
    expected,
    unresolved: expected.filter((entry) => resolved.get(entry)?.length === 0),
    found,
    recall: found.length / expected.length,
    reciprocalRank: firstRelevantRank === null ? 0 : 1 / firstRelevantRank,
    firstRelevantRank,
    confidence: response.confidence,
    reranked: response.reranked,
    results,
  };
}

/**
 * Search for each query and compare the top `k` documents with its expected documents.
 * Ranks are document ranks: a document counts once, at the rank of its best chunk.
 * Searches are not recorded in analytics and emit no events.
 */
export async function evaluateSearch(
  db: Database.Database,
  provider: EmbeddingProvider,
  queries: readonly EvalQuery[],
  options: EvaluateOptions,
): Promise<EvalReport> {
  const resolve = documentResolver(db);
  const normalized = queries.map(normalizeQuery);
  const results = await mapSequential(normalized, async (query, index) => {
    options.signal?.throwIfAborted();
    const result = await evaluateQuery(db, provider, query, resolve, options);
    options.onProgress?.({ done: index + 1, total: queries.length });
    return result;
  });
  return {
    k: options.k,
    queryCount: results.length,
    recall: mean(results.map((r) => r.recall)),
    mrr: mean(results.map((r) => r.reciprocalRank)),
    rerankedQueries: results.filter((r) => r.reranked).length,
    embedding: { provider: provider.name, model: provider.model },
    queries: results,
  };
}
