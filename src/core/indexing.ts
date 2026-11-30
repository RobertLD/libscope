import type Database from "better-sqlite3";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Readable } from "node:stream";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { EmbeddingError, ValidationError } from "../errors.js";
import { REBUILD_VECTOR_INDEX_HINT, isVectorDimensionError } from "../db/index-meta.js";
import { getLogger } from "../logger.js";
import { checkDuplicate } from "./dedup.js";
import type { DedupOptions } from "./dedup.js";
import { deleteChunkEmbeddings, type DocumentStatus } from "./documents.js";
import { extractAndStoreDocumentLinks } from "./links.js";
import { emitEvent } from "./events.js";
import { getParserForFile, getSupportedExtensions } from "./parsers/index.js";
import type { DocumentParser, ParsedDocument } from "./parsers/index.js";

export interface IndexDocumentInput {
  title: string;
  content: string;
  sourceType: SourceType;
  library?: string | undefined;
  version?: string | undefined;
  topicId?: string | undefined;
  url?: string | undefined;
  submittedBy?: "manual" | "model" | "crawler" | undefined;
  /** Dedup behaviour: 'skip' returns existing doc, 'warn' logs but indexes, 'force' bypasses check. */
  dedup?: "skip" | "warn" | "force" | undefined;
  /** Options for duplicate detection (threshold, strategy). */
  dedupOptions?: DedupOptions | undefined;
  /** ISO 8601 expiry timestamp. Document will be pruned by pruneExpiredDocuments() after this time. */
  expiresAt?: string | undefined;
  /** If set, skip chunkContent() and use these directly as document chunks. */
  preChunked?: string[] | undefined;
  /**
   * Line index (into `content.split("\n")`) at which each page starts: first 0, strictly
   * increasing. Stores each chunk's page range. Ignored with `preChunked`.
   */
  pageStartLines?: number[] | undefined;
}

export interface IndexedDocument {
  id: string;
  chunkCount: number;
}

export interface ChunkOptions {
  /** Maximum characters per chunk (default 1500). */
  maxChunkSize?: number;
  /** Fraction of the chunk to overlap with the next (0–0.5, default 0.1). */
  overlapFraction?: number;
}

/** Parse chunk options from the input parameter. */
function resolveChunkOptions(input: number | ChunkOptions): {
  maxChunkSize: number;
  overlapFraction: number;
} {
  const opts: ChunkOptions = typeof input === "number" ? { maxChunkSize: input } : input;
  return {
    maxChunkSize: opts.maxChunkSize ?? 1500,
    overlapFraction: Math.max(0, Math.min(opts.overlapFraction ?? 0.1, 0.5)),
  };
}

