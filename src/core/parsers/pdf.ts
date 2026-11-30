import { performance } from "node:perf_hooks";
import type { PDFParse } from "pdf-parse";
import type { DocumentParser, ParsedDocument } from "./index.js";
import { ValidationError } from "../../errors.js";
import { getLogger } from "../../logger.js";
import { markdownTableRow } from "../../utils/markdown.js";

/** Tables are looked for on at most this many pages, from the first page. */
export const PDF_TABLE_MAX_PAGES = 200;
/** No new batch of pages is searched for tables after this much time. */
export const PDF_TABLE_BUDGET_MS = 5000;
/** Pages searched for tables between two checks of the time budget. */
export const PDF_TABLE_BATCH_PAGES = 10;

const OUTLINE_MAX_ENTRIES = 2000;
const OUTLINE_MAX_DEPTH = 3;
const HEADING_MAX_LENGTH = 200;

/** One line of a page; a claimed line is already a heading or part of a table. */
interface PageLine {
  text: string;
  claimed: boolean;
}

interface OutlineEntry {
  title: string;
  depth: number;
  dest: unknown;
}

/** The part of the pdf.js document that resolves outline destinations to pages. */
interface DestinationResolver {
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
}

function collapseWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

/** Text of a heading without case, spacing or leading section number ("2.1 Setup" -> "setup"). */
function headingKey(text: string): string {
  const collapsed = collapseWhitespace(text).toLowerCase();
  const unnumbered = collapsed.replace(/^\d+(\.\d+)*\.?\s+/, "");
  return unnumbered.length > 0 ? unnumbered : collapsed;
}

function flattenOutline(nodes: unknown, depth: number, out: OutlineEntry[]): void {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes as unknown[]) {
    if (out.length >= OUTLINE_MAX_ENTRIES) return;
    if (typeof node !== "object" || node === null) continue;
    const { title, dest, items } = node as { title?: unknown; dest?: unknown; items?: unknown };
    if (typeof title === "string" && title.trim().length > 0) out.push({ title, depth, dest });
    if (depth < OUTLINE_MAX_DEPTH) flattenOutline(items, depth + 1, out);
  }
}

function destinationResolver(parser: PDFParse): DestinationResolver | undefined {
  const doc = (parser as unknown as { doc?: Partial<DestinationResolver> }).doc;
  return typeof doc?.getDestination === "function" && typeof doc.getPageIndex === "function"
    ? (doc as DestinationResolver)
    : undefined;
}

/** The 1-based page an outline destination points at, or undefined when it cannot be resolved. */
async function resolvePage(
  resolver: DestinationResolver | undefined,
  dest: unknown,
  pageCount: number,
): Promise<number | undefined> {
  if (!resolver) return undefined;
  try {
    const explicit = typeof dest === "string" ? await resolver.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return undefined;
    const target: unknown = explicit[0];
    const page =
      typeof target === "number" ? target + 1 : (await resolver.getPageIndex(target)) + 1;
    return Number.isInteger(page) && page >= 1 && page <= pageCount ? page : undefined;
  } catch {
    return undefined;
  }
}

/** The {@link headingKey} of each line short enough to be a heading. */
function headingKeys(pages: PageLine[][]): Map<PageLine, string> {
  const keys = new Map<PageLine, string>();
  for (const line of pages.flat()) {
    if (line.text.length <= HEADING_MAX_LENGTH) keys.set(line, headingKey(line.text));
  }
  return keys;
}

/** The lines of `keys`, grouped by their key. */
function groupLinesByKey(keys: ReadonlyMap<PageLine, string>): Map<string, PageLine[]> {
  const byKey = new Map<string, PageLine[]>();
  for (const [line, key] of keys) {
    const group = byKey.get(key);
    if (group) {
      group.push(line);
    } else {
      byKey.set(key, [line]);
    }
  }
  return byKey;
}

/**
 * Turn the lines that the PDF outline (bookmarks) names into markdown headings. An entry with
 * a page matches the next line with its text on that page; an entry without a page matches
 * only when exactly one line in the document has its text.
 */
async function applyOutline(parser: PDFParse, pages: PageLine[][]): Promise<void> {
  const entries: OutlineEntry[] = [];
  flattenOutline((await parser.getInfo()).outline, 1, entries);
  if (entries.length === 0) return;

  const resolver = destinationResolver(parser);
  const entryPages = await Promise.all(
    entries.map((entry) => resolvePage(resolver, entry.dest, pages.length)),
  );
  const cursors = new Map<number, number>();
  const keys = headingKeys(pages);
  const linesByKey = groupLinesByKey(keys);

  for (const [entryIndex, entry] of entries.entries()) {
    const key = headingKey(entry.title);
    const page = entryPages[entryIndex];
    let line: PageLine | undefined;
    if (page === undefined) {
      const matches = (linesByKey.get(key) ?? []).filter((candidate) => !candidate.claimed);
      if (matches.length === 1) line = matches[0];
    } else {
      const lines = pages[page - 1] ?? [];
      const from = cursors.get(page) ?? 0;
      const index = lines.findIndex(
        (candidate, i) => i >= from && !candidate.claimed && keys.get(candidate) === key,
      );
      if (index !== -1) {
        line = lines[index];
        cursors.set(page, index + 1);
      }
    }
    if (line) {
      line.text = `${"#".repeat(entry.depth)} ${collapseWhitespace(line.text)}`;
      line.claimed = true;
    }
  }
}

