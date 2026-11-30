import type Database from "better-sqlite3";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { z } from "zod";
import { withCorrelationId, createChildLogger } from "../logger.js";
import { validateCountRow } from "../utils/db-validation.js";
import { validateRow, validateRows } from "../db/validate.js";
import { REBUILD_VECTOR_INDEX_HINT, isVectorDimensionError } from "../db/index-meta.js";
import { logSearch, recordSearchQuery } from "./analytics.js";
import { emitEvent } from "./events.js";
import { STOPWORDS } from "./stopwords.js";
import { performance } from "node:perf_hooks";
import { ChunkNotFoundError, DocumentNotFoundError, RerankerError } from "../errors.js";
import { DEFAULT_RERANK_TOP_N, type Reranker } from "../providers/reranker.js";
import { DOCUMENT_STATUSES, type DocumentStatus } from "./documents.js";
import { quoteFtsWord, sanitizeFtsWord } from "./fts-query.js";
import { buildTagFilter } from "./tag-filter.js";
import { buildEmbeddingText } from "./indexing.js";
import {
  RERANK_MIN_TERMS,
  computeRelevance,
  pageConfidence,
  queryTerms,
  rerankLevel,
  type Confidence,
  type Relevance,
  type RelevanceLevel,
} from "./relevance.js";
import { excerptResults } from "./snippets.js";

/** Errors that indicate the vector table is missing or unusable – safe to fall back from. */
const VECTOR_TABLE_MISSING_PATTERNS = [
  "no such table: chunk_embeddings",
  "no such module: vec",
  "no such column: distance",
];

function isVectorTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return VECTOR_TABLE_MISSING_PATTERNS.some((p) => msg.includes(p));
}

/** Escape LIKE special characters so user input is treated literally. */
export function escapeLikePattern(input: string): string {
  // prettier-ignore
  return input
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("%", String.raw`\%`)
    .replaceAll("_", String.raw`\_`)
    .replaceAll("[", String.raw`\[`);
}

export interface SearchOptions {
  query: string;
  topic?: string | undefined;
  library?: string | undefined;
  version?: string | undefined;
  minRating?: number | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  source?: string | undefined;
  tags?: string[] | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  maxChunksPerDocument?: number | undefined;
  contextChunks?: number | undefined;
  /** false: record no search analytics and emit no `search.executed` event (default true). */
  analyticsEnabled?: boolean | undefined;
  /** MMR diversity factor 0–1. 0 = pure relevance, 1 = maximum diversity. Not applied to a reranked search. */
  diversity?: number | undefined;
  /** How document status affects the search (default "default"). */
  documentStatus?: DocumentStatusMode | undefined;
  /** Rerank the top results of a query with at least RERANK_MIN_TERMS terms. */
  reranker?: Reranker | undefined;
  /** How many top results the reranker scores (default DEFAULT_RERANK_TOP_N). */
  rerankTopN?: number | undefined;
  /** How much of each hit's chunk to return (default "full"). Context chunks are always whole. */
  detail?: SearchDetail | undefined;
}

/** "snippet": a short excerpt around the match; "full": the whole chunk. */
export const SEARCH_DETAILS = ["snippet", "full"] as const;
export type SearchDetail = (typeof SEARCH_DETAILS)[number];

/**
 * "default": documents marked wrong are left out and superseded ones rank lower;
 * "any": status is ignored.
 */
export const DOCUMENT_STATUS_MODES = ["default", "any"] as const;
export type DocumentStatusMode = (typeof DOCUMENT_STATUS_MODES)[number];

/** Score multiplier of a hit in a superseded document. */
export const SUPERSEDED_PENALTY = 0.5;

/** Ranked hits and the number of candidates they were taken from. */
interface Candidates {
  results: SearchResult[];
  totalCount: number;
}

export interface SearchResponse extends Candidates {
  /** The best relevance level on this page; "none" when nothing on it matches the query. */
  confidence: Confidence;
  /** True when at least one hit on this page was scored by the reranker. */
  reranked: boolean;
}

export type SearchMethod = "vector" | "fts5" | "keyword" | "hybrid";

export interface ScoreExplanation {
  method: SearchMethod;
  rawScore: number;
  boostFactors: string[];
  details: string;
}

export interface ContextChunk {
  chunkId: string;
  content: string;
  chunkIndex: number;
}

/** Where a search hit comes from, in a form that can be quoted to a reader. */
export interface Citation {
  title: string;
  /** Headings above the chunk, outermost first. Empty when the chunk has none recorded. */
  headingPath: string[];
  /** 1-based page the chunk starts on, or null when the document has no page numbers. */
  page: number | null;
  /** Page the chunk ends on (equal to `page` for one page), or null with `page`. */
  pageEnd: number | null;
  /** The document URL or path, with `#page=<page>` when the page is known. */
  source: string | null;
  /** Title, heading path and pages as one line, e.g. `Guide > Setup, pp. 3-4`. */
  label: string;
}

export interface SearchResult {
  documentId: string;
  chunkId: string;
  title: string;
  /** The chunk text, or an excerpt of it when `content.length < contentLength`. */
  content: string;
  /** Length of the whole chunk. */
  contentLength: number;
  sourceType: string;
  library: string | null;
  version: string | null;
  topicId: string | null;
  url: string | null;
  /** The hybrid ranking score. The reranker changes the order of hits, never this value. */
  score: number;
  avgRating: number | null;
  scoreExplanation: ScoreExplanation;
  citation: Citation;
  status: DocumentStatus;
  /** ID of the document that replaces this hit's document, when it is superseded. */
  supersededBy: string | null;
  verifiedAt: string | null;
  /** Present on query search hits; absent on related-content hits. */
  relevance?: Relevance | undefined;
  contextBefore?: ContextChunk[] | undefined;
  contextAfter?: ContextChunk[] | undefined;
}

