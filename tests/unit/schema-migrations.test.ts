import { describe, it, expect, beforeEach } from "vitest";
import DatabaseConstructor from "better-sqlite3";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRE_2_0_1_MODEL, runMigrations } from "../../src/db/schema.js";
import { readEmbeddingIdentity } from "../../src/db/index-meta.js";
import { initLogger } from "../../src/logger.js";

function newDb(): Database.Database {
  const db = new DatabaseConstructor(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
}

function seedChunks(db: Database.Database, docCount: number, chunksPerDoc: number): void {
  const insertDoc = db.prepare(
    "INSERT INTO documents (id, source_type, title, content) VALUES (?, 'manual', ?, ?)",
  );
  const insertChunk = db.prepare(
    "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)",
  );
  for (let d = 0; d < docCount; d++) {
    insertDoc.run(`doc-${d}`, `Document ${d}`, `content of document ${d}`);
    for (let c = 0; c < chunksPerDoc; c++) {
      insertChunk.run(`chunk-${d}-${c}`, `doc-${d}`, `alpha bravo doc${d} part${c}`, c);
    }
  }
}

function seedChunksForDoc(db: Database.Database, docId: string, chunkCount: number): void {
  db.prepare(
    "INSERT INTO documents (id, source_type, title, content) VALUES (?, 'manual', ?, '')",
  ).run(docId, docId);
  const insertChunk = db.prepare(
    "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)",
  );
  for (let c = 0; c < chunkCount; c++) {
    insertChunk.run(`${docId}-chunk-${c}`, docId, `charlie ${docId} part${c}`, c);
  }
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** FTS rows whose rowid does not point at the chunk they describe. */
function misalignedFtsRows(db: Database.Database): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM chunks_fts f
         LEFT JOIN chunks c ON c.rowid = f.rowid
         WHERE c.id IS NULL OR c.id != f.chunk_id`,
      )
      .get() as { n: number }
  ).n;
}

/** Keyword hits with their BM25 rank, read from the FTS index so that it works at any schema version. */
function keywordHits(db: Database.Database, query: string): string[] {
  const match = query
    .split(" ")
    .map((word) => `"${word}"`)
    .join(" AND ");
  const rows = db
    .prepare(
      "SELECT chunk_id, rank FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank, chunk_id",
    )
    .all(match) as Array<{ chunk_id: string; rank: number }>;
  return rows.map((r) => `${r.chunk_id}:${r.rank.toFixed(6)}`);
}

describe("schema migrations", () => {
  beforeEach(() => {
    initLogger("silent");
  });

  describe("FTS backfill", () => {
    it("does not duplicate FTS rows when upgrading a populated database", () => {
      const db = newDb();
      runMigrations(db, 16);
      seedChunks(db, 3, 4);
      expect(count(db, "chunks_fts")).toBe(12);

      runMigrations(db);

      expect(count(db, "chunks_fts")).toBe(count(db, "chunks"));
    });

    it("backfills an empty FTS index from existing chunks", () => {
      const db = newDb();
      runMigrations(db, 16);
      seedChunks(db, 2, 3);
      db.exec("DELETE FROM chunks_fts");
      expect(count(db, "chunks_fts")).toBe(0);

      runMigrations(db);

      expect(count(db, "chunks_fts")).toBe(6);
    });
  });

  describe("migration 18: chunks_fts keyed by chunk rowid", () => {
    it("keeps keyword search results unchanged", () => {
      const db = newDb();
      runMigrations(db, 17);
      seedChunks(db, 4, 5);
      const before = keywordHits(db, "bravo doc2");
      expect(before.length).toBeGreaterThan(0);

      runMigrations(db);

      expect(keywordHits(db, "bravo doc2")).toEqual(before);
      expect(count(db, "chunks_fts")).toBe(count(db, "chunks"));
      expect(misalignedFtsRows(db)).toBe(0);
    });

    it("removes duplicate FTS rows left by earlier backfills", () => {
      const db = newDb();
      runMigrations(db, 17);
      seedChunks(db, 3, 4);
      const clean = keywordHits(db, "alpha");
      // Simulate the old backfill bug: every chunk indexed twice.
      db.exec(
        "INSERT INTO chunks_fts(content, chunk_id, document_id) SELECT content, id, document_id FROM chunks",
      );
      expect(count(db, "chunks_fts")).toBe(24);

      runMigrations(db);

      expect(count(db, "chunks_fts")).toBe(12);
      expect(keywordHits(db, "alpha")).toEqual(clean);
    });

    it("keeps chunks_fts in sync on insert, update and delete", () => {
      const db = newDb();
      runMigrations(db);
      seedChunks(db, 3, 4);
      expect(count(db, "chunks_fts")).toBe(12);

      db.prepare("UPDATE chunks SET content = 'zulu replaced' WHERE id = 'chunk-0-0'").run();
      const updated = db
        .prepare("SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH 'zulu'")
        .all() as Array<{ chunk_id: string }>;
      expect(updated).toEqual([{ chunk_id: "chunk-0-0" }]);

      db.prepare("DELETE FROM documents WHERE id = 'doc-1'").run();
      expect(count(db, "chunks_fts")).toBe(8);
      expect(misalignedFtsRows(db)).toBe(0);
    });

    it("stays aligned with chunks after VACUUM", () => {
      const dir = mkdtempSync(join(tmpdir(), "libscope-fts-"));
      try {
        const db = new DatabaseConstructor(join(dir, "test.db"));
        db.pragma("foreign_keys = ON");
        runMigrations(db);
        seedChunks(db, 6, 5);
        db.prepare("DELETE FROM documents WHERE id IN ('doc-1', 'doc-3')").run();
        db.exec("VACUUM");
        expect(misalignedFtsRows(db)).toBe(0);

        db.prepare("DELETE FROM documents WHERE id = 'doc-4'").run();
        seedChunksForDoc(db, "doc-new", 3);
        expect(count(db, "chunks_fts")).toBe(count(db, "chunks"));
        expect(misalignedFtsRows(db)).toBe(0);
        db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("migration 18: documents title index", () => {
    it("indexes documents.title and uses it for the dedup lookup", () => {
      const db = newDb();
      runMigrations(db, 17);
      seedChunks(db, 2, 1);

      runMigrations(db);

      const index = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_documents_title'",
        )
        .get();
      expect(index).toBeDefined();
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM documents WHERE title = ? AND LENGTH(content) = ?",
        )
        .all("Document 1", 22) as Array<{ detail: string }>;
      expect(plan.map((p) => p.detail).join(" ")).toContain("idx_documents_title");
    });
  });

  describe("migration 19: saved search filter names", () => {
    it("renames source to sourceType and keeps other rows and keys", () => {
      const db = newDb();
      runMigrations(db, 18);
      const insert = db.prepare(
        "INSERT INTO saved_searches (id, name, query, filters) VALUES (?, ?, 'q', ?)",
      );
      insert.run("a", "a", JSON.stringify({ source: "library", topic: "t", limit: 5 }));
      insert.run("b", "b", JSON.stringify({ library: "react" }));
      insert.run("c", "c", null);
      insert.run("d", "d", "{not json");

      runMigrations(db);

      const filters = (id: string): string | null =>
        (
          db.prepare("SELECT filters FROM saved_searches WHERE id = ?").get(id) as {
            filters: string | null;
          }
        ).filters;
      expect(JSON.parse(filters("a") ?? "null")).toEqual({
        sourceType: "library",
        topic: "t",
        limit: 5,
      });
      expect(JSON.parse(filters("b") ?? "null")).toEqual({ library: "react" });
      expect(filters("c")).toBeNull();
      expect(filters("d")).toBe("{not json");
      expect(count(db, "saved_searches")).toBe(4);
    });
  });

  describe("migration 18: index_meta table", () => {
    it("creates an empty index_meta table on upgrade", () => {
      const db = newDb();
      runMigrations(db, 17);
      seedChunks(db, 1, 1);

      runMigrations(db);

      expect(count(db, "index_meta")).toBe(0);
    });
  });

  describe("migration 20: model of vector indexes built by 1.x", () => {
    it("records a placeholder model for a vector index without one", () => {
      const db = newDb();
      runMigrations(db, 19);
      // sqlite-vec is not loaded here; the migration only checks that the table exists.
      db.exec("CREATE TABLE chunk_embeddings (chunk_id TEXT)");

      runMigrations(db);

      expect(readEmbeddingIdentity(db).model).toBe(PRE_2_0_1_MODEL);
    });

    it("keeps a recorded model, and records nothing without a vector index", () => {
      const withModel = newDb();
      runMigrations(withModel, 19);
      withModel.exec("CREATE TABLE chunk_embeddings (chunk_id TEXT)");
      withModel
        .prepare("INSERT INTO index_meta (key, value) VALUES ('embedding_model', ?)")
        .run("nomic-embed-text");
      const withoutVectors = newDb();
      runMigrations(withoutVectors, 19);

      runMigrations(withModel);
      runMigrations(withoutVectors);

      expect(readEmbeddingIdentity(withModel).model).toBe("nomic-embed-text");
      expect(count(withoutVectors, "index_meta")).toBe(0);
    });
  });

  describe("migration 21: document lifecycle columns", () => {
    function upgraded(): Database.Database {
      const db = newDb();
      runMigrations(db, 20);
      seedChunks(db, 3, 1);
      runMigrations(db);
      return db;
    }

    const setStatus = "UPDATE documents SET status = ?, superseded_by = ? WHERE id = ?";

    it("gives existing documents status current, no replacement and no verified time", () => {
      const db = upgraded();
      const rows = db
        .prepare("SELECT id, status, superseded_by, verified_at FROM documents ORDER BY id")
        .all();
      expect(rows).toEqual(
        ["doc-0", "doc-1", "doc-2"].map((id) => ({
          id,
          status: "current",
          superseded_by: null,
          verified_at: null,
        })),
      );
      expect(count(db, "chunks")).toBe(3);
      const version = db.prepare("SELECT MAX(version) AS v FROM schema_version").get();
      expect(version).toEqual({ v: 22 });
    });

    it("gives new documents the same defaults", () => {
      const db = upgraded();
      db.prepare(
        "INSERT INTO documents (id, source_type, title, content) VALUES ('new', 'manual', 't', 'c')",
      ).run();
      const row = db
        .prepare("SELECT status, superseded_by, verified_at FROM documents WHERE id = 'new'")
        .get();
      expect(row).toEqual({ status: "current", superseded_by: null, verified_at: null });
    });

    it("accepts each status, and a replacement only on a superseded document", () => {
      const db = upgraded();
      db.prepare(setStatus).run("wrong", null, "doc-0");
      db.prepare(setStatus).run("superseded", null, "doc-0");
      db.prepare(setStatus).run("superseded", "doc-1", "doc-0");
      db.prepare(setStatus).run("current", null, "doc-0");

      expect(() => db.prepare(setStatus).run("obsolete", null, "doc-0")).toThrow(/CHECK/);
      expect(() => db.prepare(setStatus).run("current", "doc-1", "doc-0")).toThrow(/CHECK/);
      expect(() => db.prepare(setStatus).run("wrong", "doc-1", "doc-0")).toThrow(/CHECK/);
      expect(() => db.prepare(setStatus).run("superseded", "doc-0", "doc-0")).toThrow(/CHECK/);
      expect(() => db.prepare("UPDATE documents SET status = NULL").run()).toThrow(/NOT NULL/);
    });

    it("rejects a replacement that does not exist", () => {
      const db = upgraded();
      expect(() => db.prepare(setStatus).run("superseded", "missing", "doc-0")).toThrow(
        /FOREIGN KEY/,
      );
    });

    it("nulls the pointer and keeps the status when the replacement is deleted", () => {
      const db = upgraded();
      db.prepare(setStatus).run("superseded", "doc-1", "doc-0");
      db.prepare(setStatus).run("superseded", "doc-1", "doc-2");
      db.prepare("DELETE FROM documents WHERE id = 'doc-1'").run();
      const rows = db.prepare("SELECT id, status, superseded_by FROM documents ORDER BY id").all();
      expect(rows).toEqual([
        { id: "doc-0", status: "superseded", superseded_by: null },
        { id: "doc-2", status: "superseded", superseded_by: null },
      ]);
    });

    it("creates the partial indexes on status and superseded_by", () => {
      const db = upgraded();
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_documents_status', 'idx_documents_superseded_by') AND sql LIKE '% WHERE %' ORDER BY name",
        )
        .all();
      expect(indexes).toEqual([
        { name: "idx_documents_status" },
        { name: "idx_documents_superseded_by" },
      ]);
    });
  });

  describe("migration 22: chunk heading path and pages", () => {
    function upgraded(): Database.Database {
      const db = newDb();
      runMigrations(db, 21);
      seedChunks(db, 2, 2);
      runMigrations(db);
      return db;
    }

    const setPages = "UPDATE chunks SET page_start = ?, page_end = ? WHERE id = 'chunk-0-0'";

    it("keeps existing chunks and gives them no heading path or pages", () => {
      const db = upgraded();
      const rows = db
        .prepare("SELECT id, content, heading_path, page_start, page_end FROM chunks ORDER BY id")
        .all();
      expect(rows).toEqual(
        ["chunk-0-0", "chunk-0-1", "chunk-1-0", "chunk-1-1"].map((id) => ({
          id,
          content: `alpha bravo doc${id[6]} part${id[8]}`,
          heading_path: null,
          page_start: null,
          page_end: null,
        })),
      );
      expect(keywordHits(db, "bravo doc1")).toHaveLength(2);
      const version = db.prepare("SELECT MAX(version) AS v FROM schema_version").get();
      expect(version).toEqual({ v: 22 });
    });

    it("stores a heading path and a page range", () => {
      const db = upgraded();
      db.prepare("UPDATE chunks SET heading_path = ? WHERE id = 'chunk-0-0'").run('["A","B"]');
      db.prepare(setPages).run(1, 1);
      db.prepare(setPages).run(3, 7);
      const row = db
        .prepare("SELECT heading_path, page_start, page_end FROM chunks WHERE id = 'chunk-0-0'")
        .get();
      expect(row).toEqual({ heading_path: '["A","B"]', page_start: 3, page_end: 7 });
    });

    it("rejects a page below 1, an end before the start and an end without a start", () => {
      const db = upgraded();
      expect(() => db.prepare(setPages).run(0, 1)).toThrow(/CHECK/);
      expect(() => db.prepare(setPages).run(3, 2)).toThrow(/CHECK/);
      expect(() => db.prepare(setPages).run(null, 2)).toThrow(/CHECK/);
    });
  });
});