function markdownRow(cells: string[]): string {
  return markdownTableRow(cells.map(collapseWhitespace));
}

/**
 * Replace the lines of a page that hold the rows of a ruled table with a markdown table. The
 * text is left as it is when the rows are not found as consecutive lines.
 */
function replaceTableRows(lines: PageLine[], table: string[][]): void {
  const header = table[0];
  if (table.length < 2 || header === undefined || header.length < 2) return;
  if (table.some((row) => row.length !== header.length)) return;

  const rowTexts = table.map((row) =>
    collapseWhitespace(row.filter((cell) => cell.trim().length > 0).join(" ")),
  );
  if (rowTexts.includes("")) return;

  const start = lines.findIndex((_, i) =>
    rowTexts.every((rowText, k) => {
      const line = lines[i + k];
      return line !== undefined && !line.claimed && collapseWhitespace(line.text) === rowText;
    }),
  );
  if (start === -1) return;

  const markdown = [
    "",
    markdownRow(header),
    markdownRow(header.map(() => "---")),
    ...table.slice(1).map((row) => markdownRow(row)),
    "",
  ];
  lines.splice(start, table.length, ...markdown.map((text) => ({ text, claimed: true })));
}

/** Render ruled tables as markdown, within {@link PDF_TABLE_MAX_PAGES} and {@link PDF_TABLE_BUDGET_MS}. */
async function applyTables(parser: PDFParse, pages: PageLine[][]): Promise<void> {
  const log = getLogger();
  const pageCount = pages.length;
  const lastPage = Math.min(pageCount, PDF_TABLE_MAX_PAGES);
  const start = performance.now();

  for (let first = 1; first <= lastPage; first += PDF_TABLE_BATCH_PAGES) {
    if (performance.now() - start > PDF_TABLE_BUDGET_MS) {
      log.debug(
        { pagesDone: first - 1, pageCount },
        "PDF table extraction reached its time budget",
      );
      return;
    }
    const last = Math.min(first + PDF_TABLE_BATCH_PAGES - 1, lastPage);
    const partial = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    let result: Awaited<ReturnType<PDFParse["getTable"]>>;
    try {
      result = await parser.getTable({ partial });
    } catch (err) {
      log.debug({ err, pagesDone: first - 1, pageCount }, "PDF table extraction failed");
      return;
    }
    for (const page of result.pages) {
      const lines = pages[page.num - 1];
      if (lines === undefined) continue;
      for (const table of page.tables) replaceTableRows(lines, table);
    }
  }
  if (lastPage < pageCount) {
    log.debug({ pagesDone: lastPage, pageCount }, "PDF table extraction reached its page limit");
  }
}

async function extractDocument(parser: PDFParse): Promise<ParsedDocument> {
  const result = await parser.getText({ pageJoiner: "" });
  const pages: PageLine[][] = result.pages.map((page) =>
    page.text.split("\n").map((text) => ({ text, claimed: false })),
  );

  try {
    await applyOutline(parser, pages);
  } catch (err) {
    getLogger().debug({ err }, "PDF outline could not be read");
  }
  await applyTables(parser, pages);

  let text = "";
  let line = 0;
  const pageStartLines: number[] = [];
  for (const lines of pages) {
    pageStartLines.push(line);
    text += `${lines.map((l) => l.text).join("\n")}\n\n`;
    line += lines.length + 1;
  }
  return pageStartLines.length > 0 ? { text, pageStartLines } : { text };
}

/** Parses PDF files using pdf-parse. */
export class PdfParser implements DocumentParser {
  readonly extensions = [".pdf"];

  async parse(content: Buffer): Promise<string> {
    return (await this.parseWithPages(content)).text;
  }

  /**
   * The text of every page followed by a blank line. Lines named by the PDF outline become
   * markdown headings and ruled tables become markdown tables.
   */
  async parseWithPages(content: Buffer): Promise<ParsedDocument> {
    let PDFParseClass: typeof PDFParse;
    try {
      const mod = await import("pdf-parse");
      PDFParseClass = mod.PDFParse;
    } catch (err) {
      throw new ValidationError(
        'PDF parsing requires the "pdf-parse" package. Install it with: npm install pdf-parse',
        err,
      );
    }

    try {
      const parser = new PDFParseClass({ data: new Uint8Array(content) });
      try {
        return await extractDocument(parser);
      } finally {
        await parser.destroy();
      }
    } catch (err) {
      throw new ValidationError(
        `Failed to parse PDF: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }
}