export interface RelatedChunksOptions {
  chunkId: string;
  limit?: number; // default 10
  excludeDocumentId?: string; // exclude the source document (default: auto-detected from chunkId)
  topic?: string;
  library?: string;
  tags?: string[];
  minScore?: number; // default 0.0
  includeLinkedDocuments?: boolean; // blend in explicit document_links (default false)
  documentStatus?: DocumentStatusMode; // "any" keeps documents marked wrong (default "default")
}

export interface RelatedChunksResult {
  chunks: SearchResult[];
  sourceChunk: {
    id: string;
    documentId: string;
    content: string;
    chunkIndex: number;
  };
}

// ---------------------------------------------------------------------------
// Title boost multiplier: chunks whose document title contains any query word
// receive this multiplicative boost to their final score.
// ---------------------------------------------------------------------------
const TITLE_BOOST_MULTIPLIER = 1.5;

/**
 * Check whether any query word appears in the document title (case-insensitive).
 */
function titleMatchesQuery(title: string, query: string): boolean {
  const words = query.split(/\s+/).filter((w) => w.length > 0);
  const lowerTitle = title.toLowerCase();
  return words.some((w) => lowerTitle.includes(w.toLowerCase()));
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion (RRF)
// ---------------------------------------------------------------------------
/** Constant k for RRF scoring – standard value from the literature. */
const RRF_K = 60;

interface RankedItem {
  result: SearchResult;
  /** Ranks across contributing lists (1-indexed). */
  ranks: number[];
}

/** Add ranked results from a single list into the RRF accumulator map. */
function addRankedList(
  list: SearchResult[],
  map: Map<string, RankedItem>,
  preferVector: boolean,
): void {
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (r === undefined) continue;
    const existing = map.get(r.chunkId);
    if (!existing) {
      map.set(r.chunkId, { result: r, ranks: [i + 1] });
      continue;
    }
    existing.ranks.push(i + 1);
    // Prefer result with richer explanation (vector > fts5 > keyword)
    if (
      preferVector &&
      r.scoreExplanation.method === "vector" &&
      existing.result.scoreExplanation.method !== "vector"
    ) {
      existing.result = r;
    }
  }
}

/** Compute final RRF scores from the accumulated rank map. */
function computeRrfScores(map: Map<string, RankedItem>): SearchResult[] {
  const fused: Array<{ result: SearchResult; score: number }> = [];
  for (const item of map.values()) {
    let rrfScore = 0;
    for (const rank of item.ranks) {
      rrfScore += 1 / (RRF_K + rank);
    }
    const boostFactors = [...item.result.scoreExplanation.boostFactors];
    fused.push({
      result: {
        ...item.result,
        score: rrfScore,
        scoreExplanation: {
          method: "hybrid",
          rawScore: rrfScore,
          boostFactors,
          details: `Hybrid RRF: ranks=[${item.ranks.join(",")}], score=${rrfScore.toFixed(6)}`,
        },
      },
      score: rrfScore,
    });
  }
  fused.sort((a, b) => b.score - a.score);
  return fused.map((f) => f.result);
}

/**
 * Merge two ranked result lists via Reciprocal Rank Fusion.
 * Returns results sorted by fused score in descending order.
 */
function reciprocalRankFusion(listA: SearchResult[], listB: SearchResult[]): SearchResult[] {
  const map = new Map<string, RankedItem>();
  addRankedList(listA, map, false);
  addRankedList(listB, map, true);
  return computeRrfScores(map);
}

const ContextCurrentRowSchema = z.object({ chunk_index: z.number() }).optional();
const ContextChunkRowSchema = z.object({
  id: z.string(),
  content: z.string(),
  chunk_index: z.number(),
});

/** Fetch neighboring chunks for a given chunk within its document. */
function fetchContextChunks(
  db: Database.Database,
  chunkId: string,
  documentId: string,
  contextSize: number,
): { before: ContextChunk[]; after: ContextChunk[] } {
  const currentRow = validateRow(
    ContextCurrentRowSchema,
    db
      .prepare(`SELECT chunk_index FROM chunks WHERE id = ? AND document_id = ?`)
      .get(chunkId, documentId),
    "fetchContextChunks.currentRow",
  );

  if (!currentRow) return { before: [], after: [] };

  const idx = currentRow.chunk_index;

  const beforeRows = validateRows(
    ContextChunkRowSchema,
    db
      .prepare(
        `SELECT id, content, chunk_index FROM chunks
       WHERE document_id = ? AND chunk_index >= ? AND chunk_index < ?
       ORDER BY chunk_index ASC`,
      )
      .all(documentId, Math.max(0, idx - contextSize), idx),
    "fetchContextChunks.beforeRows",
  );

  const afterRows = validateRows(
    ContextChunkRowSchema,
    db
      .prepare(
        `SELECT id, content, chunk_index FROM chunks
       WHERE document_id = ? AND chunk_index > ? AND chunk_index <= ?
       ORDER BY chunk_index ASC`,
      )
      .all(documentId, idx, idx + contextSize),
    "fetchContextChunks.afterRows",
  );

  return {
    before: beforeRows.map((r) => ({
      chunkId: r.id,
      content: r.content,
      chunkIndex: r.chunk_index,
    })),
    after: afterRows.map((r) => ({ chunkId: r.id, content: r.content, chunkIndex: r.chunk_index })),
  };
}

/** Attach context chunks to search results when requested. */
function attachContext(
  db: Database.Database,
  results: SearchResult[],
  contextSize: number,
): SearchResult[] {
  if (contextSize <= 0) return results;
  const capped = Math.min(contextSize, 2);

  return results.map((r) => {
    const { before, after } = fetchContextChunks(db, r.chunkId, r.documentId, capped);
    return { ...r, contextBefore: before, contextAfter: after };
  });
}

