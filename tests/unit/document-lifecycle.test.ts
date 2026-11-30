import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import {
  deleteDocument,
  getDocument,
  listDocuments,
  countDocuments,
  markDocument,
  sqliteTimestamp,
  updateDocument,
} from "../../src/core/documents.js";
import { onEvent } from "../../src/core/events.js";
import { indexDocument } from "../../src/core/indexing.js";
import { addTagsToDocument, getDocumentsByTag } from "../../src/core/tags.js";
import { rollbackToVersion } from "../../src/core/versioning.js";
import { DocumentNotFoundError, ValidationError } from "../../src/errors.js";
import { initLogger } from "../../src/logger.js";
import { createTestDbWithVec } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";

initLogger("silent");

let db: Database.Database;
let provider: MockEmbeddingProvider;

beforeEach(() => {
  db = createTestDbWithVec();
  provider = new MockEmbeddingProvider();
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

async function add(title: string, url?: string, content?: string): Promise<string> {
  const doc = await indexDocument(db, provider, {
    title,
    content: content ?? `${title} first content`,
    sourceType: "manual",
    library: "lib",
    version: "1.0",
    url,
  });
  return doc.id;
}

function lifecycle(id: string): { status: string; supersededBy: string | null; verified: boolean } {
  const doc = getDocument(db, id);
  return { status: doc.status, supersededBy: doc.supersededBy, verified: doc.verifiedAt !== null };
}

function expectValidation(fn: () => unknown, message: string | RegExp): void {
  expect(fn).toThrow(ValidationError);
  expect(fn).toThrow(message);
}

describe("sqliteTimestamp", () => {
  it("formats a date like SQLite datetime('now')", () => {
    expect(sqliteTimestamp(new Date("2024-03-05T07:08:09.123Z"))).toBe("2024-03-05 07:08:09");
  });

  it("defaults to the current time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-02T03:04:05Z"));
    expect(sqliteTimestamp()).toBe("2030-01-02 03:04:05");
  });
});