const HEADING_LINE = /^(#{1,3}) +(\S.*)$/;

interface Heading {
  level: number;
  text: string;
}

/** A chunk with its heading breadcrumb and the source lines it was cut from. */
export interface ChunkRecord {
  content: string;
  /** Headings above the chunk start, outermost first, including the chunk's own leading heading. */
  headingPath: string[];
  /** 0-based index into `content.split("\n")` of the chunk's first non-blank line. */
  startLine: number;
  /** 0-based index into `content.split("\n")` of the chunk's last non-blank line. */
  endLine: number;
}

/** The chunk being collected: a contiguous run of source lines after an optional `Context:` line. */
interface OpenChunk {
  lines: string[];
  length: number;
  /** Source line index of the first line that is not the `Context:` line. */
  firstLine: number;
  /** 1 when `lines[0]` is the `Context:` line, else 0. */
  contextLines: number;
  headingPath: string[];
  /** Index in `lines` where the current run of table lines (starting with `|`) began, or -1. */
  tableStart: number;
}

/** Text cut from a section, with its character range in that section. */
interface Piece {
  content: string;
  start: number;
  end: number;
}

/** Pop headings at or below the new heading's level, push it, and return the breadcrumb above it. */
function pushHeading(headingMatch: RegExpExecArray, headingStack: Heading[]): string {
  const level = (headingMatch[1] ?? "").length;
  while (headingStack.length > 0 && (headingStack.at(-1)?.level ?? 0) >= level) {
    headingStack.pop();
  }
  const breadcrumb = headingStack.map((h) => h.text).join(" > ");
  headingStack.push({ level, text: (headingMatch[2] ?? "").trim() });
  return breadcrumb;
}

function openChunk(firstLine: number, headingStack: Heading[]): OpenChunk {
  return {
    lines: [],
    length: 0,
    firstLine,
    contextLines: 0,
    headingPath: headingStack.map((h) => h.text),
    tableStart: -1,
  };
}

function appendLine(chunk: OpenChunk, line: string): void {
  if (!line.startsWith("|")) {
    chunk.tableStart = -1;
  } else if (chunk.tableStart === -1) {
    chunk.tableStart = chunk.lines.length;
  }
  chunk.length += (chunk.lines.length > 0 ? 1 : 0) + line.length;
  chunk.lines.push(line);
}

/**
 * When the chunk ends inside a table that began after its first line and still fits in one
 * chunk, remove the table lines from the chunk and return them as the start of the next chunk.
 * A table with only headings or blank lines above it stays with them.
 */
function carryTableBlock(
  chunk: OpenChunk,
  maxChunkSize: number,
  headingStack: Heading[],
): OpenChunk | undefined {
  if (chunk.tableStart <= chunk.contextLines) return undefined;
  const before = chunk.lines.slice(chunk.contextLines, chunk.tableStart);
  if (before.every((line) => line.trim() === "" || HEADING_LINE.test(line))) return undefined;
  const block = chunk.lines.slice(chunk.tableStart);
  const blockLength = block.reduce((sum, line) => sum + line.length, block.length - 1);
  if (blockLength > maxChunkSize) return undefined;

  const carried = openChunk(chunk.firstLine + chunk.tableStart - chunk.contextLines, headingStack);
  carried.lines = block;
  carried.length = blockLength;
  carried.tableStart = 0;
  chunk.lines.length = chunk.tableStart;
  return carried;
}

/** Returns a function that counts the newlines before an offset; offsets must not decrease. */
function newlineCounter(text: string): (offset: number) => number {
  let next = text.indexOf("\n");
  let count = 0;
  return (offset) => {
    while (next !== -1 && next < offset) {
      count++;
      next = text.indexOf("\n", next + 1);
    }
    return count;
  };
}

/** Cut a collected chunk into records of at most maxChunkSize characters. */
function closeChunk(chunk: OpenChunk, maxChunkSize: number, out: ChunkRecord[]): boolean {
  const joined = chunk.lines.join("\n");
  const text = joined.trim();
  if (text.length === 0) return false;

  const pieces =
    text.length <= maxChunkSize
      ? [{ content: text, start: 0, end: text.length }]
      : splitAtParagraphs(text, maxChunkSize);
  const trimmedBefore = joined.length - joined.trimStart().length;
  const newlinesBefore = newlineCounter(joined);
  const sourceLine = (offset: number): number =>
    chunk.firstLine + Math.max(0, newlinesBefore(trimmedBefore + offset) - chunk.contextLines);

  for (const piece of pieces) {
    const startLine = sourceLine(piece.start);
    out.push({
      content: piece.content,
      headingPath: [...chunk.headingPath],
      startLine,
      endLine: sourceLine(piece.end - 1),
    });
  }
  return true;
}

/**
 * Split content into chunks by markdown headings with paragraph-aware
 * splitting for oversized sections and configurable inter-chunk overlap.
 * Breadcrumbs use plain text ("Context: …") instead of HTML comments
 * so the text is meaningful to embedding models.
 */
export function chunkContent(
  content: string,
  maxChunkSizeOrOpts: number | ChunkOptions = 1500,
): string[] {
  return chunkContentDetailed(content, maxChunkSizeOrOpts).map((c) => c.content);
}

/**
 * {@link chunkContent} with each chunk's heading path and source line range. Overlap text and
 * the `Context:` line do not count towards the range. Ranges are in document order, every
 * non-blank line is in at least one range, and two consecutive chunks share a line only when
 * that line was itself split (a chunk cut from the `Context:` line alone has its heading's line).
 */
export function chunkContentDetailed(
  content: string,
  maxChunkSizeOrOpts: number | ChunkOptions = 1500,
): ChunkRecord[] {
  const { maxChunkSize, overlapFraction } = resolveChunkOptions(maxChunkSizeOrOpts);

  const records: ChunkRecord[] = [];
  const headingStack: Heading[] = [];
  let current = openChunk(0, headingStack);

  const flushChunk = (next?: OpenChunk): void => {
    const closed = closeChunk(current, maxChunkSize, records);
    if (next) {
      current = next;
    } else if (closed) {
      current = openChunk(0, headingStack);
    }
  };

  for (const [lineIndex, line] of content.split("\n").entries()) {
    const headingMatch = HEADING_LINE.exec(line);

    if (headingMatch && current.lines.length > 0) {
      const breadcrumb = pushHeading(headingMatch, headingStack);
      const started = openChunk(lineIndex, headingStack);
      if (breadcrumb) {
        appendLine(started, `Context: ${breadcrumb}`);
        started.contextLines = 1;
      }
      flushChunk(started);
    } else {
      if (headingMatch) pushHeading(headingMatch, headingStack);
      if (current.lines.length === 0) current = openChunk(lineIndex, headingStack);
    }
    appendLine(current, line);

    if (current.length > maxChunkSize) {
      flushChunk(carryTableBlock(current, maxChunkSize, headingStack));
    }
  }

  flushChunk();

  if (overlapFraction > 0 && records.length > 1) {
    const overlapped = addChunkOverlap(
      records.map((r) => r.content),
      overlapFraction,
    );
    return records.map((record, i) => ({ ...record, content: overlapped[i] ?? record.content }));
  }

  return records;
}

/**
 * Where to cut text that is longer than maxSize: at the last newline within maxSize when that
 * keeps more than half of it (so table rows and list items stay whole), else at the last
 * whitespace, else at maxSize.
 */
function findSplitPoint(text: string, maxSize: number): number {
  const lastNewline = text.lastIndexOf("\n", maxSize);
  if (lastNewline > maxSize / 2) return lastNewline;
  const lastWhitespace = text.slice(0, maxSize + 1).search(/\s\S*$/);
  return lastWhitespace > 0 ? lastWhitespace : maxSize;
}

/**
 * Split oversized text at paragraph boundaries (double-newline).
 * When a paragraph exceeds maxSize, falls back to splitting at a line end or whitespace,
 * and to a hard character split only when a word exceeds maxSize.
 */
function splitAtParagraphs(text: string, maxSize: number): Piece[] {
  const out: Piece[] = [];

  /** `start` and `end` bound the non-blank text of the buffer; only one paragraph is ever cut. */
  const emit = (buf: string, start: number, end: number): void => {
    let rest = buf.trim();
    let pos = start;
    while (rest.length > maxSize) {
      const splitAt = findSplitPoint(rest, maxSize);
      const head = rest.slice(0, splitAt).trimEnd();
      out.push({ content: head, start: pos, end: pos + head.length });
      const tail = rest.slice(splitAt);
      rest = tail.trimStart();
      pos += splitAt + tail.length - rest.length;
    }
    if (rest.length > 0) out.push({ content: rest, start: pos, end });
  };

  let buffer = "";
  let bufferStart = 0;
  let bufferEnd = 0;
  let bufferHasText = false;
  let paragraphStart = 0;

  const addParagraph = (paragraphEnd: number): void => {
    const para = text.slice(paragraphStart, paragraphEnd);
    const candidate = buffer.length === 0 ? para : buffer + "\n\n" + para;
    if (candidate.length > maxSize && buffer.length > 0) {
      emit(buffer, bufferStart, bufferEnd);
      buffer = para;
      bufferHasText = false;
    } else {
      buffer = candidate;
    }
    const body = para.trim();
    if (body.length === 0) return;
    const bodyStart = paragraphStart + para.length - para.trimStart().length;
    if (!bufferHasText) bufferStart = bodyStart;
    bufferHasText = true;
    bufferEnd = bodyStart + body.length;
  };

  for (const separator of text.matchAll(/\n\n+/g)) {
    addParagraph(separator.index);
    paragraphStart = separator.index + separator[0].length;
  }
  addParagraph(text.length);
  emit(buffer, bufferStart, bufferEnd);

  return out;
}

/**
 * Add overlap between consecutive chunks by appending trailing text from
 * the previous chunk to the beginning of the next chunk.
 */
function addChunkOverlap(chunks: string[], fraction: number): string[] {
  const result: string[] = [chunks[0]!];

  for (let i = 1; i < chunks.length; i++) {
    const prev = chunks[i - 1]!;
    const overlapChars = Math.floor(prev.length * fraction);

    if (overlapChars > 0) {
      // Take trailing portion of previous chunk, preferring line boundaries
      const overlapStart = prev.length - overlapChars;
      let overlapText = prev.slice(overlapStart);
      const newlineIdx = overlapText.indexOf("\n");
      if (newlineIdx > 0) {
        overlapText = overlapText.slice(newlineIdx + 1);
      } else if (/\S/.test(prev.charAt(overlapStart - 1))) {
        overlapText = overlapText.replace(/^[^\s\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]+/u, "");
      }
      overlapText = overlapText.trim();
      if (overlapText.length > 0) {
        result.push(overlapText + "\n\n" + chunks[i]!);
      } else {
        result.push(chunks[i]!);
      }
    } else {
      result.push(chunks[i]!);
    }
  }

  return result;
}

/** Size threshold above which streaming chunking is used (1MB). */
export const STREAMING_THRESHOLD = 1024 * 1024;

/**
 * Find the best sentence/line boundary within 200 characters after the window end to
 * avoid mid-sentence cuts. Falls back to the next whitespace in that range, or the end
 * of the text, to avoid mid-word cuts.
 */
function findWindowBoundary(text: string, end: number): number {
  if (end >= text.length) return end;

  const lookahead = text.slice(end, end + 200);
  const sentenceEnd = lookahead.search(/\.\s/);
  const newlineEnd = lookahead.indexOf("\n");
  let boundary = -1;
  if (sentenceEnd !== -1) boundary = sentenceEnd + 1;
  if (newlineEnd !== -1 && (boundary === -1 || newlineEnd < boundary)) {
    boundary = newlineEnd + 1;
  }
  if (boundary === -1) boundary = lookahead.search(/\s/);
  if (boundary !== -1) return end + boundary;

  return end + lookahead.length === text.length ? text.length : end;
}

/** Add chunks from a window to the output, deduplicating by content hash. */
function addDeduplicatedChunks(
  windowChunks: ChunkRecord[],
  allChunks: ChunkRecord[],
  seenHashes: Set<string>,
): void {
  for (const chunk of windowChunks) {
    const normalized = chunk.content.replaceAll(/\s+/g, " ").trim();
    const hash = createHash("sha256").update(normalized).digest("hex");
    if (!seenHashes.has(hash)) {
      seenHashes.add(hash);
      allChunks.push(chunk);
    }
  }
}

export interface StreamingChunkOptions {
  maxChunkSize?: number;
  windowSize?: number;
  maxDocumentSize?: number;
}

/**
 * Process content in fixed-size windows with overlap to avoid cutting sentences.
 * Suitable for large documents that shouldn't be loaded into chunkContent all at once.
 */
export function chunkContentStreaming(
  content: string | Readable,
  options: StreamingChunkOptions = {},
): string[] {
  return chunkContentStreamingDetailed(content, options).map((c) => c.content);
}

/**
 * {@link chunkContentStreaming} with each chunk's heading path and source line range. Line
 * numbers are document-global. Windows overlap, so ranges can overlap, and heading paths
 * restart in every window. A chunk dropped as a duplicate of an earlier one has no range.
 */
export function chunkContentStreamingDetailed(
  content: string | Readable,
  options: StreamingChunkOptions = {},
): ChunkRecord[] {
  const maxChunkSize = options.maxChunkSize ?? 1500;
  const windowSize = options.windowSize ?? 64 * 1024;
  const maxDocumentSize = options.maxDocumentSize ?? 100 * 1024 * 1024;

  if (typeof content !== "string") {
    throw new ValidationError(
      "Readable stream must be converted to string before calling chunkContentStreaming",
    );
  }

  if (content.length > maxDocumentSize) {
    throw new ValidationError(
      `Document size (${content.length} bytes) exceeds maximum allowed size (${maxDocumentSize} bytes)`,
    );
  }

  const overlap = Math.min(Math.floor(windowSize * 0.1), 1024);
  const allChunks: ChunkRecord[] = [];
  const seenHashes = new Set<string>();
  const newlinesBefore = newlineCounter(content);
  let offset = 0;

  while (offset < content.length) {
    const end = Math.min(offset + windowSize, content.length);
    const windowEnd = findWindowBoundary(content, end);
    const window = content.slice(offset, windowEnd);
    const windowLine = newlinesBefore(offset);
    const windowChunks = chunkContentDetailed(window, { maxChunkSize, overlapFraction: 0 }).map(
      (chunk) => ({
        ...chunk,
        startLine: chunk.startLine + windowLine,
        endLine: chunk.endLine + windowLine,
      }),
    );
    addDeduplicatedChunks(windowChunks, allChunks, seenHashes);

    offset = windowEnd - overlap;
    if (offset <= 0 || windowEnd >= content.length) {
      offset = windowEnd;
    } else {
      const whitespaceIdx = content.slice(offset, windowEnd).search(/\s/);
      offset = whitespaceIdx === -1 ? windowEnd : offset + whitespaceIdx;
    }
  }

  return allChunks;
}

/** Run semantic/hash dedup check. Returns early result if duplicate should be skipped. */
async function runDedupCheck(
  db: Database.Database,
  provider: EmbeddingProvider,
  input: IndexDocumentInput,
): Promise<IndexedDocument | null> {
  const log = getLogger();
  if (!input.dedup || input.dedup === "force") return null;

  const dedupResult = await checkDuplicate(db, provider, input.content, input.dedupOptions);
  if (!dedupResult.isDuplicate) return null;

  if (input.dedup === "skip") {
    log.info(
      { existingDocId: dedupResult.existingDocId, matchType: dedupResult.matchType },
      "Duplicate detected, skipping",
    );
    return { id: dedupResult.existingDocId!, chunkCount: 0 };
  }
  if (input.dedup === "warn") {
    log.warn(
      {
        existingDocId: dedupResult.existingDocId,
        matchType: dedupResult.matchType,
        similarity: dedupResult.similarity,
      },
      "Duplicate detected, indexing anyway",
    );
  }
  return null;
}

/** Lifecycle of a document deleted for re-indexing, to be carried to its replacement. */
interface ReplacedLifecycle {
  status: DocumentStatus;
  supersededBy: string | null;
  /** Documents that were superseded by the deleted document. */
  referrerIds: string[];
}

type UrlDedupResult =
  | { kind: "new" }
  | { kind: "unchanged"; document: IndexedDocument }
  | { kind: "replaced"; lifecycle: ReplacedLifecycle };

/** Check for an existing document by URL; delete the stale version when its content changed. */
function handleUrlDedup(db: Database.Database, url: string, contentHash: string): UrlDedupResult {
  const log = getLogger();
  const existing = db
    .prepare("SELECT id, content_hash, status, superseded_by FROM documents WHERE url = ?")
    .get(url) as
    | {
        id: string;
        content_hash: string | null;
        status: DocumentStatus;
        superseded_by: string | null;
      }
    | undefined;
  if (!existing) return { kind: "new" };

  if (existing.content_hash === contentHash) {
    log.info({ docId: existing.id, url }, "Document unchanged, skipping re-index");
    return { kind: "unchanged", document: { id: existing.id, chunkCount: 0 } };
  }

  log.info({ docId: existing.id, url }, "Document updated, re-indexing");
  const referrers = db
    .prepare("SELECT id FROM documents WHERE superseded_by = ?")
    .all(existing.id) as Array<{ id: string }>;
  try {
    deleteChunkEmbeddings(db, [existing.id]);
  } catch (err: unknown) {
    log.debug({ err, docId: existing.id }, "Skipped chunk_embeddings cleanup during re-index");
  }
  db.prepare("DELETE FROM documents WHERE id = ?").run(existing.id);
  return {
    kind: "replaced",
    lifecycle: {
      status: existing.status,
      supersededBy: existing.superseded_by,
      referrerIds: referrers.map((r) => r.id),
    },
  };
}

/** The documents reached by following superseded_by pointers from a document. */
function supersedeChain(db: Database.Database, startId: string | null): Set<string> {
  const next = db.prepare("SELECT superseded_by FROM documents WHERE id = ?");
  const chain = new Set<string>();
  let current = startId;
  while (current !== null && !chain.has(current)) {
    chain.add(current);
    const row = next.get(current) as { superseded_by: string | null } | undefined;
    current = row?.superseded_by ?? null;
  }
  return chain;
}

/**
 * Give a re-indexed document the lifecycle of the document it replaces, and point the
 * documents that were superseded by the old one at the new one, except a referrer that the new
 * document's own replacement chain reaches (marked while the old document was gone), which
 * would close a cycle. Runs in the insert transaction.
 */
function carryLifecycle(db: Database.Database, docId: string, lifecycle: ReplacedLifecycle): void {
  const exists = db.prepare("SELECT 1 FROM documents WHERE id = ?");
  const supersededBy =
    lifecycle.supersededBy !== null && exists.get(lifecycle.supersededBy) !== undefined
      ? lifecycle.supersededBy
      : null;
  db.prepare("UPDATE documents SET status = ?, superseded_by = ? WHERE id = ?").run(
    lifecycle.status,
    supersededBy,
    docId,
  );
  const repoint = db.prepare(
    "UPDATE documents SET superseded_by = ? WHERE id = ? AND status = 'superseded' AND superseded_by IS NULL",
  );
  const chain = supersedeChain(db, supersededBy);
  for (const referrerId of lifecycle.referrerIds) {
    if (!chain.has(referrerId)) repoint.run(docId, referrerId);
  }
}

/** Check for duplicate by title + content length. Returns early result if skipping. */
function handleTitleLengthDedup(
  db: Database.Database,
  input: IndexDocumentInput,
): IndexedDocument | null {
  const log = getLogger();
  const existingByContent = db
    .prepare("SELECT id FROM documents WHERE title = ? AND LENGTH(content) = ?")
    .get(input.title, input.content.length) as { id: string } | undefined;

  if (!existingByContent) return null;

  if (input.dedup === "skip") {
    log.info(
      { existingDocId: existingByContent.id, title: input.title },
      "Duplicate by title+length detected, skipping",
    );
    return { id: existingByContent.id, chunkCount: 0 };
  }
  if (input.dedup === "warn") {
    log.warn(
      { existingDocId: existingByContent.id, title: input.title },
      "Duplicate by title+length detected, indexing anyway",
    );
    return null;
  }
  throw new ValidationError(
    `Document with same title and content length already exists (id: ${existingByContent.id}). Delete it first or modify the content.`,
  );
}

/** Document fields that are folded into every chunk's embedding text. */
export interface EmbeddingMeta {
  title?: string | null | undefined;
  library?: string | null | undefined;
  version?: string | null | undefined;
}

/** Build the metadata prefix for embedding enrichment. */
function buildMetaPrefix(meta: EmbeddingMeta): string {
  const parts: string[] = [];
  if (meta.title) parts.push(meta.title);
  if (meta.library) parts.push(`Library: ${meta.library}`);
  if (meta.version) parts.push(`Version: ${meta.version}`);
  return parts.length > 0 ? parts.join(" | ") + "\n\n" : "";
}

/**
 * The text that is embedded for a chunk: a title/library/version prefix plus the chunk.
 * Every write path (index, update, reindex, pack install) must embed this text so that
 * a chunk's vector does not depend on how its document was written.
 */
export function buildEmbeddingText(chunk: string, meta: EmbeddingMeta): string {
  return buildMetaPrefix(meta) + chunk;
}

/** True when two documents' metadata would produce different embedding text. */
export function embeddingMetaChanged(a: EmbeddingMeta, b: EmbeddingMeta): boolean {
  return buildMetaPrefix(a) !== buildMetaPrefix(b);
}

/** A chunk to store, with the structure known for it. */
export interface ChunkInput {
  content: string;
  headingPath?: string[] | undefined;
  /** 1-based page of the chunk's first line; set together with `pageEnd`. */
  pageStart?: number | undefined;
  pageEnd?: number | undefined;
}

/**
 * The 1-based number of the page that holds a line, given the line index at which every page
 * starts (ascending, first 0).
 */
export function pageOfLine(pageStartLines: readonly number[], line: number): number {
  let low = 0;
  let high = pageStartLines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((pageStartLines[mid] ?? Infinity) <= line) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  if (low === 0) throw new ValidationError(`No page starts at or before line ${line}`);
  return low;
}

/**
 * Split document content into chunks, using windowed chunking for very large documents.
 * `pageStartLines` (see {@link IndexDocumentInput.pageStartLines}) adds each chunk's pages.
 */
export function splitIntoChunkInputs(
  content: string,
  pageStartLines?: readonly number[],
): ChunkInput[] {
  const records =
    content.length > STREAMING_THRESHOLD
      ? chunkContentStreamingDetailed(content)
      : chunkContentDetailed(content);
  return records.map((record) => {
    const chunk: ChunkInput = { content: record.content, headingPath: record.headingPath };
    if (pageStartLines) {
      chunk.pageStart = pageOfLine(pageStartLines, record.startLine);
      chunk.pageEnd = pageOfLine(pageStartLines, record.endLine);
    }
    return chunk;
  });
}

/** Reject page starts that cannot be mapped to the lines of the content. */
function validatePageStartLines(pageStartLines: readonly number[], content: string): void {
  const lineCount = content.split("\n").length;
  const valid =
    pageStartLines[0] === 0 &&
    pageStartLines.every(
      (start, i) =>
        Number.isInteger(start) && start < lineCount && (i === 0 || start > pageStartLines[i - 1]!),
    );
  if (!valid) {
    throw new ValidationError(
      "pageStartLines must start at 0, increase strictly and stay below the number of lines in the content",
    );
  }
}

/** Embed a document's chunks using {@link buildEmbeddingText}. */
export function embedChunks(
  provider: EmbeddingProvider,
  chunks: string[],
  meta: EmbeddingMeta,
): Promise<number[][]> {
  return provider.embedBatch(chunks.map((c) => buildEmbeddingText(c, meta)));
}

function isNoSuchTableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("no such table");
}