/** Apply title boost to search results whose document title matches the query. */
function applyTitleBoost(results: SearchResult[], query: string): SearchResult[] {
  return results.map((r) => {
    if (titleMatchesQuery(r.title, query)) {
      const boosted = r.score * TITLE_BOOST_MULTIPLIER;
      return {
        ...r,
        score: boosted,
        scoreExplanation: {
          ...r.scoreExplanation,
          boostFactors: [
            ...r.scoreExplanation.boostFactors,
            `title_match:x${TITLE_BOOST_MULTIPLIER}`,
          ],
          details: r.scoreExplanation.details + ` (title boost x${TITLE_BOOST_MULTIPLIER})`,
        },
      };
    }
    return r;
  });
}

/** Compute the maximum similarity between a candidate and the already-selected set. */
function maxSimilarityToSelected(candidate: SearchResult, selected: SearchResult[]): number {
  let maxSim = 0;
  for (const sel of selected) {
    const sim = 1 - Math.abs(candidate.score - sel.score);
    if (sim > maxSim) maxSim = sim;
  }
  return maxSim;
}

/** Find the index of the candidate with the best MMR score. */
function findBestMMRCandidate(
  remaining: SearchResult[],
  selected: SearchResult[],
  lambda: number,
): number {
  let bestIdx = 0;
  let bestMmrScore = -Infinity;

  for (let i = 0; i < remaining.length; i++) {
    const candidate = remaining[i];
    if (candidate === undefined) continue;
    const maxSim = maxSimilarityToSelected(candidate, selected);
    const mmrScore = lambda * candidate.score - (1 - lambda) * maxSim;
    if (mmrScore > bestMmrScore) {
      bestMmrScore = mmrScore;
      bestIdx = i;
    }
  }

  return bestIdx;
}

/**
 * Rerank results using Maximal Marginal Relevance for diversity.
 * @param results - Pre-sorted results (highest score first)
 * @param diversity - 0–1 where 1 = maximum diversity
 */
function applyMMR(results: SearchResult[], diversity: number): SearchResult[] {
  if (results.length <= 1) return results;
  const lambda = 1 - Math.max(0, Math.min(diversity, 1));
  const selected: SearchResult[] = [];
  const remaining = [...results];

  const first = remaining.shift();
  if (!first) return selected;
  selected.push(first);

  while (remaining.length > 0) {
    const bestIdx = findBestMMRCandidate(remaining, selected, lambda);
    const picked = remaining.splice(bestIdx, 1)[0];
    if (picked === undefined) break;
    selected.push(picked);
  }

  return selected;
}

/** Deduplicate results by document, keeping at most N chunks per document. */
function deduplicateByDocument(results: SearchResult[], maxPerDoc: number): SearchResult[] {
  const countByDoc = new Map<string, number>();
  return results.filter((r) => {
    const count = countByDoc.get(r.documentId) ?? 0;
    if (count >= maxPerDoc) return false;
    countByDoc.set(r.documentId, count + 1);
    return true;
  });
}

/** Append standard filter clauses and params to a SQL query. */
function appendFilters(
  sql: string,
  params: unknown[],
  options: SearchOptions,
  docAlias: string,
): string {
  if (options.library) {
    sql += ` AND ${docAlias}.library = ?`;
    params.push(options.library);
  }
  if (options.topic) {
    sql += ` AND ${docAlias}.topic_id = ?`;
    params.push(options.topic);
  }
  if (options.version) {
    sql += ` AND ${docAlias}.version = ?`;
    params.push(options.version);
  }
  if (options.minRating !== undefined) {
    sql += " AND avg_r.avg_rating >= ?";
    params.push(options.minRating);
  }
  if (options.dateFrom) {
    sql += ` AND ${docAlias}.created_at >= ?`;
    params.push(options.dateFrom);
  }
  if (options.dateTo) {
    sql += ` AND ${docAlias}.created_at <= ?`;
    params.push(options.dateTo);
  }
  if (options.source) {
    sql += ` AND ${docAlias}.source_type = ?`;
    params.push(options.source);
  }
  if (options.documentStatus !== "any") {
    sql += ` AND ${docAlias}.status != 'wrong'`;
  }

  const tagFilter = buildTagFilter(options.tags, docAlias);
  sql += tagFilter.clause;
  params.push(...tagFilter.params);

  return sql;
}

/**
 * Lazy totalCount: skip the expensive COUNT query when we can infer the total
 * from the result set (offset === 0 and fewer results than the limit).
 * Always returns a non-negative count.
 */
function lazyCount(
  db: Database.Database,
  baseSql: string,
  baseParams: unknown[],
  offset: number,
  resultLen: number,
  limit: number,
  label: string,
): number {
  // If offset is 0 and we got fewer results than the limit, we know the total
  if (offset === 0 && resultLen < limit) {
    return resultLen;
  }
  return validateCountRow(
    db.prepare(`SELECT COUNT(*) AS cnt FROM (${baseSql})`).get(...baseParams),
    label,
  );
}

/** `score` lowered by SUPERSEDED_PENALTY; a negative vector similarity moves further down. */
function supersededScore(score: number): number {
  if (score >= 0) return score * SUPERSEDED_PENALTY;
  return score / SUPERSEDED_PENALTY;
}

/** True when a hit is in a superseded document and status is not ignored. */
function isPenalized(result: SearchResult, options: SearchOptions): boolean {
  return result.status === "superseded" && options.documentStatus !== "any";
}