describe("markDocument", () => {
  it("indexes a new document as current, unverified and without a replacement", async () => {
    const id = await add("A");
    expect(getDocument(db, id)).toMatchObject({
      status: "current",
      supersededBy: null,
      verifiedAt: null,
    });
  });

  it.each(["current", "superseded", "wrong"] as const)("sets status %s", async (status) => {
    const id = await add("A");
    expect(markDocument(db, id, { status }).status).toBe(status);
    expect(getDocument(db, id).supersededBy).toBeNull();
  });

  it("supersededBy alone implies status superseded", async () => {
    const a = await add("A");
    const b = await add("B");
    expect(markDocument(db, a, { supersededBy: b })).toMatchObject({
      status: "superseded",
      supersededBy: b,
    });
    expect(lifecycle(b).status).toBe("current");
  });

  it("accepts supersededBy together with status superseded", async () => {
    const a = await add("A");
    const b = await add("B");
    expect(markDocument(db, a, { status: "superseded", supersededBy: b }).supersededBy).toBe(b);
  });

  it.each(["current", "wrong"] as const)("rejects supersededBy with status %s", async (status) => {
    const a = await add("A");
    const b = await add("B");
    expectValidation(
      () => markDocument(db, a, { status, supersededBy: b }),
      "supersededBy can only be set with status superseded",
    );
    expect(lifecycle(a)).toEqual({ status: "current", supersededBy: null, verified: false });
  });

  it("rejects a document superseding itself", async () => {
    const a = await add("A");
    expectValidation(
      () => markDocument(db, a, { supersededBy: a }),
      "A document cannot supersede itself",
    );
  });

  it("throws DocumentNotFoundError for an unknown replacement, naming it", async () => {
    const a = await add("A");
    expect(() => markDocument(db, a, { supersededBy: "missing-id" })).toThrow(
      DocumentNotFoundError,
    );
    expect(() => markDocument(db, a, { supersededBy: "missing-id" })).toThrow("missing-id");
    expect(lifecycle(a).status).toBe("current");
  });

  it("throws DocumentNotFoundError for an unknown document", () => {
    expect(() => markDocument(db, "nope", { status: "wrong" })).toThrow(DocumentNotFoundError);
  });

  it("checks the document before the input", () => {
    expect(() => markDocument(db, "nope", {})).toThrow(DocumentNotFoundError);
  });

  it("rejects a two-document cycle", async () => {
    const a = await add("A");
    const b = await add("B");
    markDocument(db, a, { supersededBy: b });
    expectValidation(() => markDocument(db, b, { supersededBy: a }), `${b} -> ${a} -> ${b}`);
    expect(lifecycle(b).status).toBe("current");
  });

  it("rejects a three-document cycle", async () => {
    const a = await add("A");
    const b = await add("B");
    const c = await add("C");
    markDocument(db, a, { supersededBy: b });
    markDocument(db, b, { supersededBy: c });
    expectValidation(() => markDocument(db, c, { supersededBy: a }), /Supersede cycle/);
    expect(lifecycle(c)).toEqual({ status: "current", supersededBy: null, verified: false });
  });

  it("allows a chain and re-pointing at another replacement", async () => {
    const a = await add("A");
    const b = await add("B");
    const c = await add("C");
    markDocument(db, b, { supersededBy: c });
    markDocument(db, a, { supersededBy: b });
    expect(markDocument(db, a, { supersededBy: c }).supersededBy).toBe(c);
  });

  it("clears the replacement with null and keeps status superseded", async () => {
    const a = await add("A");
    const b = await add("B");
    markDocument(db, a, { supersededBy: b });
    expect(markDocument(db, a, { supersededBy: null })).toMatchObject({
      status: "superseded",
      supersededBy: null,
    });
  });

  it("accepts supersededBy null on a document that is not superseded", async () => {
    const a = await add("A");
    expect(markDocument(db, a, { supersededBy: null }).status).toBe("current");
  });

  it.each(["current", "wrong"] as const)(
    "clears the replacement when the status becomes %s",
    async (status) => {
      const a = await add("A");
      const b = await add("B");
      markDocument(db, a, { supersededBy: b });
      expect(markDocument(db, a, { status })).toMatchObject({ status, supersededBy: null });
    },
  );

  it("keeps the replacement when only verified changes", async () => {
    const a = await add("A");
    const b = await add("B");
    markDocument(db, a, { supersededBy: b });
    expect(markDocument(db, a, { verified: true })).toMatchObject({
      status: "superseded",
      supersededBy: b,
    });
    expect(markDocument(db, a, { status: "superseded" }).supersededBy).toBe(b);
  });

  it("deleting the replacement clears the pointer and keeps the status", async () => {
    const a = await add("A");
    const b = await add("B");
    markDocument(db, a, { supersededBy: b });
    deleteDocument(db, b);
    expect(lifecycle(a)).toEqual({ status: "superseded", supersededBy: null, verified: false });
  });

  it("verified true records the time, false clears it, undefined keeps it", async () => {
    const a = await add("A");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-05-06T07:08:09Z"));
    expect(markDocument(db, a, { verified: true }).verifiedAt).toBe("2031-05-06 07:08:09");
    vi.setSystemTime(new Date("2032-01-01T00:00:00Z"));
    expect(markDocument(db, a, { status: "wrong" }).verifiedAt).toBe("2031-05-06 07:08:09");
    expect(markDocument(db, a, { verified: false }).verifiedAt).toBeNull();
    expect(markDocument(db, a, { verified: false }).verifiedAt).toBeNull();
  });

  it("verified true twice records two times", async () => {
    const a = await add("A");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-05-06T07:08:09Z"));
    const first = markDocument(db, a, { verified: true }).verifiedAt;
    vi.setSystemTime(new Date("2031-05-07T07:08:09Z"));
    const second = markDocument(db, a, { verified: true }).verifiedAt;
    expect(first).toBe("2031-05-06 07:08:09");
    expect(second).toBe("2031-05-07 07:08:09");
  });

  it("does not touch updated_at and saves no version", async () => {
    const a = await add("A");
    db.prepare("UPDATE documents SET updated_at = '2001-01-01 00:00:00' WHERE id = ?").run(a);
    markDocument(db, a, { status: "wrong", verified: true });
    expect(getDocument(db, a).updatedAt).toBe("2001-01-01 00:00:00");
    const versions = db.prepare("SELECT COUNT(*) AS n FROM document_versions").get() as {
      n: number;
    };
    expect(versions.n).toBe(0);
  });

  it("emits document.updated with the document's metadata and lifecycle", async () => {
    const a = await add("A");
    const b = await add("B");
    const events: Array<[string, Record<string, unknown>]> = [];
    const off = onEvent((_db, event, data) => {
      events.push([event, data]);
    });
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2031-05-06T07:08:09Z"));
      markDocument(db, a, { supersededBy: b, verified: true });
    } finally {
      off();
    }
    expect(events).toEqual([
      [
        "document.updated",
        {
          documentId: a,
          title: "A",
          library: "lib",
          version: "1.0",
          status: "superseded",
          supersededBy: b,
          verifiedAt: "2031-05-06 07:08:09",
        },
      ],
    ]);
  });

  it("rejects input with nothing to mark", async () => {
    const a = await add("A");
    expectValidation(
      () => markDocument(db, a, {}),
      "Nothing to mark: give status, supersededBy or verified",
    );
    expectValidation(
      () => markDocument(db, a, { status: undefined, supersededBy: undefined }),
      /Nothing to mark/,
    );
  });
});

