/**
 * Reranking, document status and confidence in searchDocuments. The hybrid path runs on a
 * real sqlite-vec table with chosen vectors; the keyword path on a database without one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDatabase } from "../../src/db/connection.js";
import { createVectorTable, runMigrations } from "../../src/db/schema.js";
import {
  SUPERSEDED_PENALTY,
  getRelatedChunks,
  searchDocuments,
  type SearchOptions,
  type SearchResponse,
} from "../../src/core/search.js";
import type { DocumentStatus } from "../../src/core/documents.js";
import { RerankerError } from "../../src/errors.js";
import { initLogger } from "../../src/logger.js";
import type { EmbeddingProvider } from "../../src/providers/embedding.js";
import type { Reranker } from "../../src/providers/reranker.js";
import { createTestDb } from "../fixtures/test-db.js";

initLogger("silent");

/** Three search terms, none of which is in any seeded chunk or title. */
const QUERY = "alpha beta gamma";

const provider: EmbeddingProvider = {
  name: "fixed",
  dimensions: 4,
  embed: () => Promise.resolve([1, 0, 0, 0]),
  embedBatch: (texts) => Promise.resolve(texts.map(() => [1, 0, 0, 0])),
};

/** A unit vector whose distance from the query vector grows with `rank`. */
function vectorAt(rank: number): Buffer {
  const angle = 0.05 + rank * 0.1;
  return Buffer.from(new Float32Array([Math.cos(angle), Math.sin(angle), 0, 0]).buffer);
}

interface Seed {
  /** Document ID (default: the chunk ID). */
  doc?: string;
  title?: string;
  content?: string;
  status?: DocumentStatus;
  supersededBy?: string;
  verifiedAt?: string;
}

function insertDocument(db: Database.Database, id: string, seed: Seed): void {
  db.prepare(
    `INSERT OR IGNORE INTO documents (id, title, content, source_type, status, verified_at)
     VALUES (?, ?, '', 'manual', ?, ?)`,
  ).run(id, seed.title ?? `Doc ${id}`, seed.status ?? "current", seed.verifiedAt ?? null);
}

interface FakeReranker {
  name: string;
  model: string;
  score: ReturnType<typeof vi.fn<Reranker["score"]>>;
}

/**
 * Fake reranker: the probability of a passage is the one given for the chunk ID it contains
 * (every seeded chunk starts with its ID), else 0.
 */
function fakeReranker(probabilities: Record<string, number>): FakeReranker {
  return {
    name: "fake",
    model: "fake-model",
    score: vi.fn<Reranker["score"]>((_query, passages) =>
      Promise.resolve(
        passages.map((p) => {
          const id = Object.keys(probabilities).find((key) => p.includes(`${key} `));
          return id === undefined ? 0 : probabilities[id]!;
        }),
      ),
    ),
  };
}

const ids = (response: SearchResponse): string[] => response.results.map((r) => r.chunkId);

