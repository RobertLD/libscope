import type Database from "better-sqlite3";

/** Strip FTS5 special syntax from a single query word before quoting. */
export function sanitizeFtsWord(word: string): string {
  // Strip column-filter syntax (e.g. "chunk_id:foo" → "foo")
  const colonIdx = word.indexOf(":");
  if (colonIdx !== -1) {
    word = word.slice(colonIdx + 1);
  }
  // Strip prefix/suffix wildcards using index scan to avoid ReDoS
  let start = 0;
  while (start < word.length && word[start] === "*") start++;
  let end = word.length;
  while (end > start && word[end - 1] === "*") end--;
  word = word.slice(start, end);
  // If the remaining word is a standalone FTS5 operator, return empty
  if (/^(NEAR|AND|OR|NOT)$/i.test(word)) {
    return "";
  }
  return word;
}

/** Quote a sanitized word as an FTS5 string literal. */
export function quoteFtsWord(word: string): string {
  return `"${word.replaceAll('"', '""')}"`;
}

/**
 * A keyword-index query limited to `chunkCount` chunks. It selects the chunk ID as `id` and
 * `columns`, and takes the MATCH expression, then the chunk IDs.
 */
export function prepareChunkMatch(
  db: Database.Database,
  chunkCount: number,
  columns: readonly string[] = [],
): Database.Statement {
  const placeholders = Array.from({ length: chunkCount }, () => "?").join(", ");
  const selected = ["f.chunk_id AS id", ...columns].join(", ");
  return db.prepare(
    `SELECT ${selected} FROM chunks_fts f
     WHERE chunks_fts MATCH ?
       AND f.rowid IN (SELECT rowid FROM chunks WHERE id IN (${placeholders}))`,
  );
}
