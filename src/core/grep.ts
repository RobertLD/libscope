/**
 * grep for one document: the lines that match a literal text or a regular expression, with
 * line numbers and context. A regular expression comes from the caller, so its scan runs
 * under a time limit.
 */
import type Database from "better-sqlite3";
import { Script, createContext } from "node:vm";
import { ValidationError } from "../errors.js";
import { getDocument } from "./documents.js";

/** Longest time a regular expression may take to scan a document. */
export const GREP_TIME_LIMIT_MS = 500;
/** Longer lines are cut to a window of this many characters. */
export const GREP_LINE_LIMIT = 400;

const WINDOW_LEAD = 80;
const ELLIPSIS = "…";

export interface GrepLine {
  /** 1-based line number. */
  line: number;
  text: string;
  match: boolean;
}

export interface GrepResult {
  documentId: string;
  title: string;
  lineCount: number;
  /** Every matching line in the document. */
  totalMatches: number;
  /** Matching lines in `blocks`. */
  shownMatches: number;
  truncated: boolean;
  /** Runs of consecutive lines: the shown matches with their context. */
  blocks: Array<{ lines: GrepLine[] }>;
}

export interface GrepInput {
  documentId: string;
  pattern: string;
  /** true: `pattern` is a regular expression; false: literal text. */
  regex: boolean;
  ignoreCase: boolean;
  /** Lines to show before and after each match. */
  context: number;
  maxMatches: number;
}

/** A matching line: its index in the document and where the match starts in it. */
interface Hit {
  index: number;
  offset: number;
}

interface Scan {
  total: number;
  /** The first matching lines, at most the number asked for. */
  hits: Hit[];
}

/**
 * Returns [total, index, offset, index, offset, ...] for the globals `pattern`, `lines` and
 * `keep` (the number of matching lines to report).
 */
const REGEX_SCAN = new Script(`(() => {
  const found = [0];
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]);
    if (m === null) continue;
    found[0]++;
    if (found[0] <= keep) found.push(i, m.index);
  }
  return found;
})()`);

function isTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

function scanRegex(lines: string[], input: GrepInput, keep: number): Scan {
  let pattern: RegExp;
  try {
    pattern = new RegExp(input.pattern, input.ignoreCase ? "i" : "");
  } catch (err) {
    throw new ValidationError(
      `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  const sandbox = createContext(
    Object.assign(Object.create(null) as object, { pattern, lines, keep }),
  );
  let found: number[];
  try {
    found = Array.from(
      REGEX_SCAN.runInContext(sandbox, { timeout: GREP_TIME_LIMIT_MS }) as ArrayLike<unknown>,
      Number,
    );
  } catch (err) {
    if (!isTimeout(err)) throw err;
    throw new ValidationError(
      "The pattern took too long to evaluate; simplify it or use a literal pattern",
      err,
    );
  }
  const hits: Hit[] = [];
  for (let i = 1; i + 1 < found.length; i += 2) {
    hits.push({ index: found[i] as number, offset: found[i + 1] as number });
  }
  return { total: found[0] ?? 0, hits };
}

/**
 * Index in `line` of the character whose lowercase form holds position `loweredOffset` of
 * `line.toLowerCase()`. The two differ when lowercasing changes the length of a character.
 */
function originalOffset(line: string, loweredOffset: number): number {
  let loweredEnd = 0;
  let index = 0;
  for (const char of line) {
    loweredEnd += char.toLowerCase().length;
    if (loweredEnd > loweredOffset) return index;
    index += char.length;
  }
  return index;
}

function scanLiteral(lines: string[], input: GrepInput, keep: number): Scan {
  const needle = input.ignoreCase ? input.pattern.toLowerCase() : input.pattern;
  const hits: Hit[] = [];
  let total = 0;
  lines.forEach((line, index) => {
    const found = (input.ignoreCase ? line.toLowerCase() : line).indexOf(needle);
    if (found === -1) return;
    total++;
    if (hits.length >= keep) return;
    hits.push({ index, offset: input.ignoreCase ? originalOffset(line, found) : found });
  });
  return { total, hits };
}

/** `text`, or a GREP_LINE_LIMIT window of it that starts shortly before `offset`. */
function displayText(text: string, offset: number): string {
  if (text.length <= GREP_LINE_LIMIT) return text;
  const start = Math.max(0, Math.min(offset - WINDOW_LEAD, text.length - GREP_LINE_LIMIT));
  const end = start + GREP_LINE_LIMIT;
  return (start > 0 ? ELLIPSIS : "") + text.slice(start, end) + (end < text.length ? ELLIPSIS : "");
}

/** Find the lines of one document that match `pattern`. */
export function grepDocument(db: Database.Database, input: GrepInput): GrepResult {
  if (/[\r\n]/.test(input.pattern)) {
    throw new ValidationError("The pattern must be one line: lines are matched one at a time");
  }
  const doc = getDocument(db, input.documentId);
  const lines =
    doc.content === ""
      ? []
      : doc.content.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));

  const scan = input.regex
    ? scanRegex(lines, input, input.maxMatches + 1)
    : scanLiteral(lines, input, input.maxMatches + 1);
  const shown = scan.hits.slice(0, input.maxMatches);
  const firstHidden = scan.hits[input.maxMatches]?.index ?? lines.length;
  const offsets = new Map(shown.map((h) => [h.index, h.offset]));

  const ranges: Array<{ start: number; end: number }> = [];
  for (const hit of shown) {
    const start = Math.max(0, hit.index - input.context);
    const end = Math.min(firstHidden - 1, hit.index + input.context);
    const last = ranges.at(-1);
    if (last && start <= last.end + 1) last.end = end;
    else ranges.push({ start, end });
  }

  return {
    documentId: doc.id,
    title: doc.title,
    lineCount: lines.length,
    totalMatches: scan.total,
    shownMatches: shown.length,
    truncated: scan.total > shown.length,
    blocks: ranges.map(({ start, end }) => ({
      lines: lines.slice(start, end + 1).map((text, i): GrepLine => {
        const offset = offsets.get(start + i);
        return {
          line: start + i + 1,
          text: displayText(text, offset ?? 0),
          match: offset !== undefined,
        };
      }),
    })),
  };
}

/** The blocks in `grep -n` style: `12: text` for a match, `13- text` for context, `--` between blocks. */
export function formatGrepBlocks(result: GrepResult): string {
  return result.blocks
    .map((block) => block.lines.map((l) => `${l.line}${l.match ? ":" : "-"} ${l.text}`).join("\n"))
    .join("\n--\n");
}

/** "3 of 7 matching lines · 120 lines". */
export function grepCounts(result: GrepResult): string {
  return `${result.shownMatches} of ${result.totalMatches} matching lines · ${result.lineCount} lines`;
}
