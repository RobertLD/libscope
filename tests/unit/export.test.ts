import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb } from "../fixtures/test-db.js";
import { exportKnowledgeBase, importFromBackup } from "../../src/core/export.js";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("export/backup", () => {
  let db: Database.Database;
  let tempDir: string;

  beforeEach(() => {
    db = createTestDb();
    tempDir = mkdtempSync(join(tmpdir(), "libscope-export-test-"));

    // Seed data
    db.prepare(`INSERT INTO topics (id, name, description) VALUES (?, ?, ?)`).run(
      "topic-1",
      "React",
      "React framework docs",
    );

    db.prepare(
      `INSERT INTO documents (id, source_type, library, version, topic_id, title, content, submitted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "doc-1",
      "library",
      "react",
      "18.2.0",
      "topic-1",
      "React Hooks",
      "Hooks content",
      "manual",
    );

    db.prepare(
      `INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)`,
    ).run("chunk-1", "doc-1", "Hooks content chunk", 0);

    db.prepare(`INSERT INTO ratings (id, document_id, rating, rated_by) VALUES (?, ?, ?, ?)`).run(
      "rating-1",
      "doc-1",
      5,
      "user",
    );
  });

  afterEach(() => {
    db.close();
    if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
  });

  describe("exportKnowledgeBase", () => {
    it("should export all data to a JSON file", () => {
      const outputPath = join(tempDir, "backup.json");
      const result = exportKnowledgeBase(db, outputPath);

      expect(existsSync(outputPath)).toBe(true);
      expect(result.metadata.version).toBe("1.0");
      expect(result.metadata.exportDate).toBeDefined();
      expect(result.metadata.counts.documents).toBe(1);
      expect(result.metadata.counts.chunks).toBe(1);
      expect(result.metadata.counts.topics).toBe(1);
      expect(result.metadata.counts.ratings).toBe(1);
      expect(result.documents).toHaveLength(1);
      expect(result.chunks).toHaveLength(1);
      expect(result.topics).toHaveLength(1);
      expect(result.ratings).toHaveLength(1);
    });

    it("should export empty database without error", () => {
      const emptyDb = createTestDb();
      const outputPath = join(tempDir, "empty-backup.json");
      const result = exportKnowledgeBase(emptyDb, outputPath);

      expect(result.metadata.counts.documents).toBe(0);
      expect(result.metadata.counts.chunks).toBe(0);
      emptyDb.close();
    });
  });

  describe("importFromBackup", () => {
    it("should restore data from a backup file", () => {
      const backupPath = join(tempDir, "backup.json");
      exportKnowledgeBase(db, backupPath);

      // Import into a fresh database
      const newDb = createTestDb();
      const result = importFromBackup(newDb, backupPath);

      expect(result.metadata.counts.documents).toBe(1);

      const docs = newDb.prepare("SELECT * FROM documents").all();
      expect(docs).toHaveLength(1);

      const topics = newDb.prepare("SELECT * FROM topics").all();
      expect(topics).toHaveLength(1);

      const chunks = newDb.prepare("SELECT * FROM chunks").all();
      expect(chunks).toHaveLength(1);

      const ratings = newDb.prepare("SELECT * FROM ratings").all();
      expect(ratings).toHaveLength(1);

      newDb.close();
    });

    it("should throw on invalid backup file", () => {
      const badPath = join(tempDir, "bad.json");
      writeFileSync(badPath, JSON.stringify({ noMetadata: true }), "utf-8");

      expect(() => importFromBackup(db, badPath)).toThrow("Invalid backup file");
    });

    it("should throw on missing file", () => {
      expect(() => importFromBackup(db, join(tempDir, "missing.json"))).toThrow();
    });

    it("should throw when backup is not an object", () => {
      const badPath = join(tempDir, "null.json");
      writeFileSync(badPath, "null", "utf-8");
      expect(() => importFromBackup(db, badPath)).toThrow("Invalid backup file");
    });

    it("should throw when documents is not an array", () => {
      const badPath = join(tempDir, "bad-docs.json");
      writeFileSync(
        badPath,
        JSON.stringify({
          metadata: { version: "1.0" },
          topics: [],
          documents: "not-array",
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, badPath)).toThrow();
    });

    it("should throw when a document is missing required fields", () => {
      const badPath = join(tempDir, "bad-doc-entry.json");
      writeFileSync(
        badPath,
        JSON.stringify({
          metadata: { version: "1.0" },
          topics: [],
          documents: [{ notAnId: true }],
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, badPath)).toThrow();
    });

    it("should throw when metadata.version is missing", () => {
      const badPath = join(tempDir, "no-version.json");
      writeFileSync(
        badPath,
        JSON.stringify({
          metadata: {},
          topics: [],
          documents: [],
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, badPath)).toThrow("missing metadata");
    });

    it("should handle older backups without content_hash", () => {
      const backupPath = join(tempDir, "old-backup.json");
      const oldData = {
        metadata: {
          version: "1.0",
          exportDate: new Date().toISOString(),
          counts: { documents: 1, chunks: 0, topics: 1, ratings: 0 },
        },
        topics: [
          {
            id: "topic-1",
            name: "React",
            description: "React docs",
            parent_id: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        documents: [
          {
            id: "doc-old",
            source_type: "library",
            library: "react",
            version: "17.0.0",
            topic_id: "topic-1",
            title: "Old Doc",
            content: "old",
            url: null,
            submitted_by: "manual",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        chunks: [],
        ratings: [],
      };
      writeFileSync(backupPath, JSON.stringify(oldData, null, 2), "utf-8");

      const newDb = createTestDb();
      expect(() => importFromBackup(newDb, backupPath)).not.toThrow();

      const docs = newDb.prepare("SELECT * FROM documents").all() as Record<string, unknown>[];
      expect(docs).toHaveLength(1);
      expect(docs[0].content_hash).toBeNull();
      newDb.close();
    });

    it("should preserve content_hash during round-trip", () => {
      db.prepare("UPDATE documents SET content_hash = ? WHERE id = ?").run("abc123", "doc-1");

      const backupPath = join(tempDir, "hash-backup.json");
      exportKnowledgeBase(db, backupPath);

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);

      const docs = newDb
        .prepare("SELECT content_hash FROM documents WHERE id = ?")
        .all("doc-1") as Record<string, unknown>[];
      expect(docs[0].content_hash).toBe("abc123");
      newDb.close();
    });
  });

  describe("chunk structure in backups", () => {
    const structureOf = (target: Database.Database): unknown =>
      target
        .prepare("SELECT heading_path, page_start, page_end FROM chunks WHERE id = 'chunk-1'")
        .get();

    it("round-trips the heading path and pages of a chunk", () => {
      db.prepare(
        "UPDATE chunks SET heading_path = ?, page_start = 2, page_end = 3 WHERE id = 'chunk-1'",
      ).run('["Hooks","Rules"]');
      const backupPath = join(tempDir, "structure.json");
      exportKnowledgeBase(db, backupPath);

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(structureOf(newDb)).toEqual({
        heading_path: '["Hooks","Rules"]',
        page_start: 2,
        page_end: 3,
      });
      newDb.close();
    });

    it("restores chunks of a backup written before the columns existed", () => {
      const backupPath = join(tempDir, "old-chunks.json");
      const data = exportKnowledgeBase(db, backupPath);
      for (const chunk of data.chunks) {
        delete chunk.heading_path;
        delete chunk.page_start;
        delete chunk.page_end;
      }
      writeFileSync(backupPath, JSON.stringify(data), "utf-8");

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(structureOf(newDb)).toEqual({ heading_path: null, page_start: null, page_end: null });
      newDb.close();
    });
  });

  describe("document lifecycle in backups", () => {
    const insertDoc = (target: Database.Database, id: string): void => {
      target
        .prepare(
          "INSERT INTO documents (id, source_type, title, content) VALUES (?, 'manual', ?, ?)",
        )
        .run(id, id, `content of ${id}`);
    };
    const supersede = (target: Database.Database, id: string, by: string | null): void => {
      target
        .prepare("UPDATE documents SET status = 'superseded', superseded_by = ? WHERE id = ?")
        .run(by, id);
    };
    const lifecycleOf = (target: Database.Database, id: string): unknown =>
      target
        .prepare("SELECT status, superseded_by, verified_at FROM documents WHERE id = ?")
        .get(id);

    it("round-trips status, replacement and verified time", () => {
      insertDoc(db, "doc-2");
      insertDoc(db, "doc-3");
      supersede(db, "doc-1", "doc-3");
      db.prepare(
        "UPDATE documents SET status = 'wrong', verified_at = '2030-01-02 03:04:05' WHERE id = 'doc-2'",
      ).run();
      const backupPath = join(tempDir, "lifecycle.json");
      exportKnowledgeBase(db, backupPath);

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(lifecycleOf(newDb, "doc-1")).toEqual({
        status: "superseded",
        superseded_by: "doc-3",
        verified_at: null,
      });
      expect(lifecycleOf(newDb, "doc-2")).toEqual({
        status: "wrong",
        superseded_by: null,
        verified_at: "2030-01-02 03:04:05",
      });
      expect(lifecycleOf(newDb, "doc-3")).toEqual({
        status: "current",
        superseded_by: null,
        verified_at: null,
      });
      newDb.close();
    });

    it("restores a pointer at a document that comes later in the backup, and a cycle-free chain", () => {
      insertDoc(db, "doc-0");
      insertDoc(db, "doc-2");
      supersede(db, "doc-0", "doc-1");
      supersede(db, "doc-1", "doc-2");
      const backupPath = join(tempDir, "chain.json");
      const data = exportKnowledgeBase(db, backupPath);
      data.documents.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      writeFileSync(backupPath, JSON.stringify(data), "utf-8");

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(lifecycleOf(newDb, "doc-0")).toMatchObject({ superseded_by: "doc-1" });
      expect(lifecycleOf(newDb, "doc-1")).toMatchObject({ superseded_by: "doc-2" });
      newDb.close();
    });

    it("defaults the lifecycle of a backup written before the columns existed", () => {
      const backupPath = join(tempDir, "old.json");
      const data = exportKnowledgeBase(db, backupPath);
      for (const doc of data.documents) {
        delete doc.status;
        delete doc.superseded_by;
        delete doc.verified_at;
      }
      writeFileSync(backupPath, JSON.stringify(data), "utf-8");

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(lifecycleOf(newDb, "doc-1")).toEqual({
        status: "current",
        superseded_by: null,
        verified_at: null,
      });
      newDb.close();
    });

    it("drops a pointer whose replacement is not in the backup or the database", () => {
      insertDoc(db, "doc-2");
      supersede(db, "doc-1", "doc-2");
      const backupPath = join(tempDir, "dangling.json");
      const data = exportKnowledgeBase(db, backupPath);
      data.documents = data.documents.filter((doc) => doc.id !== "doc-2");
      writeFileSync(backupPath, JSON.stringify(data), "utf-8");

      const newDb = createTestDb();
      importFromBackup(newDb, backupPath);
      expect(lifecycleOf(newDb, "doc-1")).toEqual({
        status: "superseded",
        superseded_by: null,
        verified_at: null,
      });
      newDb.close();
    });

    it("keeps a pointer from a document outside the backup at a restored document", () => {
      const backupPath = join(tempDir, "partial.json");
      exportKnowledgeBase(db, backupPath);
      insertDoc(db, "outside");
      insertDoc(db, "other");
      insertDoc(db, "unrelated");
      supersede(db, "outside", "doc-1");
      supersede(db, "unrelated", "other");

      importFromBackup(db, backupPath);
      expect(lifecycleOf(db, "outside")).toMatchObject({
        status: "superseded",
        superseded_by: "doc-1",
      });
      expect(lifecycleOf(db, "unrelated")).toMatchObject({ superseded_by: "other" });
    });

    it("the backup wins over the database for a restored document's own pointer", () => {
      insertDoc(db, "doc-2");
      insertDoc(db, "doc-3");
      supersede(db, "doc-1", "doc-2");
      const backupPath = join(tempDir, "own.json");
      exportKnowledgeBase(db, backupPath);
      supersede(db, "doc-1", "doc-3");

      importFromBackup(db, backupPath);
      expect(lifecycleOf(db, "doc-1")).toMatchObject({ superseded_by: "doc-2" });

      supersede(db, "doc-1", null);
      exportKnowledgeBase(db, backupPath);
      supersede(db, "doc-1", "doc-3");
      importFromBackup(db, backupPath);
      expect(lifecycleOf(db, "doc-1")).toMatchObject({
        status: "superseded",
        superseded_by: null,
      });
    });
  });

  describe("importFromBackup — validation errors", () => {
    it("should throw when backup is not an object", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(path, '"just a string"', "utf-8");
      expect(() => importFromBackup(db, path)).toThrow("expected an object");
    });

    it("should throw when required keys are missing", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(path, JSON.stringify({ metadata: {} }), "utf-8");
      expect(() => importFromBackup(db, path)).toThrow("missing topics");
    });

    it("should throw when documents is not an array", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(
        path,
        JSON.stringify({
          metadata: {},
          topics: [],
          documents: "not-array",
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, path)).toThrow("Failed to import");
    });

    it("should throw when a document lacks id or title", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(
        path,
        JSON.stringify({
          metadata: {},
          topics: [],
          documents: [{ noId: true }],
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, path)).toThrow("Failed to import");
    });

    it("should throw when metadata version is missing", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(
        path,
        JSON.stringify({
          metadata: {},
          topics: [],
          documents: [{ id: "d1", title: "t1" }],
          chunks: [],
          ratings: [],
        }),
        "utf-8",
      );
      expect(() => importFromBackup(db, path)).toThrow("missing metadata");
    });

    it("should wrap non-DatabaseError exceptions", () => {
      const path = join(tempDir, "bad.json");
      writeFileSync(path, "NOT VALID JSON", "utf-8");
      expect(() => importFromBackup(db, path)).toThrow("Failed to import");
    });
  });
});