/** Title boost, sort by score, then the penalty for superseded documents. */
function rankResults(results: SearchResult[], options: SearchOptions): SearchResult[] {
  const boosted = applyTitleBoost(results, options.query);
  boosted.sort((a, b) => b.score - a.score);
  if (!boosted.some((r) => isPenalized(r, options))) return boosted;
  const penalized = boosted.map((r) => {
    if (!isPenalized(r, options)) return r;
    return {
      ...r,
      score: supersededScore(r.score),
      scoreExplanation: {
        ...r.scoreExplanation,
        boostFactors: [...r.scoreExplanation.boostFactors, `superseded:x${SUPERSEDED_PENALTY}`],
      },
    };
  });
  return penalized.sort((a, b) => b.score - a.score);
}

function capPerDocument(results: SearchResult[], options: SearchOptions): SearchResult[] {
  if (options.maxChunksPerDocument === undefined || options.maxChunksPerDocument <= 0) {
    return results;
  }
  return deduplicateByDocument(results, options.maxChunksPerDocument);
}

const RERANK_BUCKETS: readonly RelevanceLevel[] = ["high", "medium", "low"];

/**
 * Score the hits at ranks below `rerankTopN` with the reranker and order them by bucket:
 * high, then medium (each by probability), then low in the order they came in. Hits after
 * the pool keep their place. `firstRank` is the rank of `results[0]`.
 * The probability of each scored chunk is added to `rerankScores`.
 */
async function rerankTop(
  results: SearchResult[],
  options: SearchOptions,
  reranker: Reranker,
  firstRank: number,
  rerankScores: Map<string, number>,
): Promise<SearchResult[]> {
  const poolSize = Math.max(0, (options.rerankTopN ?? DEFAULT_RERANK_TOP_N) - firstRank);
  const pool = results.slice(0, poolSize);
  if (pool.length === 0) return results;
  const probabilities = await reranker.score(
    options.query,
    pool.map((r) => buildEmbeddingText(r.content, r)),
  );
  if (probabilities.length !== pool.length) {
    throw new RerankerError(
      `The reranker returned ${probabilities.length} scores for ${pool.length} passages`,
    );
  }
  const scored = pool.map((result, index) => {
    const probability = probabilities[index] ?? 0;
    rerankScores.set(result.chunkId, probability);
    const effective = isPenalized(result, options) ? supersededScore(probability) : probability;
    return {
      index,
      effective,
      bucket: RERANK_BUCKETS.indexOf(rerankLevel(effective)),
      result: {
        ...result,
        scoreExplanation: {
          ...result.scoreExplanation,
          boostFactors: [
            ...result.scoreExplanation.boostFactors,
            `rerank:${probability.toFixed(4)}`,
          ],
        },
      },
    };
  });
  const low = RERANK_BUCKETS.indexOf("low");
  scored.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.bucket === low || a.effective === b.effective) return a.index - b.index;
    return b.effective - a.effective;
  });
  return [...scored.map((s) => s.result), ...results.slice(pool.length)];
}

/**
 * Order ranked candidates for paging. A query of at least RERANK_MIN_TERMS terms with a
 * reranker: per-document cap, then rerankTop (MMR works on score differences and would undo
 * that order, so `diversity` is not applied). Otherwise: MMR, then the per-document cap.
 */
async function orderCandidates(
  results: SearchResult[],
  options: SearchOptions,
  firstRank: number,
  rerankScores: Map<string, number>,
): Promise<SearchResult[]> {
  const { reranker } = options;
  if (
    reranker !== undefined &&
    results.length > 0 &&
    queryTerms(options.query).length >= RERANK_MIN_TERMS
  ) {
    const capped = capPerDocument(results, options);
    return rerankTop(capped, options, reranker, firstRank, rerankScores);
  }
  const diversified =
    options.diversity !== undefined && options.diversity > 0
      ? applyMMR(results, options.diversity)
      : results;
  return capPerDocument(diversified, options);
}

/** Record search analytics if enabled. */
function recordAnalytics(
  db: Database.Database,
  options: SearchOptions,
  response: Candidates,
  method: SearchMethod,
  startTime: number,
  analyticsEnabled: boolean,
): void {
  if (!analyticsEnabled) return;
  logSearch(db, {
    query: options.query,
    searchMethod: method,
    resultCount: response.totalCount,
    latencyMs: performance.now() - startTime,
    documentIds: response.results.map((r) => r.documentId),
  });
  recordSearchQuery(db, {
    query: options.query,
    resultCount: response.results.length,
    topScore: response.results[0]?.score ?? null,
    searchType: method,
  });
}

/**
 * Finalize a page: attach ratings (if no min filter), citations, context chunks and
 * relevance, derive the page's confidence, then cut the content to excerpts when asked.
 */
function finalizeResponse(
  db: Database.Database,
  page: Candidates,
  options: SearchOptions,
  rerankScores: ReadonlyMap<string, number>,
  analyticsEnabled: boolean,
): SearchResponse {
  let results = page.results;
  if (options.minRating === undefined) {
    results = attachRatings(db, results);
  }
  results = attachCitations(db, results);
  if (options.contextChunks) {
    results = attachContext(db, results, options.contextChunks);
  }
  const relevance = computeRelevance(db, options.query, results, rerankScores);
  results = results.map((r) => ({ ...r, relevance: relevance.get(r.chunkId) }));
  if (options.detail === "snippet") {
    results = excerptResults(db, results, queryTerms(options.query));
  }
  if (analyticsEnabled) {
    emitEvent(db, "search.executed", {
      query: options.query,
      resultCount: page.totalCount,
      topicId: options.topic,
    });
  }
  return {
    results,
    totalCount: page.totalCount,
    confidence: pageConfidence([...relevance.values()]),
    reranked: results.some((r) => rerankScores.has(r.chunkId)),
  };
}

/**
 * Vector and FTS candidates to fetch for a page that ends at `pageEnd`: three times the page
 * end, and at least the reranker's pool when a reranker is set.
 */
