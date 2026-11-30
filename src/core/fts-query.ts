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