/** Writes chunk rows and vectors the same way for every write path. */
export interface ChunkWriter {
  /** Insert chunk rows for a document with their embeddings (matched by array index). */
  insertChunks(
    documentId: string,
    chunks: readonly ChunkInput[],
    embeddings: ReadonlyArray<number[]>,
  ): void;
  /** Replace the stored embedding of an existing chunk. */
  replaceEmbedding(chunkId: string, embedding: number[]): void;
}

/**
 * Create a {@link ChunkWriter}. Writes are synchronous; callers wrap them in a transaction.
 * When the vector table does not exist (sqlite-vec not loaded), vectors are skipped.
 */
export function createChunkWriter(db: Database.Database): ChunkWriter {
  const log = getLogger();
  const insertChunk = db.prepare(
    `INSERT INTO chunks (id, document_id, content, chunk_index, heading_path, page_start, page_end)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let insertVec: Database.Statement | undefined;
  let deleteVec: Database.Statement | undefined;

  const writeVector = (chunkId: string, embedding: number[], replace: boolean): void => {
    try {
      if (replace) {
        deleteVec ??= db.prepare("DELETE FROM chunk_embeddings WHERE chunk_id = ?");
        deleteVec.run(chunkId);
      }
      insertVec ??= db.prepare("INSERT INTO chunk_embeddings (chunk_id, embedding) VALUES (?, ?)");
      insertVec.run(chunkId, Buffer.from(new Float32Array(embedding).buffer));
    } catch (err) {
      if (isVectorDimensionError(err)) {
        throw new EmbeddingError(
          `The embedding has ${embedding.length} dimensions, which does not match the vector index. ${REBUILD_VECTOR_INDEX_HINT}`,
          err,
        );
      }
      if (!isNoSuchTableError(err)) throw err;
      log.debug({ chunkId }, "Skipped vector insertion (sqlite-vec not loaded)");
    }
  };

  return {
    insertChunks(documentId, chunks, embeddings): void {
      for (const [i, chunk] of chunks.entries()) {
        const chunkId = randomUUID();
        insertChunk.run(
          chunkId,
          documentId,
          chunk.content,
          i,
          chunk.headingPath && chunk.headingPath.length > 0
            ? JSON.stringify(chunk.headingPath)
            : null,
          chunk.pageStart ?? null,
          chunk.pageEnd ?? null,
        );
        writeVector(chunkId, embeddings[i] ?? [], false);
      }
    },
    replaceEmbedding(chunkId, embedding): void {
      writeVector(chunkId, embedding, true);
    },
  };
}

/** Index a document: validate, chunk, embed, and store. */
export async function indexDocument(
  db: Database.Database,
  provider: EmbeddingProvider,
  input: IndexDocumentInput,
): Promise<IndexedDocument> {
  const log = getLogger();

  if (!input.title.trim()) throw new ValidationError("Document title is required");
  if (!input.content.trim()) throw new ValidationError("Document content is required");
  if (input.pageStartLines) validatePageStartLines(input.pageStartLines, input.content);

  const earlyDedup = await runDedupCheck(db, provider, input);
  if (earlyDedup) return earlyDedup;

  const contentHash = createHash("sha256").update(input.content).digest("hex");

  const urlResult: UrlDedupResult = input.url
    ? handleUrlDedup(db, input.url, contentHash)
    : { kind: "new" };
  if (urlResult.kind === "unchanged") return urlResult.document;

  const titleResult = handleTitleLengthDedup(db, input);
  if (titleResult) return titleResult;

  const docId = randomUUID();
  const chunks: ChunkInput[] =
    input.preChunked && input.preChunked.length > 0
      ? input.preChunked.map((content) => ({ content }))
      : splitIntoChunkInputs(input.content, input.pageStartLines);

  log.info({ docId, title: input.title, chunkCount: chunks.length }, "Indexing document");

  const embeddings = await embedChunks(
    provider,
    chunks.map((c) => c.content),
    input,
  );

  const insertDoc = db.prepare(`
    INSERT INTO documents (id, source_type, library, version, topic_id, title, content, url, submitted_by, content_hash, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const writer = createChunkWriter(db);

  const transaction = db.transaction(() => {
    insertDoc.run(
      docId,
      input.sourceType,
      input.library ?? null,
      input.version ?? null,
      input.topicId ?? null,
      input.title,
      input.content,
      input.url ?? null,
      input.submittedBy ?? "manual",
      contentHash,
      input.expiresAt ?? null,
    );
    if (urlResult.kind === "replaced") carryLifecycle(db, docId, urlResult.lifecycle);
    writer.insertChunks(docId, chunks, embeddings);
  });

  transaction();
  log.info({ docId, chunkCount: chunks.length }, "Document indexed successfully");

  storeDocumentLinks(db, docId, input.content);

  emitEvent(db, "document.created", {
    documentId: docId,
    title: input.title,
    library: input.library,
    version: input.version,
  });
  return { id: docId, chunkCount: chunks.length };
}

/** Extract markdown/wiki links from content and store them; failures are logged, not thrown. */
export function storeDocumentLinks(db: Database.Database, docId: string, content: string): void {
  try {
    extractAndStoreDocumentLinks(db, docId, content);
  } catch (err) {
    getLogger().warn({ err, docId }, "Failed to extract document links");
  }
}

export interface IndexFileOptions {
  topic?: string | undefined;
  library?: string | undefined;
  version?: string | undefined;
  title?: string | undefined;
  format?: string | undefined;
  dedup?: "skip" | "warn" | "force" | undefined;
  /** Overrides the source type derived from `library`/`topic`. */
  sourceType?: IndexDocumentInput["sourceType"] | undefined;
  /** ISO 8601 expiry timestamp (see IndexDocumentInput.expiresAt). */
  expiresAt?: string | undefined;
  /** Custom chunker; see {@link Chunker}. */
  chunker?: Chunker | undefined;
  /** Stored as the document URL; re-indexing a file with the same URL updates that document. */
  url?: string | undefined;
}

/**
 * Splits a document into chunks instead of the built-in markdown chunker. `source` is the
 * file path or URL the content came from ("" for inline content). Return undefined to use
 * the built-in chunker for this document.
 */
export type Chunker = (doc: {
  content: string;
  title: string;
  source: string;
}) => Promise<string[] | undefined> | string[] | undefined;

/** Document source types. */
export const SOURCE_TYPES = ["library", "topic", "manual", "model-generated"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/**
 * The one rule for a document's default source type, used by every write path
 * (indexFile, ingest, and through ingest the CLI, MCP, REST and SDK):
 *   1. an explicit `sourceType` wins;
 *   2. else "library" when a library name is given;
 *   3. else "topic" when a topic is given;
 *   4. else "manual".
 * "model-generated" is never inferred; callers set it explicitly.
 */
export function resolveSourceType(input: {
  sourceType?: SourceType | undefined;
  library?: string | undefined;
  topic?: string | undefined;
}): SourceType {
  if (input.sourceType) return input.sourceType;
  if (input.library) return "library";
  return input.topic ? "topic" : "manual";
}

/** Parse a file's bytes, with page start lines when the parser can give them. */
export async function parseFile(parser: DocumentParser, buffer: Buffer): Promise<ParsedDocument> {
  if (parser.parseWithPages) return parser.parseWithPages(buffer);
  return { text: await parser.parse(buffer) };
}

/**
 * Index a file: auto-detect format from extension, parse to text, then index.
 * Supports PDF, Word (.docx), CSV, YAML, JSON, and Markdown.
 */
export async function indexFile(
  db: Database.Database,
  provider: EmbeddingProvider,
  filePath: string,
  options: IndexFileOptions = {},
): Promise<IndexedDocument> {
  const log = getLogger();
  const rawFormat = options.format?.trim();
  const normalizedFormat =
    rawFormat && rawFormat.length > 0
      ? (rawFormat.startsWith(".") ? rawFormat : `.${rawFormat}`).toLowerCase()
      : undefined;
  const effectiveName = normalizedFormat ? `file${normalizedFormat}` : filePath;
  const parser = getParserForFile(effectiveName);
  const unsupported = (): ValidationError =>
    new ValidationError(
      `Unsupported file format: "${filePath}". Supported extensions: ${getSupportedExtensions().join(", ")}`,
    );
  // Without a parser, a custom chunker may still take the file as UTF-8 text (e.g. source code).
  if (!parser && !options.chunker) throw unsupported();

  log.info({ filePath, parser: parser?.extensions[0] ?? "chunker" }, "Parsing file for indexing");
  const buffer = readFileSync(filePath);
  const parsed: ParsedDocument = parser
    ? await parseFile(parser, buffer)
    : { text: buffer.toString("utf-8") };
  const content = parsed.text;

  const title = options.title ?? basename(filePath).replace(/\.[^.]+$/, "");
  const preChunked = await options.chunker?.({ content, title, source: filePath });
  if (!parser && !preChunked) throw unsupported();

  return indexDocument(db, provider, {
    title,
    content,
    sourceType: resolveSourceType(options),
    library: options.library,
    version: options.version,
    topicId: options.topic,
    dedup: options.dedup,
    expiresAt: options.expiresAt,
    preChunked,
    pageStartLines: parsed.pageStartLines,
    url: options.url,
  });
}