describe("hybrid search", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createDatabase(":memory:");
    runMigrations(db);
    createVectorTable(db, provider);
  });

  afterEach(() => {
    db.close();
  });

  /** Chunks in vector-distance order: the first is the nearest to every query. */
  function seed(chunks: Array<[string, Seed?]>): void {
    chunks.forEach(([id, s = {}], rank) => {
      const doc = s.doc ?? id;
      insertDocument(db, doc, s);
      db.prepare(
        "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)",
      ).run(id, doc, s.content ?? `${id} plain filler text`, rank);
      db.prepare("INSERT INTO chunk_embeddings (chunk_id, embedding) VALUES (?, ?)").run(
        id,
        vectorAt(rank),
      );
    });
    for (const [id, s = {}] of chunks) {
      if (s.supersededBy !== undefined) {
        db.prepare("UPDATE documents SET superseded_by = ? WHERE id = ?").run(
          s.supersededBy,
          s.doc ?? id,
        );
      }
    }
  }

  function search(options: Partial<SearchOptions> = {}): Promise<SearchResponse> {
    return searchDocuments(db, provider, { query: QUERY, analyticsEnabled: false, ...options });
  }

  const SIX: Array<[string]> = [["c0"], ["c1"], ["c2"], ["c3"], ["c4"], ["c5"]];
  const HYBRID_ORDER = ["c0", "c1", "c2", "c3", "c4", "c5"];

  describe("reranking", () => {
    it.each(["alpha", "alpha beta", "how to alpha beta", "alpha -> beta ++"])(
      "does not rerank the short query %j",
      async (query) => {
        seed(SIX);
        const reranker = fakeReranker({ c5: 0.99 });
        const response = await search({ query, reranker });
        expect(reranker.score).not.toHaveBeenCalled();
        expect(ids(response)).toEqual(HYBRID_ORDER);
        expect(response.reranked).toBe(false);
        expect(response.results.every((r) => r.relevance?.rerankScore === null)).toBe(true);
      },
    );

    it("reranks a query of exactly three terms", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c5: 0.99 });
      const response = await search({ reranker });
      expect(reranker.score).toHaveBeenCalledTimes(1);
      expect(reranker.score.mock.calls[0]![0]).toBe(QUERY);
      expect(ids(response)[0]).toBe("c5");
      expect(response.reranked).toBe(true);
    });

    it("passes the title-prefixed chunk text, as it is embedded", async () => {
      seed([["c0", { title: "Widget Manual" }]]);
      const reranker = fakeReranker({});
      await search({ reranker });
      expect(reranker.score.mock.calls[0]![1]).toEqual(["Widget Manual\n\nc0 plain filler text"]);
    });

    it("keeps the hybrid order when every score is low", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c0: 0.001, c1: 0.009, c2: 0.0001, c3: 0.005, c5: 0.0099 });
      const response = await search({ reranker });
      expect(ids(response)).toEqual(HYBRID_ORDER);
      expect(response.reranked).toBe(true);
      expect(response.confidence).toBe("none");
    });

    it("orders high then medium by probability, ahead of low in hybrid order", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c0: 0.001, c1: 0.3, c2: 0.02, c3: 0.9, c4: 0.05, c5: 0.005 });
      const response = await search({ reranker });
      expect(ids(response)).toEqual(["c3", "c1", "c4", "c2", "c0", "c5"]);
      expect(response.confidence).toBe("high");
      expect(response.results.map((r) => r.relevance?.level)).toEqual([
        "high",
        "high",
        "medium",
        "medium",
        "low",
        "low",
      ]);
    });

    it("keeps equal probabilities in hybrid order", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c4: 0.5, c2: 0.5, c5: 0.5 });
      expect(ids(await search({ reranker }))).toEqual(["c2", "c4", "c5", "c0", "c1", "c3"]);
    });

    it("leaves every score as the hybrid score and records the probability", async () => {
      seed(SIX);
      const plain = await search();
      const reranker = fakeReranker({ c3: 0.9, c1: 0.3 });
      const reranked = await search({ reranker });
      const hybridScore = new Map(plain.results.map((r) => [r.chunkId, r.score]));
      for (const r of reranked.results) {
        expect(r.score).toBe(hybridScore.get(r.chunkId));
      }
      const top = reranked.results[0]!;
      expect(top.chunkId).toBe("c3");
      expect(top.scoreExplanation.boostFactors).toContain("rerank:0.9000");
      expect(top.relevance?.rerankScore).toBe(0.9);
    });

    it("reranks only the first rerankTopN and leaves the tail in hybrid order", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c2: 0.9, c5: 0.99 });
      const response = await search({ reranker, rerankTopN: 3 });
      expect(reranker.score.mock.calls[0]![1]).toHaveLength(3);
      expect(ids(response)).toEqual(["c2", "c0", "c1", "c3", "c4", "c5"]);
      expect(response.results.map((r) => r.relevance?.rerankScore)).toEqual([
        0.9,
        0,
        0,
        null,
        null,
        null,
      ]);
      expect(response.results[5]!.scoreExplanation.boostFactors).toEqual([]);
    });

    it("scores twenty results when rerankTopN is not given", async () => {
      seed(Array.from({ length: 25 }, (_, i): [string] => [`c${String(i).padStart(2, "0")}`]));
      const reranker = fakeReranker({});
      await search({ reranker, limit: 25 });
      expect(reranker.score.mock.calls[0]![1]).toHaveLength(20);
    });

    it("scores every candidate when rerankTopN is larger than the candidate count", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c5: 0.9 });
      const response = await search({ reranker, rerankTopN: 100 });
      expect(reranker.score.mock.calls[0]![1]).toHaveLength(6);
      expect(ids(response)[0]).toBe("c5");
    });

    it("scores one result with rerankTopN 1", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c0: 0.9, c5: 0.99 });
      const response = await search({ reranker, rerankTopN: 1 });
      expect(reranker.score.mock.calls[0]![1]).toHaveLength(1);
      expect(ids(response)).toEqual(HYBRID_ORDER);
      expect(response.reranked).toBe(true);
    });

    it("fills the pool to rerankTopN when the page is smaller", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c5: 0.99 });
      const response = await search({ reranker, rerankTopN: 6, limit: 1 });
      expect(reranker.score.mock.calls[0]![1]).toHaveLength(6);
      expect(ids(response)).toEqual(["c5"]);
    });

    it("applies the per-document cap before the pool is filled", async () => {
      seed([
        ["a0", { doc: "A" }],
        ["a1", { doc: "A" }],
        ["a2", { doc: "A" }],
        ["b0", { doc: "B" }],
        ["c0", { doc: "C" }],
      ]);
      const reranker = fakeReranker({ b0: 0.9 });
      const response = await search({ reranker, rerankTopN: 2, maxChunksPerDocument: 1 });
      const passages = reranker.score.mock.calls[0]![1];
      expect(passages.map((p) => p.split("\n\n")[1]!.slice(0, 2))).toEqual(["a0", "b0"]);
      expect(ids(response)).toEqual(["b0", "a0", "c0"]);
    });

    it("does not mark a page behind the pool as reranked", async () => {
      seed(SIX);
      const reranker = fakeReranker({ c1: 0.9 });
      const response = await search({ reranker, rerankTopN: 3, offset: 3, limit: 3 });
      expect(ids(response)).toEqual(["c3", "c4", "c5"]);
      expect(response.reranked).toBe(false);
      expect(response.confidence).toBe("low");
    });

    it("marks a page that holds pool and tail hits as reranked, and keeps low", async () => {
      seed(SIX);
      const reranker = fakeReranker({});
      const response = await search({ reranker, rerankTopN: 2, limit: 6 });
      expect(response.reranked).toBe(true);
      expect(response.results.filter((r) => r.relevance?.rerankScore !== null)).toHaveLength(2);
      expect(response.confidence).toBe("low");
    });

    it("does not call the reranker when there are no candidates", async () => {
      const reranker = fakeReranker({});
      const response = await search({ reranker });
      expect(reranker.score).not.toHaveBeenCalled();
      expect(response).toMatchObject({ results: [], confidence: "none", reranked: false });
    });

    it("fails the search when the reranker fails", async () => {
      seed(SIX);
      const reranker = fakeReranker({});
      reranker.score.mockRejectedValue(new RerankerError("model missing"));
      await expect(search({ reranker })).rejects.toBeInstanceOf(RerankerError);
    });

    it("fails the search when the reranker returns the wrong number of scores", async () => {
      seed(SIX);
      const reranker = fakeReranker({});
      reranker.score.mockResolvedValue([0.5]);
      await expect(search({ reranker })).rejects.toThrow(/1 scores for 6 passages/);
    });

    it("ignores diversity when it reranks", async () => {
      seed(SIX);
      const probabilities = { c3: 0.9, c1: 0.3 };
      const without = await search({ reranker: fakeReranker(probabilities) });
      const withDiversity = await search({ reranker: fakeReranker(probabilities), diversity: 0.9 });
      expect(ids(withDiversity)).toEqual(ids(without));
    });

    it("still applies diversity when it does not rerank", async () => {
      seed(SIX);
      const response = await search({ query: "alpha", reranker: fakeReranker({}), diversity: 0.9 });
      expect(ids(response)).not.toEqual(HYBRID_ORDER);
      expect([...ids(response)].sort()).toEqual(HYBRID_ORDER);
    });
  });

  describe("confidence", () => {
    it("is none for no results", async () => {
      expect(await search()).toMatchObject({ confidence: "none", reranked: false, results: [] });
    });

    it("is low, not none, without a reranker when no term matches", async () => {
      seed(SIX);
      const response = await search();
      expect(response.confidence).toBe("low");
      expect(response.results[0]!.relevance).toEqual({
        level: "low",
        termCoverage: 0,
        titleCoverage: 0,
        rerankScore: null,
      });
    });

    it("is medium from a partial term match and high from a full one", async () => {
      seed([["c0", { content: "c0 covers alpha only" }], ["c1"]]);
      expect((await search({ query: "alpha beta" })).confidence).toBe("medium");
      seed([["c2", { content: "c2 covers alpha and beta and gamma" }]]);
      const response = await search();
      expect(response.confidence).toBe("high");
      expect(response.results.find((r) => r.chunkId === "c2")?.relevance).toMatchObject({
        level: "high",
        termCoverage: 1,
      });
    });

    it("is high when the reranker verifies a hit that shares no term with the query", async () => {
      seed(SIX);
      const response = await search({ reranker: fakeReranker({ c2: 0.4 }) });
      expect(response.confidence).toBe("high");
      expect(response.results[0]!.relevance).toMatchObject({ level: "high", termCoverage: 0 });
    });
  });

  describe("document status", () => {
    it("leaves out wrong documents from results and totals", async () => {
      seed([["c0", { status: "wrong" }], ["c1"], ["c2"]]);
      const response = await search();
      expect(ids(response)).toEqual(["c1", "c2"]);
      expect(response.totalCount).toBe(2);
    });

    it("includes wrong documents with documentStatus any", async () => {
      seed([["c0", { status: "wrong" }], ["c1"]]);
      const response = await search({ documentStatus: "any" });
      expect(ids(response)).toEqual(["c0", "c1"]);
      expect(response.totalCount).toBe(2);
      expect(response.results[0]!.status).toBe("wrong");
    });

    it("halves the score of superseded documents, which changes the order", async () => {
      seed([["c0", { status: "superseded", supersededBy: "c2" }], ["c1"], ["c2"]]);
      const any = await search({ documentStatus: "any" });
      const response = await search();
      expect(ids(any)).toEqual(["c0", "c1", "c2"]);
      expect(ids(response)).toEqual(["c1", "c2", "c0"]);
      const superseded = response.results[2]!;
      expect(superseded.score).toBeCloseTo(any.results[0]!.score * SUPERSEDED_PENALTY, 10);
      expect(superseded.scoreExplanation.boostFactors).toEqual(["superseded:x0.5"]);
      expect(any.results[0]!.scoreExplanation.boostFactors).toEqual([]);
    });

    it("moves a superseded hit with a negative vector score further down", async () => {
      const chunks: Array<[string, Seed?]> = Array.from({ length: 15 }, (_, i) => [`c${i}`]);
      chunks[14] = ["c14", { status: "superseded" }];
      seed(chunks);
      const any = await search({ documentStatus: "any", limit: 15 });
      const response = await search({ limit: 15 });
      const unpenalized = any.results.find((r) => r.chunkId === "c14")!;
      const penalized = response.results.find((r) => r.chunkId === "c14")!;
      expect(unpenalized.score).toBeLessThan(0);
      expect(penalized.score).toBeCloseTo(unpenalized.score / SUPERSEDED_PENALTY, 10);
      expect(ids(response).at(-1)).toBe("c14");
    });

    it("carries status, supersededBy and verifiedAt on each hit", async () => {
      seed([
        ["c0", { status: "superseded", supersededBy: "c1" }],
        ["c1", { verifiedAt: "2026-01-02 03:04:05" }],
      ]);
      const response = await search();
      expect(response.results.find((r) => r.chunkId === "c0")).toMatchObject({
        status: "superseded",
        supersededBy: "c1",
        verifiedAt: null,
      });
      expect(response.results.find((r) => r.chunkId === "c1")).toMatchObject({
        status: "current",
        supersededBy: null,
        verifiedAt: "2026-01-02 03:04:05",
      });
    });

    it("drops a superseded hit one rerank bucket and keeps its raw rerankScore", async () => {
      seed([["c0", { status: "superseded" }], ["c1"], ["c2"]]);
      const probabilities = { c0: 0.4, c1: 0.3, c2: 0.02 };
      const response = await search({ reranker: fakeReranker(probabilities) });
      expect(ids(response)).toEqual(["c1", "c0", "c2"]);
      const superseded = response.results[1]!;
      expect(superseded.relevance?.rerankScore).toBe(0.4);
      expect(superseded.scoreExplanation.boostFactors).toEqual([
        "superseded:x0.5",
        "rerank:0.4000",
      ]);

      const any = await search({ reranker: fakeReranker(probabilities), documentStatus: "any" });
      expect(ids(any)).toEqual(["c0", "c1", "c2"]);
    });

    it("leaves wrong documents out of related chunks unless asked", () => {
      seed([["c0"], ["c1", { status: "wrong" }], ["c2"], ["c3", { status: "wrong" }]]);
      db.prepare(
        "INSERT INTO document_links (id, source_id, target_id, link_type) VALUES ('l1', 'c0', 'c3', 'see_also')",
      ).run();
      const related = getRelatedChunks(db, { chunkId: "c0" });
      expect(related.chunks.map((c) => c.chunkId)).toEqual(["c2"]);
      expect(related.chunks[0]).toMatchObject({ status: "current", supersededBy: null });
      expect(related.chunks[0]!.relevance).toBeUndefined();

      const linked = getRelatedChunks(db, { chunkId: "c0", includeLinkedDocuments: true });
      expect(linked.chunks.map((c) => c.chunkId)).toEqual(["c2"]);

      const any = getRelatedChunks(db, { chunkId: "c0", documentStatus: "any" });
      expect(any.chunks.map((c) => c.chunkId).sort()).toEqual(["c1", "c2", "c3"]);
    });

    it("blends in a linked document that the nearest chunks do not hold", () => {
      seed([["c0"], ["c1"]]);
      insertDocument(db, "far", { status: "superseded" });
      db.prepare(
        "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES ('far-0', 'far', 'far text', 0)",
      ).run();
      db.prepare(
        "INSERT INTO document_links (id, source_id, target_id, link_type) VALUES ('l1', 'c0', 'far', 'see_also')",
      ).run();
      const linked = getRelatedChunks(db, { chunkId: "c0", includeLinkedDocuments: true });
      expect(linked.chunks.find((c) => c.chunkId === "far-0")).toMatchObject({
        documentId: "far",
        status: "superseded",
        scoreExplanation: { boostFactors: ["linked_document"] },
      });

      db.prepare("UPDATE documents SET status = 'wrong' WHERE id = 'far'").run();
      const options = { chunkId: "c0", includeLinkedDocuments: true };
      expect(getRelatedChunks(db, options).chunks.map((c) => c.chunkId)).toEqual(["c1"]);
      expect(
        getRelatedChunks(db, { ...options, documentStatus: "any" }).chunks.map((c) => c.chunkId),
      ).toContain("far-0");
    });
  });
});

