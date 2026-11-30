/** String helpers that avoid backtracking regular expressions. */

/** `value` without trailing "/" characters ("https://x.org//" -> "https://x.org"). */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") end--;
  return value.slice(0, end);
}

const REGEX_SYNTAX = /[.*+?^${}()|[\]\\/]/g;

/** `text` as a regular expression that matches it literally. */
export function escapeRegExp(text: string): string {
  return text.replaceAll(REGEX_SYNTAX, String.raw`\$&`);
}