describe("document status in listings", () => {
  it("filters listDocuments and countDocuments by status", async () => {
    const a = await add("A");
    const b = await add("B");
    await add("C");
    markDocument(db, a, { supersededBy: b });
    markDocument(db, b, { status: "wrong" });

    expect(listDocuments(db, { status: "superseded" }).map((d) => d.id)).toEqual([a]);
    expect(listDocuments(db, { status: "wrong" }).map((d) => d.id)).toEqual([b]);
    expect(countDocuments(db, { status: "current" })).toBe(1);
    expect(countDocuments(db)).toBe(3);
    expect(listDocuments(db).find((d) => d.id === a)?.supersededBy).toBe(b);
  });

  it("getDocumentsByTag returns the lifecycle fields", async () => {
    const a = await add("A");
    addTagsToDocument(db, a, ["guide"]);
    markDocument(db, a, { status: "wrong", verified: true });
    const [doc] = getDocumentsByTag(db, ["guide"]);
    expect(doc).toMatchObject({ id: a, status: "wrong", supersededBy: null });
    expect(doc?.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe("verified time and content changes", () => {
  it("a content change clears verified_at and keeps the status", async () => {
    const a = await add("A");
    markDocument(db, a, { status: "wrong", verified: true });
    const updated = await updateDocument(db, provider, a, { content: "Completely new content" });
    expect(updated.verifiedAt).toBeNull();
    expect(updated.status).toBe("wrong");
  });

  it("a title or metadata change keeps verified_at", async () => {
    const a = await add("A");
    const verifiedAt = markDocument(db, a, { verified: true }).verifiedAt;
    const renamed = await updateDocument(db, provider, a, { title: "A renamed" });
    expect(renamed.verifiedAt).toBe(verifiedAt);
    const moved = await updateDocument(db, provider, a, { metadata: { library: "other" } });
    expect(moved.verifiedAt).toBe(verifiedAt);
  });

  it("an update with the same content keeps verified_at", async () => {
    const a = await add("A");
    const verifiedAt = markDocument(db, a, { verified: true }).verifiedAt;
    const same = await updateDocument(db, provider, a, { content: "A first content" });
    expect(same.verifiedAt).toBe(verifiedAt);
  });

  it("a rollback clears verified_at", async () => {
    const a = await add("A");
    await updateDocument(db, provider, a, { content: "Second content of the document" });
    markDocument(db, a, { verified: true });
    await rollbackToVersion(db, provider, a, 1);
    expect(getDocument(db, a).content).toBe("A first content");
    expect(getDocument(db, a).verifiedAt).toBeNull();
  });
});

describe("lifecycle carried across re-indexing by URL", () => {
  const URL_A = "/notes/a.md";
  const URL_B = "/notes/b.md";

  it("points a superseded document at the re-indexed replacement", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });

    const b2 = await add("B", URL_B, "B changed content");
    expect(b2).not.toBe(b);
    expect(lifecycle(a)).toEqual({ status: "superseded", supersededBy: b2, verified: false });
    expect(lifecycle(b2)).toEqual({ status: "current", supersededBy: null, verified: false });
  });

  it("keeps a wrong document wrong after its source changes", async () => {
    const a = await add("A", URL_A);
    markDocument(db, a, { status: "wrong" });
    const a2 = await add("A", URL_A, "A changed content");
    expect(lifecycle(a2)).toEqual({ status: "wrong", supersededBy: null, verified: false });
  });

  it("keeps status and replacement of a superseded document whose own source changes", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    const a2 = await add("A", URL_A, "A changed content");
    expect(lifecycle(a2)).toEqual({ status: "superseded", supersededBy: b, verified: false });
  });

  it("keeps the status with a null pointer when the replacement is deleted meanwhile", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    const embedBatch = provider.embedBatch.bind(provider);
    vi.spyOn(provider, "embedBatch").mockImplementationOnce((texts) => {
      deleteDocument(db, b);
      return embedBatch(texts);
    });
    const a2 = await add("A", URL_A, "A changed content");
    expect(lifecycle(a2)).toEqual({ status: "superseded", supersededBy: null, verified: false });
  });

  it("does not carry verified_at to the re-indexed document", async () => {
    const a = await add("A", URL_A);
    markDocument(db, a, { verified: true });
    const a2 = await add("A", URL_A, "A changed content");
    expect(getDocument(db, a2).verifiedAt).toBeNull();
  });

  it("re-points several referrers and leaves unrelated documents alone", async () => {
    const b = await add("B", URL_B);
    const a1 = await add("A1");
    const a2 = await add("A2");
    const other = await add("Other");
    const unrelated = await add("Unrelated");
    markDocument(db, a1, { supersededBy: b });
    markDocument(db, a2, { supersededBy: b, verified: true });
    markDocument(db, unrelated, { supersededBy: other });
    const nullPointer = await add("Null pointer");
    markDocument(db, nullPointer, { status: "superseded" });

    const b2 = await add("B", URL_B, "B changed content");
    expect(lifecycle(a1).supersededBy).toBe(b2);
    expect(lifecycle(a2)).toEqual({ status: "superseded", supersededBy: b2, verified: true });
    expect(lifecycle(unrelated).supersededBy).toBe(other);
    expect(lifecycle(nullPointer).supersededBy).toBeNull();
  });

  it("touches nothing when the content is unchanged", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    markDocument(db, b, { status: "wrong", verified: true });
    const verifiedAt = getDocument(db, b).verifiedAt;

    const again = await indexDocument(db, provider, {
      title: "B",
      content: "B first content",
      sourceType: "manual",
      url: URL_B,
    });
    expect(again).toEqual({ id: b, chunkCount: 0 });
    expect(lifecycle(a).supersededBy).toBe(b);
    expect(getDocument(db, b)).toMatchObject({ status: "wrong", verifiedAt });
  });

  it("leaves a referrer alone that was marked current during re-indexing", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    const embedBatch = provider.embedBatch.bind(provider);
    vi.spyOn(provider, "embedBatch").mockImplementationOnce((texts) => {
      markDocument(db, a, { status: "current" });
      return embedBatch(texts);
    });
    await add("B", URL_B, "B changed content");
    expect(lifecycle(a)).toEqual({ status: "current", supersededBy: null, verified: false });
  });

  it("leaves a referrer alone that was given another replacement during re-indexing", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    const c = await add("C");
    markDocument(db, a, { supersededBy: b });
    const embedBatch = provider.embedBatch.bind(provider);
    vi.spyOn(provider, "embedBatch").mockImplementationOnce((texts) => {
      markDocument(db, a, { supersededBy: c });
      return embedBatch(texts);
    });
    await add("B", URL_B, "B changed content");
    expect(lifecycle(a).supersededBy).toBe(c);
  });

  it("does not re-point a referrer that would close a cycle", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    const c = await add("C");
    markDocument(db, b, { supersededBy: c });
    markDocument(db, a, { supersededBy: b });
    const embedBatch = provider.embedBatch.bind(provider);
    vi.spyOn(provider, "embedBatch").mockImplementationOnce((texts) => {
      markDocument(db, c, { supersededBy: a });
      return embedBatch(texts);
    });
    const b2 = await add("B", URL_B, "B changed content");
    expect(lifecycle(b2)).toEqual({ status: "superseded", supersededBy: c, verified: false });
    expect(lifecycle(c).supersededBy).toBe(a);
    expect(lifecycle(a)).toEqual({ status: "superseded", supersededBy: null, verified: false });
  });

  it("re-points a referrer when the carried chain already loops elsewhere", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    const c = await add("C");
    const d = await add("D");
    markDocument(db, c, { supersededBy: d });
    markDocument(db, b, { supersededBy: c });
    markDocument(db, a, { supersededBy: b });
    db.prepare("UPDATE documents SET status = 'superseded', superseded_by = ? WHERE id = ?").run(
      c,
      d,
    );
    const b2 = await add("B", URL_B, "B changed content");
    expect(lifecycle(b2).supersededBy).toBe(c);
    expect(lifecycle(a).supersededBy).toBe(b2);
  });

  it("ignores a referrer that was deleted during re-indexing", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    const embedBatch = provider.embedBatch.bind(provider);
    vi.spyOn(provider, "embedBatch").mockImplementationOnce((texts) => {
      deleteDocument(db, a);
      return embedBatch(texts);
    });
    const b2 = await add("B", URL_B, "B changed content");
    expect(lifecycle(b2).status).toBe("current");
  });

  it("leaves referrers superseded with a null pointer when embedding fails", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    vi.spyOn(provider, "embedBatch").mockRejectedValueOnce(new Error("embedding failed"));
    await expect(add("B", URL_B, "B changed content")).rejects.toThrow("embedding failed");
    expect(lifecycle(a)).toEqual({ status: "superseded", supersededBy: null, verified: false });
  });

  it("carries the lifecycle through a chain of re-indexed documents", async () => {
    const a = await add("A", URL_A);
    const b = await add("B", URL_B);
    markDocument(db, a, { supersededBy: b });
    const b2 = await add("B", URL_B, "B second content");
    const a2 = await add("A", URL_A, "A second content");
    const b3 = await add("B", URL_B, "B third content");
    expect(lifecycle(a2)).toEqual({ status: "superseded", supersededBy: b3, verified: false });
    expect(b3).not.toBe(b2);
  });

  it("does not carry the lifecycle to a document without a URL", async () => {
    const a = await add("A");
    markDocument(db, a, { status: "wrong" });
    deleteDocument(db, a);
    const again = await add("A");
    expect(lifecycle(again).status).toBe("current");
  });
});