describe("keyword search (no vector table)", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  /** Chunks that all hold the three query terms; earlier ones repeat them more often. */
  function seed(chunks: Array<[string, Seed?]>): void {
    chunks.forEach(([id, s = {}], rank) => {
      insertDocument(db, s.doc ?? id, s);
      const terms = `${QUERY} `.repeat(chunks.length - rank);
      db.prepare(
        "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)",
      ).run(id, s.doc ?? id, s.content ?? `${id} ${terms}`, rank);
    });
  }

  function search(options: Partial<SearchOptions> = {}): Promise<SearchResponse> {
    return searchDocuments(db, provider, { query: QUERY, analyticsEnabled: false, ...options });
  }

  const SIX: Array<[string]> = [["k0"], ["k1"], ["k2"], ["k3"], ["k4"], ["k5"]];

  it("reranks the hits of a first page whose rank is below rerankTopN", async () => {
    seed(SIX);
    const plain = ids(await search({ limit: 4 }));
    const reranker = fakeReranker({ [plain[1]!]: 0.9, [plain[3]!]: 0.99 });
    const response = await search({ reranker, rerankTopN: 2, limit: 4 });
    expect(reranker.score.mock.calls[0]![1]).toHaveLength(2);
    expect(ids(response)).toEqual([plain[1], plain[0], plain[2], plain[3]]);
    expect(response.reranked).toBe(true);
    expect(response.confidence).toBe("high");
  });

  it("reranks only the ranks below rerankTopN on a later page", async () => {
    seed(SIX);
    const plain = ids(await search({ offset: 2, limit: 3 }));
    const reranker = fakeReranker({ [plain[2]!]: 0.9 });
    const response = await search({ reranker, rerankTopN: 3, offset: 2, limit: 3 });
    expect(reranker.score.mock.calls[0]![1]).toHaveLength(1);
    expect(ids(response)).toEqual(plain);
    expect(response.results.map((r) => r.relevance?.rerankScore)).toEqual([0, null, null]);
    expect(response.reranked).toBe(true);
  });

  it("does not rerank a page that starts at or after rerankTopN", async () => {
    seed(SIX);
    const reranker = fakeReranker({});
    const response = await search({ reranker, rerankTopN: 3, offset: 3, limit: 3 });
    expect(reranker.score).not.toHaveBeenCalled();
    expect(response.reranked).toBe(false);
    expect(response.results).toHaveLength(3);
  });

  it("does not rerank a query of two terms", async () => {
    seed(SIX);
    const reranker = fakeReranker({});
    const response = await search({ query: "alpha beta", reranker });
    expect(reranker.score).not.toHaveBeenCalled();
    expect(response.reranked).toBe(false);
    expect(response.confidence).toBe("high");
  });

  it("leaves out wrong documents from keyword-index results and totals", async () => {
    seed([["k0", { status: "wrong" }], ["k1"], ["k2"]]);
    const response = await search();
    expect(ids(response).sort()).toEqual(["k1", "k2"]);
    expect(response.totalCount).toBe(2);
    const any = await search({ documentStatus: "any" });
    expect(ids(any).sort()).toEqual(["k0", "k1", "k2"]);
    expect(any.totalCount).toBe(3);
  });

  it("counts without wrong documents when the count query runs", async () => {
    seed([["k0", { status: "wrong" }], ["k1"], ["k2"], ["k3"]]);
    expect((await search({ limit: 2 })).totalCount).toBe(3);
    expect((await search({ limit: 2, documentStatus: "any" })).totalCount).toBe(4);
  });

  it("leaves out wrong documents from LIKE results and totals", async () => {
    seed([["k0", { status: "wrong" }], ["k1"], ["k2"], ["k3"]]);
    db.exec("DROP TABLE IF EXISTS chunks_fts");
    const response = await search({ limit: 2 });
    expect(response.results[0]!.scoreExplanation.method).toBe("keyword");
    expect(ids(response)).not.toContain("k0");
    expect(response.totalCount).toBe(3);
    const any = await search({ limit: 2, documentStatus: "any" });
    expect(any.totalCount).toBe(4);
  });

  it("ranks a superseded document lower", async () => {
    seed([["k0"], ["k1"]]);
    const [first, second] = ids(await search());
    db.prepare("UPDATE documents SET status = 'superseded' WHERE id = ?").run(first);
    const response = await search();
    const penalized = response.results.find((r) => r.chunkId === first)!;
    expect(penalized.scoreExplanation.boostFactors).toContain("superseded:x0.5");
    expect(ids(response)).toEqual([second, first]);
    const any = await search({ documentStatus: "any" });
    const unpenalized = any.results.find((r) => r.chunkId === first)!;
    expect(penalized.score).toBeCloseTo(unpenalized.score * SUPERSEDED_PENALTY, 10);
  });
});
