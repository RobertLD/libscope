import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createTestDbWithVec } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { buildPdf, pdfLines } from "../fixtures/pdf.js";
import { createChunkWriter, indexDocument, indexFile } from "../../src/core/indexing.js";
import { updateDocument } from "../../src/core/documents.js";
import { installPack } from "../../src/core/packs.js";
import { ValidationError } from "../../src/errors.js";

interface StoredChunk {
  content: string;
  heading_path: string | null;
  page_start: number | null;
  page_end: number | null;
}

describe("stored chunk structure", () => {
  let db: Database.Database;
  let provider: MockEmbeddingProvider;
  let tempDir: string;

  beforeEach(() => {
    db = createTestDbWithVec();
    provider = new MockEmbeddingProvider();
    tempDir = mkdtempSync(join(tmpdir(), "libscope-structure-test-"));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true });
  });

  function chunksOf(documentId: string): StoredChunk[] {
    return db
      .prepare(
        "SELECT content, heading_path, page_start, page_end FROM chunks WHERE document_id = ? ORDER BY chunk_index",
      )
      .all(documentId) as StoredChunk[];
  }

  function writePdf(name: string, pageLines: string[][]): string {
    const path = join(tempDir, name);
    writeFileSync(path, buildPdf(pageLines.map((lines) => pdfLines(lines))));
    return path;
  }

  describe("indexFile with a PDF", () => {
    it("stores the heading path and page of each chunk", async () => {
      const path = join(tempDir, "manual.pdf");
      writeFileSync(
        path,
        buildPdf([pdfLines(["Intro", "First body"]), pdfLines(["Setup", "Second body"])], {
          outline: [
            { title: "Intro", page: 0 },
            { title: "Setup", page: 1 },
          ],
        }),
      );
      const doc = await indexFile(db, provider, path);

      expect(chunksOf(doc.id)).toEqual([
        { content: "# Intro\nFirst body", heading_path: '["Intro"]', page_start: 1, page_end: 1 },
        { content: "# Setup\nSecond body", heading_path: '["Setup"]', page_start: 2, page_end: 2 },
      ]);
    });

    it("stores a page range for a chunk that spans two pages", async () => {
      const doc = await indexFile(db, provider, writePdf("plain.pdf", [["One"], [], ["Three"]]));

      expect(chunksOf(doc.id)).toEqual([
        { content: "One\n\n\n\nThree", heading_path: null, page_start: 1, page_end: 3 },
      ]);
    });

    it("stores no structure for the chunks of a custom chunker", async () => {
      const doc = await indexFile(db, provider, writePdf("custom.pdf", [["One"], ["Two"]]), {
        chunker: ({ content }) => content.split("\n").filter((line) => line.length > 0),
      });

      expect(chunksOf(doc.id)).toEqual([
        { content: "One", heading_path: null, page_start: null, page_end: null },
        { content: "Two", heading_path: null, page_start: null, page_end: null },
      ]);
    });

    it("stores headings and no pages for a markdown file", async () => {
      const path = join(tempDir, "notes.md");
      writeFileSync(path, "# Notes\n\n## Usage\nrun it");
      const doc = await indexFile(db, provider, path);

      expect(chunksOf(doc.id).map((c) => [c.heading_path, c.page_start, c.page_end])).toEqual([
        ['["Notes"]', null, null],
        ['["Notes","Usage"]', null, null],
      ]);
    });
  });

  describe("indexDocument", () => {
    const content = "# A\na text\n\n# B\nb text\nmore b";
    const input = { title: "Doc", content, sourceType: "manual" } as const;

    it("stores the pages given by pageStartLines", async () => {
      const doc = await indexDocument(db, provider, { ...input, pageStartLines: [0, 2, 5] });

      expect(chunksOf(doc.id).map((c) => [c.heading_path, c.page_start, c.page_end])).toEqual([
        ['["A"]', 1, 1],
        ['["B"]', 2, 3],
      ]);
    });

    it("stores no pages without pageStartLines", async () => {
      const doc = await indexDocument(db, provider, input);
      expect(chunksOf(doc.id).map((c) => [c.page_start, c.page_end])).toEqual([
        [null, null],
        [null, null],
      ]);
    });

    it("ignores pageStartLines for preChunked content", async () => {
      const doc = await indexDocument(db, provider, {
        ...input,
        preChunked: ["first", "second"],
        pageStartLines: [0, 2],
      });
      expect(chunksOf(doc.id)).toEqual([
        { content: "first", heading_path: null, page_start: null, page_end: null },
        { content: "second", heading_path: null, page_start: null, page_end: null },
      ]);
    });

    it.each([
      ["empty", []],
      ["not starting at 0", [1, 2]],
      ["equal neighbours", [0, 2, 2]],
      ["decreasing", [0, 3, 2]],
      ["at the line count", [0, 6]],
      ["past the line count", [0, 99]],
      ["not an integer", [0, 1.5]],
    ])("rejects pageStartLines that are %s", async (_name, pageStartLines) => {
      const result = indexDocument(db, provider, { ...input, pageStartLines });

      await expect(result).rejects.toThrow(ValidationError);
      await expect(result).rejects.toThrow("pageStartLines must start at 0");
      expect(db.prepare("SELECT COUNT(*) AS n FROM documents").get()).toEqual({ n: 0 });
    });

    it("accepts a page that starts on the last line", async () => {
      const doc = await indexDocument(db, provider, { ...input, pageStartLines: [0, 5] });
      expect(chunksOf(doc.id).at(-1)).toMatchObject({ page_start: 1, page_end: 2 });
    });
  });

  it("updateDocument writes the new headings and clears the pages", async () => {
    const doc = await indexDocument(db, provider, {
      title: "Doc",
      content: "# Old\nold text",
      sourceType: "manual",
      pageStartLines: [0],
    });
    expect(chunksOf(doc.id)[0]).toMatchObject({ heading_path: '["Old"]', page_start: 1 });

    await updateDocument(db, provider, doc.id, { content: "# New\nnew text\n## Part\npart text" });

    expect(chunksOf(doc.id)).toEqual([
      { content: "# New\nnew text", heading_path: '["New"]', page_start: null, page_end: null },
      {
        content: "Context: New\n## Part\npart text",
        heading_path: '["New","Part"]',
        page_start: null,
        page_end: null,
      },
    ]);
  });

  it("installPack writes the heading path of each chunk", async () => {
    const packPath = join(tempDir, "pack.json");
    writeFileSync(
      packPath,
      JSON.stringify({
        name: "structure-pack",
        version: "1.0.0",
        description: "Pack with headings",
        documents: [
          { title: "Guide", content: "# Guide\nintro\n## Usage\nrun it", source: "" },
          { title: "Plain", content: "no headings here", source: "" },
        ],
        metadata: { author: "test", license: "MIT", createdAt: "2024-01-01T00:00:00.000Z" },
      }),
    );
    await installPack(db, provider, packPath);
    const rows = db
      .prepare(
        `SELECT d.title, c.heading_path, c.page_start FROM chunks c
         JOIN documents d ON d.id = c.document_id ORDER BY d.title, c.chunk_index`,
      )
      .all();

    expect(rows).toEqual([
      { title: "Guide", heading_path: '["Guide"]', page_start: null },
      { title: "Guide", heading_path: '["Guide","Usage"]', page_start: null },
      { title: "Plain", heading_path: null, page_start: null },
    ]);
  });

  it("createChunkWriter stores a ChunkInput and NULL for what it leaves out", () => {
    db.prepare(
      "INSERT INTO documents (id, title, content, source_type) VALUES ('doc-1', 'Doc', 'content', 'manual')",
    ).run();
    createChunkWriter(db).insertChunks(
      "doc-1",
      [
        { content: "a", headingPath: ["H", 'Quote "x"'], pageStart: 4, pageEnd: 5 },
        { content: "b", headingPath: [] },
        { content: "c" },
      ],
      [
        [0.1, 0.2, 0.3, 0.4],
        [0.1, 0.2, 0.3, 0.4],
        [0.1, 0.2, 0.3, 0.4],
      ],
    );

    expect(chunksOf("doc-1")).toEqual([
      { content: "a", heading_path: '["H","Quote \\"x\\""]', page_start: 4, page_end: 5 },
      { content: "b", heading_path: null, page_start: null, page_end: null },
      { content: "c", heading_path: null, page_start: null, page_end: null },
    ]);
  });
});
