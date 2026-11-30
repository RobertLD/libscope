import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import {
  GREP_LINE_LIMIT,
  GREP_TIME_LIMIT_MS,
  formatGrepBlocks,
  grepCounts,
  grepDocument,
  type GrepInput,
  type GrepResult,
} from "../../src/core/grep.js";
import { grepDocumentOperation } from "../../src/core/operations/index.js";
import { DocumentNotFoundError, ValidationError } from "../../src/errors.js";
import { formatGrep } from "../../src/mcp/format.js";
import { seedTestDocument } from "../fixtures/helpers.js";
import { createTestDb } from "../fixtures/test-db.js";
import { expectValidationError, makeContext, run } from "./operations/helpers.js";

const DOC = "doc-1";

/** Ten lines: "line 1" ... "line 10", with "error" on lines 3, 4 and 9. */
const TEN_LINES = [
  "line 1",
  "line 2",
  "line 3 error E100",
  "line 4 Error E200",
  "line 5",
  "line 6",
  "line 7",
  "line 8",
  "line 9 error E300",
  "line 10",
].join("\n");

describe("grepDocument", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  function grep(content: string, input: Partial<GrepInput> & { pattern: string }): GrepResult {
    db.prepare("DELETE FROM documents WHERE id = ?").run(DOC);
    seedTestDocument(db, DOC, { title: "Manual", content });
    return grepDocument(db, {
      documentId: DOC,
      regex: false,
      ignoreCase: false,
      context: 0,
      maxMatches: 50,
      ...input,
    });
  }

  /** The line numbers of each block, e.g. [[2, 3, 4], [9]]. */
  const numbers = (result: GrepResult): number[][] =>
    result.blocks.map((b) => b.lines.map((l) => l.line));
  const matched = (result: GrepResult): number[] =>
    result.blocks.flatMap((b) => b.lines.filter((l) => l.match).map((l) => l.line));

  describe("matching", () => {
    it("finds a literal text with 1-based line numbers", () => {
      const result = grep(TEN_LINES, { pattern: "error" });
      expect(result).toMatchObject({
        documentId: DOC,
        title: "Manual",
        lineCount: 10,
        totalMatches: 2,
        shownMatches: 2,
        truncated: false,
      });
      expect(result.blocks).toEqual([
        { lines: [{ line: 3, text: "line 3 error E100", match: true }] },
        { lines: [{ line: 9, text: "line 9 error E300", match: true }] },
      ]);
    });

    it("ignores case for a literal only when asked", () => {
      expect(matched(grep(TEN_LINES, { pattern: "ERROR" }))).toEqual([]);
      expect(matched(grep(TEN_LINES, { pattern: "ERROR", ignoreCase: true }))).toEqual([3, 4, 9]);
    });

    it("finds a regular expression, and ignores case only when asked", () => {
      expect(matched(grep(TEN_LINES, { pattern: String.raw`E[12]\d\d$`, regex: true }))).toEqual([
        3, 4,
      ]);
      expect(matched(grep(TEN_LINES, { pattern: "^LINE 1", regex: true }))).toEqual([]);
      expect(
        matched(grep(TEN_LINES, { pattern: "^LINE 1", regex: true, ignoreCase: true })),
      ).toEqual([1, 10]);
    });

    it("reads regular expression syntax literally in literal mode", () => {
      const content = "price (a+b)*2\nprice aab2\nend.$";
      expect(matched(grep(content, { pattern: "(a+b)*" }))).toEqual([1]);
      expect(matched(grep(content, { pattern: ".$" }))).toEqual([3]);
      expect(matched(grep(content, { pattern: "(a+b)*2", regex: true }))).toEqual([1, 2]);
    });

    it("returns no blocks when nothing matches", () => {
      const result = grep(TEN_LINES, { pattern: "absent", context: 3 });
      expect(result).toMatchObject({ totalMatches: 0, shownMatches: 0, truncated: false });
      expect(result.blocks).toEqual([]);
      expect(result.lineCount).toBe(10);
    });

    it("matches on the first and the last line", () => {
      expect(matched(grep("needle\nhay\nneedle", { pattern: "needle" }))).toEqual([1, 3]);
    });

    it("matches unicode text", () => {
      expect(matched(grep("naïve café\nplain", { pattern: "café" }))).toEqual([1]);
      expect(matched(grep("ÉCOLE\nplain", { pattern: "école", ignoreCase: true }))).toEqual([1]);
    });

    it("matches Greek sigma in any form when it ignores case", () => {
      expect(matched(grep("ΟΔΟΣΑ\nplain", { pattern: "ΟΔΟΣ", ignoreCase: true }))).toEqual([1]);
      expect(matched(grep("ΟΔΟΣ\nplain", { pattern: "οδοσ", ignoreCase: true }))).toEqual([1]);
      expect(matched(grep("οδος\nplain", { pattern: "ΟΔΟΣ", ignoreCase: true }))).toEqual([1]);
    });

    it("matches regex syntax in a literal pattern as text when it ignores case", () => {
      const lines = "a.b(c)*\naxb(c)*";
      expect(matched(grep(lines, { pattern: "A.B(C)*", ignoreCase: true }))).toEqual([1]);
    });

    it("removes the carriage return of CRLF content", () => {
      const result = grep("one\r\ntwo\r\nthree", { pattern: "two$", regex: true });
      expect(result.lineCount).toBe(3);
      expect(result.blocks).toEqual([{ lines: [{ line: 2, text: "two", match: true }] }]);
    });

    it("counts and shows empty lines", () => {
      const result = grep("a\n\nb\n", { pattern: "^$", regex: true });
      expect(result.lineCount).toBe(4);
      expect(matched(result)).toEqual([2, 4]);
      expect(numbers(grep("a\n\nb", { pattern: "b", context: 1 }))).toEqual([[2, 3]]);
    });

    it("has no lines in an empty document", () => {
      for (const regex of [false, true]) {
        const result = grep("", { pattern: regex ? "^" : "a", regex });
        expect(result).toMatchObject({ lineCount: 0, totalMatches: 0, blocks: [] });
      }
    });
  });

  describe("context", () => {
    it("shows no context lines with context 0", () => {
      expect(numbers(grep(TEN_LINES, { pattern: "line 5", context: 0 }))).toEqual([[5]]);
    });

    it("shows lines before and after, flagged as context", () => {
      const result = grep(TEN_LINES, { pattern: "line 6", context: 1 });
      expect(result.blocks).toEqual([
        {
          lines: [
            { line: 5, text: "line 5", match: false },
            { line: 6, text: "line 6", match: true },
            { line: 7, text: "line 7", match: false },
          ],
        },
      ]);
    });

    it("clips context at the start and the end of the document", () => {
      const result = grep(TEN_LINES, { pattern: "line 1", context: 3 });
      expect(numbers(result)).toEqual([
        [1, 2, 3, 4],
        [7, 8, 9, 10],
      ]);
    });

    it("merges overlapping contexts into one block with each line once", () => {
      const result = grep(TEN_LINES, { pattern: "error", ignoreCase: true, context: 1 });
      expect(numbers(result)).toEqual([
        [2, 3, 4, 5],
        [8, 9, 10],
      ]);
      expect(matched(result)).toEqual([3, 4, 9]);
    });

    it("merges adjacent matches and ranges that touch, and keeps apart ranges with a gap", () => {
      expect(numbers(grep(TEN_LINES, { pattern: "E[12]00", regex: true }))).toEqual([[3, 4]]);
      const touching = grep(TEN_LINES, { pattern: "line [25]", regex: true, context: 1 });
      expect(numbers(touching)).toEqual([[1, 2, 3, 4, 5, 6]]);
      const apart = grep(TEN_LINES, { pattern: "line [26]", regex: true, context: 1 });
      expect(numbers(apart)).toEqual([
        [1, 2, 3],
        [5, 6, 7],
      ]);
    });
  });

  describe("maxMatches", () => {
    it.each([false, true])("shows the first matches and counts all (regex: %s)", (regex) => {
      const result = grep(TEN_LINES, { pattern: "line", regex, maxMatches: 3 });
      expect(result).toMatchObject({ totalMatches: 10, shownMatches: 3, truncated: true });
      expect(matched(result)).toEqual([1, 2, 3]);
    });

    it("is not truncated when the matches equal the cap", () => {
      const result = grep(TEN_LINES, { pattern: "error", maxMatches: 2 });
      expect(result).toMatchObject({ totalMatches: 2, shownMatches: 2, truncated: false });
    });

    it("ends the last block before the first match that is not shown", () => {
      const result = grep(TEN_LINES, {
        pattern: "error",
        ignoreCase: true,
        context: 2,
        maxMatches: 1,
      });
      expect(numbers(result)).toEqual([[1, 2, 3]]);
      expect(result.blocks[0]!.lines.filter((l) => l.match)).toHaveLength(1);
      expect(result).toMatchObject({ totalMatches: 3, shownMatches: 1, truncated: true });
    });
  });

  describe("long lines", () => {
    const filler = (n: number): string => "x".repeat(n);

    it("keeps a line of exactly the limit whole", () => {
      const line = `KEY${filler(GREP_LINE_LIMIT - 3)}`;
      expect(grep(line, { pattern: "KEY" }).blocks[0]!.lines[0]!.text).toBe(line);
    });

    it("cuts after a match at the start", () => {
      const text = grep(`KEY${filler(1000)}`, { pattern: "KEY" }).blocks[0]!.lines[0]!.text;
      expect(text).toBe(`KEY${filler(GREP_LINE_LIMIT - 3)}…`);
    });

    it.each([false, true])("cuts both sides of a match in the middle (regex: %s)", (regex) => {
      const text = grep(`${filler(1000)}KEY${filler(1000)}`, { pattern: "KEY", regex }).blocks[0]!
        .lines[0]!.text;
      expect(text).toHaveLength(GREP_LINE_LIMIT + 2);
      expect(text.startsWith("…")).toBe(true);
      expect(text.endsWith("…")).toBe(true);
      expect(text).toContain("KEY");
    });

    it("cuts before a match at the end", () => {
      const text = grep(`${filler(1000)}KEY`, { pattern: "KEY" }).blocks[0]!.lines[0]!.text;
      expect(text).toBe(`…${filler(GREP_LINE_LIMIT - 3)}KEY`);
    });

    it.each([
      ["a character whose lowercase form is longer", "İ"],
      ["a character outside the basic plane", "😀"],
    ])("keeps a case-insensitive literal match in the window after %s", (_name, char) => {
      const line = `${char.repeat(600)} needle here ${filler(2000)}`;
      const literal = grep(line, { pattern: "NEEDLE", ignoreCase: true });
      const regex = grep(line, { pattern: "NEEDLE", ignoreCase: true, regex: true });
      const text = literal.blocks[0]!.lines[0]!.text;
      expect(text).toContain(" needle here ");
      expect(text).toBe(regex.blocks[0]!.lines[0]!.text);
    });

    it("shows the start of a long context line", () => {
      const result = grep(`${filler(1000)}\nKEY`, { pattern: "KEY", context: 1 });
      expect(result.blocks[0]!.lines[0]).toEqual({
        line: 1,
        text: `${filler(GREP_LINE_LIMIT)}…`,
        match: false,
      });
    });
  });

  describe("invalid input", () => {
    it.each(["a\nb", "a\rb"])("rejects a pattern with a line break (%j)", (pattern) => {
      for (const regex of [false, true]) {
        expect(() => grep("a\nb", { pattern, regex })).toThrow(ValidationError);
      }
    });

    it("rejects an invalid regular expression", () => {
      expect(() => grep("abc", { pattern: "(unclosed", regex: true })).toThrow(
        /^Invalid regular expression: /,
      );
      expect(() => grep("abc", { pattern: "(unclosed", regex: true })).toThrow(ValidationError);
    });

    it("throws DocumentNotFoundError for an unknown document", () => {
      expect(() =>
        grepDocument(db, {
          documentId: "missing",
          pattern: "a",
          regex: false,
          ignoreCase: false,
          context: 0,
          maxMatches: 1,
        }),
      ).toThrow(DocumentNotFoundError);
    });

    it("stops a catastrophic regular expression at the time limit, and works afterwards", () => {
      seedTestDocument(db, DOC, { content: `${"a".repeat(64)}!\nplain aaa` });
      const input: GrepInput = {
        documentId: DOC,
        pattern: "(a+)+$",
        regex: true,
        ignoreCase: false,
        context: 0,
        maxMatches: 50,
      };
      const started = performance.now();
      let error: unknown;
      try {
        grepDocument(db, input);
      } catch (err) {
        error = err;
      }
      const elapsed = performance.now() - started;
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(
        "The pattern took too long to evaluate; simplify it or use a literal pattern",
      );
      expect(elapsed).toBeGreaterThanOrEqual(GREP_TIME_LIMIT_MS - 50);
      expect(elapsed).toBeLessThan(GREP_TIME_LIMIT_MS + 1500);

      const after = grepDocument(db, { ...input, pattern: "a+$" });
      expect(after.totalMatches).toBe(1);
      expect(after.blocks[0]!.lines[0]!.line).toBe(2);
    });
  });
});

