/**
 * How well a search hit matches the query, in terms an agent can act on: the share of the
 * query terms the chunk and its title contain, the reranker's probability when one ran, and
 * a level derived from both. Neither signal depends on the embedding model.
 */
import type Database from "better-sqlite3";
import { quoteFtsWord, sanitizeFtsWord } from "./fts-query.js";
import { STOPWORDS } from "./stopwords.js";

export type RelevanceLevel = "high" | "medium" | "low";
export type Confidence = RelevanceLevel | "none";

export interface Relevance {
  level: RelevanceLevel;
  /** Share of the query terms found in the chunk (0-1); null when the query has no terms. */
  termCoverage: number | null;
  /** Share of the query terms found in the document title (0-1); null when the query has no terms. */
  titleCoverage: number | null;
  /** The reranker's probability that the chunk answers the query; null when it was not reranked. */
  rerankScore: number | null;
}

export const COVERAGE_HIGH = 0.75;
export const COVERAGE_MEDIUM = 0.4;
export const LEXICAL_HIGH_MIN_TERMS = 2;
export const RERANK_HIGH = 0.25;
export const RERANK_MEDIUM = 0.01;
/** Queries with fewer terms are keyword lookups, which a cross-encoder scores unreliably. */
export const RERANK_MIN_TERMS = 3;

const MAX_QUERY_TERMS = 32;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const LEVEL_ORDER: readonly RelevanceLevel[] = ["low", "medium", "high"];
const BRACKETS_AND_QUOTES = "()[]{}\"'`\u2018\u2019\u201C\u201D";
const LEADING_PUNCTUATION = new Set(`?,;:!${BRACKETS_AND_QUOTES}`);
const TRAILING_PUNCTUATION = new Set(`?,;:!.${BRACKETS_AND_QUOTES}`);
const REGEX_SYNTAX = /[.*+?^${}()|[\]\\/]/g;

/** `text` as a regular expression that matches it literally. */
export function escapeRegExp(text: string): string {
  return text.replaceAll(REGEX_SYNTAX, String.raw`\$&`);
}

/** `word` without the sentence punctuation, brackets and quotes around it (`c++` and `.net` stay). */
function trimPunctuation(word: string): string {
  const chars = [...word];
  let start = 0;
  while (start < chars.length && LEADING_PUNCTUATION.has(chars[start] as string)) start++;
  let end = chars.length;
  while (end > start && TRAILING_PUNCTUATION.has(chars[end - 1] as string)) end--;
  return chars.slice(start, end).join("");
}

/**
 * The distinct, lowercased search terms of a query: words without FTS syntax, without the
 * punctuation around them, without punctuation-only words and without function words (kept
 * when the query has nothing else).
 */
export function queryTerms(query: string): string[] {
  const words = query
    .split(/\s+/)
    .map((w) => trimPunctuation(sanitizeFtsWord(trimPunctuation(w))).toLowerCase())
    .filter((w) => HAS_LETTER_OR_DIGIT.test(w));
  const meaningful = words.filter((w) => !STOPWORDS.has(w));
  const terms = meaningful.length > 0 ? meaningful : words;
  return [...new Set(terms)].slice(0, MAX_QUERY_TERMS);
}

export function rerankLevel(probability: number): RelevanceLevel {
  if (probability >= RERANK_HIGH) return "high";
  if (probability >= RERANK_MEDIUM) return "medium";
  return "low";
}

/**
 * Level from term matches alone. High needs most terms of a multi-term query in the chunk
 * itself; terms found only in the title count towards medium.
 */
export function lexicalLevel(
  termCount: number,
  inContent: number,
  inContentOrTitle: number,
): RelevanceLevel {
  if (termCount === 0) return "low";
  if (termCount >= LEXICAL_HIGH_MIN_TERMS && inContent / termCount >= COVERAGE_HIGH) return "high";
  if (inContentOrTitle / termCount >= COVERAGE_MEDIUM) return "medium";
  return "low";
}

export function higherLevel(a: RelevanceLevel, b: RelevanceLevel): RelevanceLevel {
  return LEVEL_ORDER.indexOf(a) >= LEVEL_ORDER.indexOf(b) ? a : b;
}

/** What a low or none confidence means, for output next to the results; undefined otherwise. */
export function confidenceNote(confidence: Confidence): string | undefined {
  if (confidence === "low") return "Weak match: no result contains most of the query terms.";
  if (confidence === "none") {
    return "No match: the results below are the nearest content and are probably unrelated.";
  }
  return undefined;
}

/** A search hit as far as relevance needs it. */
export interface RelevanceHit {
  chunkId: string;
  title: string;
  content: string;
}

/**
 * IDs of the hits whose chunk contains `term`. Matched through the keyword index so that
 * stemming is the same as in search; a plain substring test when the index is unavailable.
 */
function hitsContaining(
  db: Database.Database,
  term: string,
  hits: readonly RelevanceHit[],
): Set<string> {
  const placeholders = hits.map(() => "?").join(", ");
  try {
    const rows = db
      .prepare(
        `SELECT f.chunk_id AS id FROM chunks_fts f
         WHERE chunks_fts MATCH ?
           AND f.rowid IN (SELECT rowid FROM chunks WHERE id IN (${placeholders}))`,
      )
      .all(quoteFtsWord(term), ...hits.map((h) => h.chunkId)) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set(
      hits.filter((h) => h.content.toLowerCase().includes(term)).map((h) => h.chunkId),
    );
  }
}

/** Matches `term` in a lowercased title as a whole word, not as part of a longer one. */
function wholeWordMatcher(term: string): RegExp {
  return new RegExp(String.raw`(?<![\p{L}\p{N}])${escapeRegExp(term)}(?![\p{L}\p{N}])`, "u");
}

/**
 * Relevance of each hit for `query`, by chunk ID. `rerankScores` holds the reranker's
 * probability of the chunks it scored.
 */
export function computeRelevance(
  db: Database.Database,
  query: string,
  hits: readonly RelevanceHit[],
  rerankScores: ReadonlyMap<string, number>,
): Map<string, Relevance> {
  const terms = queryTerms(query);
  const containing = hits.length === 0 ? [] : terms.map((term) => hitsContaining(db, term, hits));
  const inTitleMatchers = terms.map(wholeWordMatcher);
  const relevance = new Map<string, Relevance>();
  for (const hit of hits) {
    const title = hit.title.toLowerCase();
    let inContent = 0;
    let inTitle = 0;
    let inEither = 0;
    terms.forEach((_term, i) => {
      const content = containing[i]?.has(hit.chunkId) === true;
      const titled = inTitleMatchers[i]?.test(title) === true;
      if (content) inContent++;
      if (titled) inTitle++;
      if (content || titled) inEither++;
    });
    const rerankScore = rerankScores.get(hit.chunkId) ?? null;
    const lexical = lexicalLevel(terms.length, inContent, inEither);
    relevance.set(hit.chunkId, {
      level: rerankScore === null ? lexical : higherLevel(lexical, rerankLevel(rerankScore)),
      termCoverage: terms.length === 0 ? null : inContent / terms.length,
      titleCoverage: terms.length === 0 ? null : inTitle / terms.length,
      rerankScore,
    });
  }
  return relevance;
}

/**
 * Confidence in a page of hits: the best hit level. "none" for an empty page, and for a page
 * where every hit was reranked and none reached medium on either signal.
 */
export function pageConfidence(page: readonly Relevance[]): Confidence {
  if (page.length === 0) return "none";
  const best = page.map((r) => r.level).reduce(higherLevel);
  if (best === "low" && page.every((r) => r.rerankScore !== null)) return "none";
  return best;
}