function candidateLimitFor(options: SearchOptions, pageEnd: number): number {
  const overfetchFactor = 3;
  const maxCandidateLimit = 5000;
  const rerankPool =
    options.reranker === undefined ? 0 : (options.rerankTopN ?? DEFAULT_RERANK_TOP_N);
  return Math.min(Math.max(pageEnd * overfetchFactor, rerankPool), maxCandidateLimit);
}

/** Perform semantic search across indexed documents. */
export async function searchDocuments(
  db: Database.Database,
  provider: EmbeddingProvider,
  options: SearchOptions,
): Promise<SearchResponse> {
  const log = withCorrelationId({ operation: "searchDocuments" });
  const limit = Math.max(1, Math.min(options.limit ?? 10, 1000));
  const offset = Math.max(0, options.offset ?? 0);
  const analyticsEnabled = options.analyticsEnabled ?? true;
  const startTime = performance.now();
  const rerankScores = new Map<string, number>();

  log.info({ query: options.query, limit, offset }, "Searching documents");

  const queryEmbedding = await provider.embed(options.query);
  const vecBuffer = Buffer.from(new Float32Array(queryEmbedding).buffer);

  const candidateLimit = candidateLimitFor(options, offset + limit);

  let hybrid: { merged: SearchResult[]; totalCount: number; method: SearchMethod } | undefined;
  try {
    const vectorResults = vectorSearch(db, options, vecBuffer, candidateLimit);
    let ftsResults: SearchResult[] | null = null;
    let ftsTotalCount = 0;

    try {
      const ftsResponse = fts5Search(db, options, candidateLimit, 0);
      ftsResults = ftsResponse.results;
      ftsTotalCount = ftsResponse.totalCount;
    } catch {
      // FTS5 not available
    }

    const isHybrid = ftsResults !== null && ftsResults.length > 0;
    hybrid = {
      merged: isHybrid
        ? reciprocalRankFusion(vectorResults.results, ftsResults!)
        : vectorResults.results,
      totalCount: isHybrid
        ? Math.max(vectorResults.totalCount, ftsTotalCount)
        : vectorResults.totalCount,
      method: isHybrid ? "hybrid" : "vector",
    };
  } catch (err) {
    const dimensionMismatch = isVectorDimensionError(err);
    if (!dimensionMismatch && !isVectorTableError(err)) throw err;

    if (dimensionMismatch) {
      log.warn(
        { err },
        `Vector index does not match the embedding model, falling back to keyword search. ${REBUILD_VECTOR_INDEX_HINT}`,
      );
    } else {
      log.warn({ err }, "Vector table missing, falling back to keyword search");
    }
  }

  if (hybrid) {
    const processed = await orderCandidates(
      rankResults(hybrid.merged, options),
      options,
      0,
      rerankScores,
    );
    const page: Candidates = {
      totalCount: Math.max(processed.length, hybrid.totalCount),
      results: processed.slice(offset, offset + limit),
    };
    recordAnalytics(db, options, page, hybrid.method, startTime, analyticsEnabled);
    return finalizeResponse(db, page, options, rerankScores, analyticsEnabled);
  }

  const page = keywordSearch(db, options, limit, offset);
  page.results = await orderCandidates(
    rankResults(page.results, options),
    options,
    offset,
    rerankScores,
  );
  const method = page.results[0]?.scoreExplanation.method ?? "keyword";
  recordAnalytics(db, options, page, method, startTime, analyticsEnabled);
  return finalizeResponse(db, page, options, rerankScores, analyticsEnabled);
}

// ---------------------------------------------------------------------------
// Shared SQL fragments, row schemas and row -> SearchResult mapping
// ---------------------------------------------------------------------------

/** Document columns selected alongside every chunk search hit (alias `d`). */
const DOC_RESULT_COLUMNS = `d.title,
      d.source_type,
      d.library,
      d.version,
      d.topic_id,
      d.url,
      d.status,
      d.superseded_by,
      d.verified_at`;

/** Optional `avg_r.avg_rating` select column, present only when the rating join is used. */
function ratingColumn(needsRatingJoin: boolean): string {
  return needsRatingJoin ? ",\n      avg_r.avg_rating" : "";
}

/** Optional LEFT JOIN of per-document average ratings (alias `avg_r`, joined to `d`). */
function ratingJoin(needsRatingJoin: boolean): string {
  return needsRatingJoin
    ? `
    LEFT JOIN (
      SELECT document_id, AVG(rating) AS avg_rating
      FROM ratings
      GROUP BY document_id
    ) avg_r ON avg_r.document_id = d.id`
    : "";
}

const BaseResultRowSchema = z.object({
  chunk_id: z.string(),
  document_id: z.string(),
  chunk_content: z.string(),
  title: z.string(),
  source_type: z.string(),
  library: z.string().nullable(),
  version: z.string().nullable(),
  topic_id: z.string().nullable(),
  url: z.string().nullable(),
  status: z.enum(DOCUMENT_STATUSES),
  superseded_by: z.string().nullable(),
  verified_at: z.string().nullable(),
});

const RatedResultRowSchema = BaseResultRowSchema.extend({
  avg_rating: z.number().nullable().optional(),
});

const VectorRowSchema = RatedResultRowSchema.extend({ distance: z.number() });
const KeywordRowSchema = RatedResultRowSchema;
const Fts5RowSchema = RatedResultRowSchema.extend({ fts_rank: z.number() });
const RelatedRowSchema = BaseResultRowSchema.extend({ distance: z.number() });

const LinkedChunkSchema = BaseResultRowSchema.extend({ chunk_index: z.number() });

type ResultRow = z.infer<typeof BaseResultRowSchema> & {
  avg_rating?: number | null | undefined;
};