describe("grep output", () => {
  const result: GrepResult = {
    documentId: "doc-1",
    title: "Manual",
    lineCount: 40,
    totalMatches: 5,
    shownMatches: 2,
    truncated: true,
    blocks: [
      {
        lines: [
          { line: 11, text: "before", match: false },
          { line: 12, text: "error E100", match: true },
        ],
      },
      { lines: [{ line: 30, text: "error E300", match: true }] },
    ],
  };
  const empty: GrepResult = { ...result, totalMatches: 0, shownMatches: 0, blocks: [] };

  it("formats matches with ':' and context with '-', and separates blocks", () => {
    expect(formatGrepBlocks(result)).toBe("11- before\n12: error E100\n--\n30: error E300");
    expect(grepCounts(result)).toBe("2 of 5 matching lines · 40 lines");
  });

  it("MCP: a header with the IDs and counts, then the lines", () => {
    expect(formatGrep(result)).toBe(
      "Manual · documentId: doc-1 · 2 of 5 matching lines · 40 lines\n" +
        "11- before\n12: error E100\n--\n30: error E300",
    );
    expect(formatGrep(empty)).toBe(
      "Manual · documentId: doc-1 · 0 of 0 matching lines · 40 lines\nNo matching lines.",
    );
  });

  it("CLI: the same lines under a header", async () => {
    const { printGrep } = await import("../../src/cli/commands/docs.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      printGrep(result);
      printGrep(empty);
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([
        "Manual (doc-1): 2 of 5 matching lines · 40 lines",
        "11- before\n12: error E100\n--\n30: error E300",
        "Manual (doc-1): 0 of 0 matching lines · 40 lines",
        "No matching lines.",
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("grep-document operation", () => {
  it("applies the defaults: literal, case-sensitive, context 2, 50 matches", async () => {
    const t = makeContext();
    const lines = Array.from({ length: 120 }, (_, i) => `row ${i + 1} A`);
    seedTestDocument(t.db, DOC, { content: lines.join("\n") });
    const result = await run(grepDocumentOperation, t.ctx, { documentId: DOC, pattern: "A" });
    expect(result).toMatchObject({ totalMatches: 120, shownMatches: 50, truncated: true });
    const literal = await run(grepDocumentOperation, t.ctx, {
      documentId: DOC,
      pattern: "row 7 .",
    });
    expect(literal.totalMatches).toBe(0);
    const sensitive = await run(grepDocumentOperation, t.ctx, { documentId: DOC, pattern: "ROW" });
    expect(sensitive.totalMatches).toBe(0);
    const context = await run(grepDocumentOperation, t.ctx, {
      documentId: DOC,
      pattern: "row 60 ",
    });
    expect(context.blocks[0]!.lines.map((l) => l.line)).toEqual([58, 59, 60, 61, 62]);
    t.db.close();
  });

  it("enforces the bounds of pattern, context and maxMatches", async () => {
    const t = makeContext();
    seedTestDocument(t.db, DOC, { content: "a".repeat(600) });
    const base = { documentId: DOC, pattern: "a" };
    const longest = await run(grepDocumentOperation, t.ctx, { ...base, pattern: "a".repeat(500) });
    expect(longest.totalMatches).toBe(1);
    for (const bad of [
      { pattern: "a".repeat(501) },
      { pattern: "" },
      { context: -1 },
      { context: 11 },
      { context: 1.5 },
      { maxMatches: 0 },
      { maxMatches: 201 },
    ]) {
      await expectValidationError(run(grepDocumentOperation, t.ctx, { ...base, ...bad }));
    }
    await run(grepDocumentOperation, t.ctx, { ...base, context: 10, maxMatches: 200 });
    await expect(
      run(grepDocumentOperation, t.ctx, { documentId: "missing", pattern: "a" }),
    ).rejects.toBeInstanceOf(DocumentNotFoundError);
    t.db.close();
  });

  it("is read-only and mapped to GET /documents/:documentId/grep", () => {
    expect(grepDocumentOperation.annotations).toEqual({ readOnly: true });
    expect(grepDocumentOperation.http).toEqual({
      method: "GET",
      path: "/documents/:documentId/grep",
    });
  });
});
