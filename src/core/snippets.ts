/**
 * Short excerpts of search hits, for callers that read many results and fetch the whole
 * chunk only when they need it.
 */
import type Database from "better-sqlite3";
import { quoteFtsWord } from "./fts-query.js";
import type { SearchResult } from "./search.js";

/** Length of an excerpt taken from the start of a chunk. */
export const HEAD_EXCERPT_CHARS = 320;
/** Length, in keyword-index tokens, of an excerpt around a match (the FTS5 maximum). */
export const SNIPPET_TOKENS = 64;

const ELLIPSIS = "…";

/** The start of `content`, cut at a word boundary; `content` itself when it is short. */
export function headExcerpt(content: string): string {
  if (content.length <= HEAD_EXCERPT_CHARS) return content;
  const head = content.slice(0, HEAD_EXCERPT_CHARS);
  let cut = head.length;
  while (cut > 0 && !/\s/.test(head.charAt(cut - 1))) cut--;
  const words = head.slice(0, cut).trimEnd();
  return `${words === "" ? head : words}${ELLIPSIS}`;
}

/** An excerpt around the first match of any term, by chunk ID, for the chunks that have one. */
function matchExcerpts(
  db: Database.Database,
  chunkIds: readonly string[],
  terms: readonly string[],
): Map<string, string> {
  if (chunkIds.length === 0 || terms.length === 0) return new Map();
  const placeholders = chunkIds.map(() => "?").join(", ");
  try {
    const rows = db
      .prepare(
        `SELECT f.chunk_id AS id,
                snippet(chunks_fts, 0, '', '', '${ELLIPSIS}', ${SNIPPET_TOKENS}) AS excerpt
         FROM chunks_fts f
         WHERE chunks_fts MATCH ?
           AND f.rowid IN (SELECT rowid FROM chunks WHERE id IN (${placeholders}))`,
      )
      .all(terms.map(quoteFtsWord).join(" OR "), ...chunkIds) as Array<{
      id: string;
      excerpt: string;
    }>;
    return new Map(rows.map((r) => [r.id, r.excerpt]));
  } catch {
    return new Map();
  }
}

/**
 * Replace the content of each hit with an excerpt: the text around the first match of a
 * query term, or the start of the chunk when no term matches it (or the keyword index is
 * unavailable). A chunk of at most HEAD_EXCERPT_CHARS characters is kept whole.
 * `contentLength` keeps the length of the whole chunk.
 */
export function excerptResults(
  db: Database.Database,
  results: SearchResult[],
  terms: readonly string[],
): SearchResult[] {
  const long = results.filter((r) => r.content.length > HEAD_EXCERPT_CHARS);
  const around = matchExcerpts(
    db,
    long.map((r) => r.chunkId),
    terms,
  );
  return results.map((r) => {
    if (r.content.length <= HEAD_EXCERPT_CHARS) return r;
    const excerpt = around.get(r.chunkId);
    const usable = excerpt !== undefined && excerpt.length < r.content.length;
    return { ...r, content: usable ? excerpt : headExcerpt(r.content) };
  });
}