/** Map a validated search row to a SearchResult with the given score and explanation. */
function toResult(row: ResultRow, score: number, scoreExplanation: ScoreExplanation): SearchResult {
  return {
    documentId: row.document_id,
    chunkId: row.chunk_id,
    title: row.title,
    content: row.chunk_content,
    contentLength: row.chunk_content.length,
    sourceType: row.source_type,
    library: row.library,
    version: row.version,
    topicId: row.topic_id,
    url: row.url,
    score,
    avgRating: row.avg_rating ?? null,
    scoreExplanation,
    citation: buildCitation(row.title, row.url, [], null, null),
    status: row.status,
    supersededBy: row.superseded_by,
    verifiedAt: row.verified_at,
  };
}

/** Map a vector ANN row (with `distance`) to a SearchResult scored by similarity. */
function vectorRowToResult(row: ResultRow & { distance: number }): SearchResult {
  const similarity = 1 - row.distance;
  return toResult(row, similarity, {
    method: "vector",
    rawScore: row.distance,
    boostFactors: [],
    details: `Vector similarity: distance=${row.distance.toFixed(4)}, similarity=${similarity.toFixed(4)}`,
  });
}

/** Pure vector search — returns candidates for fusion/pagination.
 *  `limit` should already account for offset (i.e. caller passes offset+limit). */
function vectorSearch(
  db: Database.Database,
  options: SearchOptions,
  vecBuffer: Buffer,
  limit: number,
): Candidates {
  const needsRatingJoin = options.minRating !== undefined;

  let sql = `
    SELECT
      candidates.chunk_id,
      candidates.distance,
      c.document_id,
      c.content AS chunk_content,
      ${DOC_RESULT_COLUMNS}${ratingColumn(needsRatingJoin)}
    FROM (
      SELECT chunk_id, distance
      FROM chunk_embeddings
      WHERE embedding MATCH ?
      ORDER BY distance
      LIMIT ?
    ) candidates
    JOIN chunks c ON c.id = candidates.chunk_id
    JOIN documents d ON d.id = c.document_id${ratingJoin(needsRatingJoin)}
    WHERE 1=1
  `;

  // The caller already over-fetches; use the limit directly as the ANN candidate limit.
  const params: unknown[] = [vecBuffer, limit];
  sql = appendFilters(sql, params, options, "d");

  sql += ` ORDER BY candidates.distance`;

  const rows = validateRows(VectorRowSchema, db.prepare(sql).all(...params), "vectorSearch.rows");

  // totalCount: if we got fewer rows than the ANN candidate limit, we know
  // the true total (all candidates survived filtering). Otherwise the real
  // total may be larger than what we fetched — report the row count as a
  // lower bound (exact COUNT is not feasible over an ANN index).
  const totalCount = rows.length;

  return {
    totalCount,
    results: rows.map((row) => vectorRowToResult(row)),
  };
}

/** Fallback keyword search when vector search is unavailable.
 *  Tries FTS5 first, falls back to LIKE search. */
function keywordSearch(
  db: Database.Database,
  options: SearchOptions,
  limit: number,
  offset: number,
): Candidates {
  const log = createChildLogger({ operation: "keywordSearch" });

  // Try FTS5 first
  try {
    return fts5Search(db, options, limit, offset);
  } catch (err) {
    log.debug({ err }, "FTS5 unavailable, falling back to LIKE search");
  }

  const words = options.query.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) return { results: [], totalCount: 0 };

  const needsRatingJoin = options.minRating !== undefined;

  const likeConditions = words.map(() => "c.content LIKE ? ESCAPE '\\'").join(" OR ");
  const params: unknown[] = words.map((w) => `%${escapeLikePattern(w)}%`);

  let sql = `
    SELECT
      c.id AS chunk_id,
      c.document_id,
      c.content AS chunk_content,
      ${DOC_RESULT_COLUMNS}${ratingColumn(needsRatingJoin)}
    FROM chunks c
    JOIN documents d ON d.id = c.document_id${ratingJoin(needsRatingJoin)}
    WHERE (${likeConditions})
  `;

  sql = appendFilters(sql, params, options, "d");

  // Lazy count: avoid expensive COUNT when not needed
  const baseSql = sql;
  const baseParams = [...params];

  sql += " LIMIT ? OFFSET ?";
  params.push(limit, offset);

  const rows = validateRows(KeywordRowSchema, db.prepare(sql).all(...params), "keywordSearch.rows");

  const totalCount = lazyCount(
    db,
    baseSql,
    baseParams,
    offset,
    rows.length,
    limit,
    "keyword search count",
  );

  return {
    totalCount,
    results: rows.map((row, index) => {
      const rankScore = Math.max(0, 1 - index * 0.1);
      return toResult(row, rankScore, {
        method: "keyword",
        rawScore: rankScore,
        boostFactors: [],
        details: `Keyword LIKE match: rank=${index + 1}, score=${rankScore.toFixed(4)}`,
      });
    }),
  };
}

const RatingRowSchema = z.object({ document_id: z.string(), avg_rating: z.number().nullable() });

/** Fetch avg ratings for a small set of documents and attach to results. */
function attachRatings(db: Database.Database, results: SearchResult[]): SearchResult[] {
  if (results.length === 0) return results;
  const ids = [...new Set(results.map((r) => r.documentId))];
  const placeholders = ids.map(() => "?").join(", ");
  const rows = validateRows(
    RatingRowSchema,
    db
      .prepare(
        `SELECT document_id, AVG(rating) AS avg_rating
       FROM ratings
       WHERE document_id IN (${placeholders})
       GROUP BY document_id`,
      )
      .all(...ids),
    "attachRatings.rows",
  );
  const ratingMap = new Map(rows.map((r) => [r.document_id, r.avg_rating]));
  return results.map((r) => ({ ...r, avgRating: ratingMap.get(r.documentId) ?? null }));
}

