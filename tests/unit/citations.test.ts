import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDatabase } from "../../src/db/connection.js";
import { createVectorTable, runMigrations } from "../../src/db/schema.js";
import { createTestDb } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { indexDocument } from "../../src/core/indexing.js";
import { answer } from "../../src/core/rag.js";
import {
  attachCitations,
  getRelatedChunks,
  searchDocuments,
  type Citation,
  type SearchResult,
} from "../../src/core/search.js";
import { printSearchItem } from "../../src/cli/commands/search.js";

interface ChunkStructure {
  headingPath?: string | null;
  pageStart?: number | null;
  pageEnd?: number | null;
}

function insertDocument(
  db: Database.Database,
  id: string,
  title: string,
  url: string | null,
  structure: ChunkStructure = {},
): void {
  db.prepare(
    "INSERT INTO documents (id, title, content, source_type, url) VALUES (?, ?, '', 'manual', ?)",
  ).run(id, title, url);
  db.prepare(
    `INSERT INTO chunks (id, document_id, content, chunk_index, heading_path, page_start, page_end)
     VALUES (?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    `chunk-${id}`,
    id,
    `marker${id} widget text`,
    structure.headingPath ?? null,
    structure.pageStart ?? null,
    structure.pageEnd ?? null,
  );
}

function hasSqliteVec(): boolean {
  const db = createDatabase(":memory:");
  try {
    db.prepare("SELECT vec_version()").get();
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

describe("search result citations", () => {
  let db: Database.Database;
  const provider = new MockEmbeddingProvider();

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  async function citationOf(id: string): Promise<Citation | undefined> {
    const { results } = await searchDocuments(db, provider, { query: `marker${id}` });
    expect(results.map((r) => r.documentId)).toEqual([id]);
    return results[0]?.citation;
  }

  it("cites a markdown chunk by title and heading path, without a page", async () => {
    insertDocument(db, "md", "Widget Guide", "https://example.com/guide", {
      headingPath: JSON.stringify(["Setup", "Install"]),
    });
    expect(await citationOf("md")).toEqual({
      title: "Widget Guide",
      headingPath: ["Setup", "Install"],
      page: null,
      pageEnd: null,
      source: "https://example.com/guide",
      label: "Widget Guide > Setup > Install",
    });
  });

  it("cites a PDF chunk by page and adds the page anchor to the source", async () => {
    insertDocument(db, "pdf", "Manual", "file:///docs/manual.pdf", {
      headingPath: JSON.stringify(["Errors"]),
      pageStart: 7,
      pageEnd: 7,
    });
    expect(await citationOf("pdf")).toEqual({
      title: "Manual",
      headingPath: ["Errors"],
      page: 7,
      pageEnd: 7,
      source: "file:///docs/manual.pdf#page=7",
      label: "Manual > Errors, p. 7",
    });
  });

  it("cites a page range and anchors the first page", async () => {
    insertDocument(db, "range", "Manual", "/docs/manual.pdf", { pageStart: 3, pageEnd: 5 });
    expect(await citationOf("range")).toMatchObject({
      page: 3,
      pageEnd: 5,
      source: "/docs/manual.pdf#page=3",
      label: "Manual, pp. 3-5",
    });
  });

  it("leaves a url that already has a fragment as it is", async () => {
    insertDocument(db, "frag", "Manual", "https://example.com/m.pdf#top", {
      pageStart: 2,
      pageEnd: 2,
    });
    expect(await citationOf("frag")).toMatchObject({
      source: "https://example.com/m.pdf#top",
      label: "Manual, p. 2",
    });
  });

  it("has a null source when the document has no url", async () => {
    insertDocument(db, "nourl", "Notes", null, { pageStart: 4, pageEnd: 4 });
    expect(await citationOf("nourl")).toMatchObject({ source: null, label: "Notes, p. 4" });
  });

  it("drops a first heading that repeats the title, whatever its case", async () => {
    insertDocument(db, "dup", "Widget Guide", null, {
      headingPath: JSON.stringify(["WIDGET GUIDE", "Setup"]),
    });
    expect(await citationOf("dup")).toMatchObject({
      headingPath: ["WIDGET GUIDE", "Setup"],
      label: "Widget Guide > Setup",
    });
  });

  it("cites a chunk stored before the structure columns by title alone", async () => {
    insertDocument(db, "legacy", "Old Doc", "https://example.com/old");
    expect(await citationOf("legacy")).toEqual({
      title: "Old Doc",
      headingPath: [],
      page: null,
      pageEnd: null,
      source: "https://example.com/old",
      label: "Old Doc",
    });
  });

  it.each([["not json"], ['{"a":1}'], ["[1,2]"]])(
    "uses an empty heading path for malformed heading_path %s",
    async (headingPath) => {
      insertDocument(db, "bad", "Doc", null, { headingPath, pageStart: 1, pageEnd: 1 });
      expect(await citationOf("bad")).toMatchObject({ headingPath: [], label: "Doc, p. 1" });
    },
  );

  it("attachCitations keeps a result whose chunk is gone and accepts an empty list", async () => {
    insertDocument(db, "gone", "Doc", null, { headingPath: JSON.stringify(["H"]) });
    const { results } = await searchDocuments(db, provider, { query: "markergone" });
    db.prepare("DELETE FROM chunks").run();
    const stale = results.map((r): SearchResult => ({
      ...r,
      citation: { ...r.citation, label: "kept" },
    }));

    expect(attachCitations(db, stale)).toEqual(stale);
    expect(attachCitations(db, [])).toEqual([]);
  });

  it("is on every result of a page", async () => {
    insertDocument(db, "a", "Doc A", null, { headingPath: JSON.stringify(["One"]) });
    insertDocument(db, "b", "Doc B", null, { pageStart: 2, pageEnd: 3 });
    const { results } = await searchDocuments(db, provider, { query: "widget" });

    expect(results.map((r) => r.citation.label).sort()).toEqual(["Doc A > One", "Doc B, pp. 2-3"]);
  });

  it("is on ask sources", async () => {
    insertDocument(db, "ask", "Manual", "/docs/manual.pdf", {
      headingPath: JSON.stringify(["Errors"]),
      pageStart: 9,
      pageEnd: 9,
    });
    const result = await answer(
      db,
      provider,
      { passthrough: true, llm: null },
      {
        question: "markerask",
      },
    );

    expect(result.sources.map((s) => s.citation)).toEqual([
      {
        title: "Manual",
        headingPath: ["Errors"],
        page: 9,
        pageEnd: 9,
        source: "/docs/manual.pdf#page=9",
        label: "Manual > Errors, p. 9",
      },
    ]);
  });

  it("is printed by the CLI as label and source", async () => {
    insertDocument(db, "cli", "Manual", "/docs/manual.pdf", { pageStart: 2, pageEnd: 2 });
    insertDocument(db, "plain", "Notes", null);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const id of ["cli", "plain"]) {
        const { results } = await searchDocuments(db, provider, { query: `marker${id}` });
        results.forEach(printSearchItem);
      }
      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("   Manual, p. 2 | /docs/manual.pdf#page=2");
      expect(lines).toContain("   Notes");
    } finally {
      log.mockRestore();
    }
  });
});

describe.skipIf(!hasSqliteVec())("citations on related chunks (sqlite-vec)", () => {
  let db: Database.Database;
  const provider = new MockEmbeddingProvider();

  beforeEach(() => {
    db = createDatabase(":memory:");
    runMigrations(db);
    createVectorTable(db, 4);
  });

  afterEach(() => {
    db.close();
  });

  const firstChunkId = (documentId: string): string =>
    (
      db
        .prepare("SELECT id FROM chunks WHERE document_id = ? ORDER BY chunk_index LIMIT 1")
        .get(documentId) as { id: string }
    ).id;

  it("cites related chunks and linked documents from their stored structure", async () => {
    const source = await indexDocument(db, provider, {
      title: "Source",
      content: "# Start\nsource text",
      sourceType: "manual",
    });
    const related = await indexDocument(db, provider, {
      title: "Related",
      content: "# Alpha\nalpha text\n## Beta\nbeta text",
      sourceType: "manual",
      url: "https://example.com/related",
    });
    const linked = await indexDocument(db, provider, {
      title: "Linked",
      content: "page one\n\n# Gamma\ngamma text",
      sourceType: "manual",
      url: "/docs/linked.pdf",
      pageStartLines: [0, 2],
    });
    db.prepare(
      "INSERT INTO document_links (id, source_id, target_id, link_type) VALUES ('l1', ?, ?, 'related')",
    ).run(source.id, linked.id);
    db.prepare(
      "DELETE FROM chunk_embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)",
    ).run(linked.id);

    const { chunks } = getRelatedChunks(db, {
      chunkId: firstChunkId(source.id),
      includeLinkedDocuments: true,
    });
    const labels = chunks.map((c) => c.citation.label).sort();

    expect(labels).toEqual(["Linked, p. 1", "Related > Alpha", "Related > Alpha > Beta"]);
    expect(chunks.find((c) => c.documentId === linked.id)).toMatchObject({
      scoreExplanation: { boostFactors: ["linked_document"] },
      citation: { page: 1, pageEnd: 1, source: "/docs/linked.pdf#page=1" },
    });
    expect(chunks.find((c) => c.documentId === related.id)?.citation.source).toBe(
      "https://example.com/related",
    );
  });

  it("is on relatedTo and vector search results", async () => {
    const doc = await indexDocument(db, provider, {
      title: "Guide",
      content: "# Alpha\nalpha widget text\n## Beta\nbeta widget text",
      sourceType: "manual",
    });
    const { results } = await searchDocuments(db, provider, { query: "widget" });
    expect(results.map((r) => r.citation.label).sort()).toEqual([
      "Guide > Alpha",
      "Guide > Alpha > Beta",
    ]);

    const related = getRelatedChunks(db, {
      chunkId: firstChunkId(doc.id),
      excludeDocumentId: "none",
    });
    expect(related.chunks.map((c) => c.citation.label).sort()).toEqual([
      "Guide > Alpha",
      "Guide > Alpha > Beta",
    ]);
  });
});