const CitationRowSchema = z.object({
  id: z.string(),
  heading_path: z.string().nullable(),
  page_start: z.number().nullable(),
  page_end: z.number().nullable(),
});

function parseHeadingPath(chunkId: string, raw: string | null): string[] {
  if (raw === null) return [];
  try {
    return z.array(z.string()).parse(JSON.parse(raw));
  } catch (err) {
    createChildLogger({ operation: "attachCitations" }).debug(
      { err, chunkId },
      "Ignoring malformed heading_path",
    );
    return [];
  }
}

function buildCitation(
  title: string,
  url: string | null,
  headingPath: string[],
  page: number | null,
  pageEnd: number | null,
): Citation {
  const titleIsFirstHeading = headingPath[0]?.toLowerCase() === title.toLowerCase();
  const path = [title, ...(titleIsFirstHeading ? headingPath.slice(1) : headingPath)].join(" > ");
  let label = path;
  let source = url;
  if (page !== null) {
    label += pageEnd !== null && pageEnd > page ? `, pp. ${page}-${pageEnd}` : `, p. ${page}`;
    if (url !== null && !url.includes("#")) source = `${url}#page=${page}`;
  }
  return { title, headingPath, page, pageEnd, source, label };
}

/** Rebuild each result's citation with the heading path and pages stored for its chunk. */
export function attachCitations(db: Database.Database, results: SearchResult[]): SearchResult[] {
  if (results.length === 0) return results;
  const placeholders = results.map(() => "?").join(", ");
  const rows = validateRows(
    CitationRowSchema,
    db
      .prepare(
        `SELECT id, heading_path, page_start, page_end FROM chunks WHERE id IN (${placeholders})`,
      )
      .all(...results.map((r) => r.chunkId)),
    "attachCitations.rows",
  );
  const byChunk = new Map(rows.map((row) => [row.id, row]));
  return results.map((r) => {
    const row = byChunk.get(r.chunkId);
    if (!row) return r;
    const citation = buildCitation(
      r.title,
      r.url,
      parseHeadingPath(row.id, row.heading_path),
      row.page_start,
      row.page_end,
    );
    return { ...r, citation };
  });
}

const SourceChunkSchema = z.object({
  id: z.string(),
  document_id: z.string(),
  content: z.string(),
  chunk_index: z.number(),
});
const EmbeddingRowSchema = z.object({ embedding: z.instanceof(Buffer) });

/**
 * ID of a document's first chunk, used to find content related to a whole document.
 * Throws DocumentNotFoundError for an unknown document, ChunkNotFoundError when it has no chunks.
 */
export function firstChunkId(db: Database.Database, documentId: string): string {
  const row = db
    .prepare(
      `SELECT d.id AS document_id, c.id AS chunk_id FROM documents d
       LEFT JOIN chunks c ON c.document_id = d.id
       WHERE d.id = ? ORDER BY c.chunk_index LIMIT 1`,
    )
    .get(documentId) as { document_id: string; chunk_id: string | null } | undefined;
  if (!row) throw new DocumentNotFoundError(documentId);
  if (row.chunk_id === null) throw new ChunkNotFoundError(`first chunk of ${documentId}`);
  return row.chunk_id;
}

/**
 * Find chunks related to a given chunk by vector similarity.
 * Looks up the source chunk's embedding, then searches for similar chunks
 * excluding the source document (by default). Returns synchronously.
 */
export function getRelatedChunks(
  db: Database.Database,
  options: RelatedChunksOptions,
): RelatedChunksResult {
  const { chunkId } = options;
  const limit = Math.max(1, Math.min(options.limit ?? 10, 1000));
  const minScore = options.minScore ?? 0;

  // Look up the source chunk
  const sourceChunkRow = validateRow(
    SourceChunkSchema.optional(),
    db
      .prepare(`SELECT id, document_id, content, chunk_index FROM chunks WHERE id = ?`)
      .get(chunkId),
    "getRelatedChunks.sourceChunk",
  );
  if (!sourceChunkRow) {
    throw new ChunkNotFoundError(chunkId);
  }

  const sourceChunk = {
    id: sourceChunkRow.id,
    documentId: sourceChunkRow.document_id,
    content: sourceChunkRow.content,
    chunkIndex: sourceChunkRow.chunk_index,
  };

  const excludeDocumentId = options.excludeDocumentId ?? sourceChunkRow.document_id;
  const wrongFilter = options.documentStatus === "any" ? "" : " AND d.status != 'wrong'";

  // Fetch the embedding for the source chunk
  const embeddingRow = validateRow(
    EmbeddingRowSchema.optional(),
    db.prepare(`SELECT embedding FROM chunk_embeddings WHERE chunk_id = ?`).get(chunkId),
    "getRelatedChunks.embedding",
  );
  if (!embeddingRow) {
    throw new Error(`No embedding found for chunk: ${chunkId}`);
  }

  const vecBuffer = embeddingRow.embedding;

  // Build SQL: vector ANN search excluding the source document
  const tagFilter = buildTagFilter(options.tags, "d");

  let sql = `
    SELECT
      candidates.chunk_id,
      candidates.distance,
      c.document_id,
      c.content AS chunk_content,
      ${DOC_RESULT_COLUMNS}
    FROM (
      SELECT chunk_id, distance
      FROM chunk_embeddings
      WHERE embedding MATCH ?
      ORDER BY distance
      LIMIT ?
    ) candidates
    JOIN chunks c ON c.id = candidates.chunk_id
    JOIN documents d ON d.id = c.document_id
    WHERE c.document_id != ?
  `;

  const params: unknown[] = [vecBuffer, limit * 10, excludeDocumentId];

  if (options.library) {
    sql += ` AND d.library = ?`;
    params.push(options.library);
  }
  if (options.topic) {
    sql += ` AND d.topic_id = ?`;
    params.push(options.topic);
  }
  sql += tagFilter.clause + wrongFilter;
  params.push(...tagFilter.params);

  sql += ` ORDER BY candidates.distance LIMIT ?`;
  params.push(limit * 2); // over-fetch to allow minScore filtering

  const rows = validateRows(
    RelatedRowSchema,
    db.prepare(sql).all(...params),
    "getRelatedChunks.rows",
  );

  let results: SearchResult[] = rows.map((row) => vectorRowToResult(row));

  // Apply minScore filter
  if (minScore > 0) {
    results = results.filter((r) => r.score >= minScore);
  }

  // Optional: blend in explicitly linked documents
  if (options.includeLinkedDocuments) {
    results = blendLinkedDocuments(db, results, sourceChunk.documentId, wrongFilter);
  }

  // Trim to requested limit
  results = attachCitations(db, results.slice(0, limit));

  return { chunks: results, sourceChunk };
}

/**
 * Add the first chunk of each document linked to `documentId` that `results` does not hold,
 * at a fixed score, and sort by score.
 */
function blendLinkedDocuments(
  db: Database.Database,
  results: SearchResult[],
  documentId: string,
  wrongFilter: string,
): SearchResult[] {
  const linkedDocs = db
    .prepare(
      `SELECT DISTINCT
        CASE WHEN source_id = ? THEN target_id ELSE source_id END AS linked_doc_id
      FROM document_links
      WHERE source_id = ? OR target_id = ?`,
    )
    .all(documentId, documentId, documentId) as {
    linked_doc_id: string;
  }[];

  const firstChunk = db.prepare(
    `SELECT c.id AS chunk_id, c.document_id, c.content AS chunk_content, c.chunk_index,
            ${DOC_RESULT_COLUMNS}
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE c.document_id = ?${wrongFilter}
     ORDER BY c.chunk_index ASC
     LIMIT 1`,
  );
  const presentDocIds = new Set(results.map((r) => r.documentId));
  const blended = [...results];
  for (const { linked_doc_id } of linkedDocs) {
    if (presentDocIds.has(linked_doc_id)) continue;
    const linkedChunk = validateRow(
      LinkedChunkSchema.optional(),
      firstChunk.get(linked_doc_id),
      "getRelatedChunks.linkedChunk",
    );
    if (linkedChunk) {
      blended.push(
        toResult(linkedChunk, 0.6, {
          method: "vector",
          rawScore: 0.6,
          boostFactors: ["linked_document"],
          details: "Explicitly linked document",
        }),
      );
    }
  }
  return blended.sort((a, b) => b.score - a.score);
}

/**
 * Run a single FTS5 MATCH query with the standard filters and pagination.
 * Returns the validated rows plus the unpaginated SQL/params for lazy counting.
 */
function runFtsQuery(
  db: Database.Database,
  options: SearchOptions,
  matchExpr: string,
  limit: number,
  offset: number,
  label: string,
): { rows: Array<z.infer<typeof Fts5RowSchema>>; baseSql: string; baseParams: unknown[] } {
  const needsRatingJoin = options.minRating !== undefined;
  const params: unknown[] = [matchExpr];

  let sql = `
    SELECT
      f.chunk_id,
      f.document_id,
      f.content AS chunk_content,
      ${DOC_RESULT_COLUMNS},
      rank AS fts_rank${ratingColumn(needsRatingJoin)}
    FROM chunks_fts f
    JOIN documents d ON d.id = f.document_id${ratingJoin(needsRatingJoin)}
    WHERE chunks_fts MATCH ?
  `;

  sql = appendFilters(sql, params, options, "d");

  const baseSql = sql;
  const baseParams = [...params];

  sql += " ORDER BY rank LIMIT ? OFFSET ?";
  params.push(limit, offset);

  const rows = validateRows(Fts5RowSchema, db.prepare(sql).all(...params), label);
  return { rows, baseSql, baseParams };
}

/** FTS5-based full-text search with BM25 ranking. Uses AND logic by default. */
function fts5Search(
  db: Database.Database,
  options: SearchOptions,
  limit: number,
  offset: number,
): Candidates {
  // Sanitize and escape FTS5 query: strip dangerous syntax, wrap each word in quotes.
  // AND-by-default: require all terms to match for better precision.
  const words = options.query
    .split(/\s+/)
    .map((w) => sanitizeFtsWord(w))
    .filter((w) => w.length > 0);
  if (words.length === 0) return { results: [], totalCount: 0 };

  const quoted = words.map((w) => quoteFtsWord(w));
  let fts = runFtsQuery(db, options, quoted.join(" AND "), limit, offset, "fts5Search.rows");

  // If AND returned nothing, retry with OR for recall (the lazy count then uses the OR query).
  // Leave out function words: "how to authenticate" must not match every chunk containing "to".
  if (fts.rows.length === 0 && words.length > 1) {
    const meaningful = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
    const orWords = meaningful.length > 0 ? meaningful : words;
    const orQuery = orWords.map((w) => quoteFtsWord(w)).join(" OR ");
    fts = runFtsQuery(db, options, orQuery, limit, offset, "fts5Search.orRows");
  }

  const totalCount = lazyCount(
    db,
    fts.baseSql,
    fts.baseParams,
    offset,
    fts.rows.length,
    limit,
    "FTS5 search count",
  );

  return {
    totalCount,
    results: fts.rows.map((row) => {
      const bm25Score = -row.fts_rank;
      return toResult(row, bm25Score, {
        method: "fts5",
        rawScore: row.fts_rank,
        boostFactors: [],
        details: `FTS5 BM25 ranking: raw_rank=${row.fts_rank.toFixed(4)}, score=${bm25Score.toFixed(4)}`,
      });
    }),
  };
}
