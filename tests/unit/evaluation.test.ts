/**
 * Retrieval evaluation. The index is a real sqlite-vec table with chosen vectors, and no
 * query term occurs in any chunk, so document ranks follow the order of seeding.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDatabase } from "../../src/db/connection.js";
import { createVectorTable, runMigrations } from "../../src/db/schema.js";
import { evaluateSearch, type EvalQuery, type EvalReport } from "../../src/core/evaluation.js";
import { onEvent } from "../../src/core/events.js";
import {
  createOperationContext,
  evaluateSearchOperation,
  type OperationContext,
} from "../../src/core/operations/index.js";
import { searchDocuments } from "../../src/core/search.js";
import { ValidationError } from "../../src/errors.js";
import { initLogger } from "../../src/logger.js";
import type { EmbeddingProvider } from "../../src/providers/embedding.js";
import type { Reranker } from "../../src/providers/reranker.js";
import { expectValidationError, run, testConfig } from "./operations/helpers.js";

initLogger("silent");

/** Three search terms (enough for the reranker), none of which is in a chunk or title. */
const QUERY = "alpha beta gamma";

interface FixedProvider {
  name: string;
  model: string;
  dimensions: number;
  embed: ReturnType<typeof vi.fn<EmbeddingProvider["embed"]>>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
}

interface FakeReranker {
  name: string;
  model: string;
  score: ReturnType<typeof vi.fn<Reranker["score"]>>;
}

function fixedProvider(): FixedProvider {
  return {
    name: "fixed",
    model: "fixed-model",
    dimensions: 4,
    embed: vi.fn<EmbeddingProvider["embed"]>(() => Promise.resolve([1, 0, 0, 0])),
    embedBatch: (texts) => Promise.resolve(texts.map(() => [1, 0, 0, 0])),
  };
}

/** A unit vector whose distance from the query vector grows with `rank`. */
function vectorAt(rank: number): Buffer {
  const angle = 0.01 + rank * 0.02;
  return Buffer.from(new Float32Array([Math.cos(angle), Math.sin(angle), 0, 0]).buffer);
}

interface Seed {
  id: string;
  title?: string;
  url?: string;
  status?: "current" | "superseded" | "wrong";
  /** Chunks of the document (default 1). */
  chunks?: number;
}

describe("evaluateSearch", () => {
  let db: Database.Database;
  let provider: FixedProvider;
  let nextRank: number;

  beforeEach(() => {
    provider = fixedProvider();
    db = createDatabase(":memory:");
    runMigrations(db);
    createVectorTable(db, provider);
    nextRank = 0;
  });

  afterEach(() => {
    db.close();
  });

  /** Documents in rank order: every chunk of a document is nearer than the next document. */
  function seed(docs: Array<Seed | string>): void {
    for (const entry of docs) {
      const doc = typeof entry === "string" ? { id: entry } : entry;
      db.prepare(
        "INSERT INTO documents (id, title, content, source_type, url, status) VALUES (?, ?, '', 'manual', ?, ?)",
      ).run(doc.id, doc.title ?? `Title ${doc.id}`, doc.url ?? null, doc.status ?? "current");
      for (let i = 0; i < (doc.chunks ?? 1); i++) {
        const chunkId = `${doc.id}-c${i}`;
        db.prepare(
          "INSERT INTO chunks (id, document_id, content, chunk_index) VALUES (?, ?, ?, ?)",
        ).run(chunkId, doc.id, `${chunkId} plain filler text`, i);
        db.prepare("INSERT INTO chunk_embeddings (chunk_id, embedding) VALUES (?, ?)").run(
          chunkId,
          vectorAt(nextRank++),
        );
      }
    }
  }

  const evaluate = (
    queries: EvalQuery[],
    options: Partial<Parameters<typeof evaluateSearch>[3]> = {},
  ): Promise<EvalReport> => evaluateSearch(db, provider, queries, { k: 5, ...options });

  const one = async (
    expected: string[],
    options: Partial<Parameters<typeof evaluateSearch>[3]> = {},
  ): Promise<EvalReport["queries"][number]> =>
    (await evaluate([{ query: QUERY, expected }], options)).queries[0]!;

  const SIX = ["d1", "d2", "d3", "d4", "d5", "d6"];

  describe("expected documents", () => {
    beforeEach(() => {
      seed([
        { id: "d1", title: "Install Guide", url: "https://docs.example.com/install" },
        { id: "d2", title: "Reference" },
        { id: "d3", title: "Reference" },
        "d4",
        "d5",
        "d6",
      ]);
    });

    it("resolves an entry by document ID, by URL and by title in any case", async () => {
      for (const entry of [
        "d1",
        "https://docs.example.com/install",
        "install guide",
        "INSTALL GUIDE",
      ]) {
        const result = await one([entry]);
        expect(result, entry).toMatchObject({
          expected: [entry],
          unresolved: [],
          found: [entry],
          recall: 1,
          reciprocalRank: 1,
          firstRelevantRank: 1,
        });
      }
    });

    it("matches the ID and the URL exactly", async () => {
      for (const entry of ["D1", "https://docs.example.com/INSTALL", "https://docs.example.com/"]) {
        expect((await one([entry])).unresolved, entry).toEqual([entry]);
      }
    });

    it("resolves a title shared by several documents to all of them", async () => {
      const result = await one(["reference"], { k: 3 });
      expect(result.results.map((r) => [r.documentId, r.relevant])).toEqual([
        ["d1", false],
        ["d2", true],
        ["d3", true],
      ]);
      expect(result).toMatchObject({ found: ["reference"], recall: 1, firstRelevantRank: 2 });
      const onlyOneInTopK = await one(["reference"], { k: 2 });
      expect(onlyOneInTopK).toMatchObject({ recall: 1, reciprocalRank: 0.5 });
    });

    it("trims entries and drops duplicates", async () => {
      const result = await one([" d1 ", "d1", "d6", "d6  "]);
      expect(result.expected).toEqual(["d1", "d6"]);
      expect(result.found).toEqual(["d1"]);
      expect(result.recall).toBe(0.5);
    });

    it("lists an entry that names no document and counts it in recall", async () => {
      const result = await one(["d1", "No such manual"]);
      expect(result).toMatchObject({
        expected: ["d1", "No such manual"],
        unresolved: ["No such manual"],
        found: ["d1"],
        recall: 0.5,
        reciprocalRank: 1,
      });
      const none = await one(["No such manual"]);
      expect(none).toMatchObject({ recall: 0, reciprocalRank: 0, firstRelevantRank: null });
    });

    it("rejects a query whose entries are all blank before it searches", async () => {
      await expect(
        evaluate([
          { query: QUERY, expected: ["d1"] },
          { query: "second query here", expected: ["  ", ""] },
        ]),
      ).rejects.toThrow(new ValidationError('Query "second query here" has no expected documents'));
      expect(provider.embed).not.toHaveBeenCalled();
    });
  });

  describe("ranks and metrics", () => {
    it("scores a relevant document at rank 1, at rank k and at rank k + 1", async () => {
      seed(SIX);
      expect(await one(["d1"])).toMatchObject({
        recall: 1,
        reciprocalRank: 1,
        firstRelevantRank: 1,
      });
      expect(await one(["d5"])).toMatchObject({
        recall: 1,
        reciprocalRank: 0.2,
        firstRelevantRank: 5,
      });
      expect(await one(["d6"])).toMatchObject({
        found: [],
        recall: 0,
        reciprocalRank: 0,
        firstRelevantRank: null,
      });
    });

    it("lists the top k documents with ranks, titles and relevance", async () => {
      seed(SIX);
      const result = await one(["d2"], { k: 3 });
      expect(result.results).toEqual([
        { rank: 1, documentId: "d1", title: "Title d1", relevant: false },
        { rank: 2, documentId: "d2", title: "Title d2", relevant: true },
        { rank: 3, documentId: "d3", title: "Title d3", relevant: false },
      ]);
      expect(result.query).toBe(QUERY);
    });

    it("reports partial recall for several expected documents", async () => {
      seed(SIX);
      const result = await one(["d6", "d3", "d4", "missing"]);
      expect(result.found).toEqual(["d3", "d4"]);
      expect(result.recall).toBe(0.5);
      expect(result.reciprocalRank).toBeCloseTo(1 / 3);
    });

    it("looks at one document with k 1 and at fifty with k 50", async () => {
      seed(Array.from({ length: 55 }, (_, i) => `d${i + 1}`));
      const first = await one(["d2"], { k: 1 });
      expect(first.results.map((r) => r.documentId)).toEqual(["d1"]);
      expect(first).toMatchObject({ recall: 0, reciprocalRank: 0 });
      const fifty = await one(["d50", "d51"], { k: 50 });
      expect(fifty.results).toHaveLength(50);
      expect(fifty).toMatchObject({ found: ["d50"], recall: 0.5, firstRelevantRank: 50 });
      expect(fifty.reciprocalRank).toBeCloseTo(1 / 50);
    });

    it("reports the mean recall and reciprocal rank over the queries", async () => {
      seed(SIX);
      const report = await evaluate([
        { query: QUERY, expected: ["d1"] },
        { query: QUERY, expected: ["d2", "d6"] },
        { query: QUERY, expected: ["d6"] },
      ]);
      expect(report.k).toBe(5);
      expect(report.queryCount).toBe(3);
      expect(report.queries.map((q) => q.recall)).toEqual([1, 0.5, 0]);
      expect(report.recall).toBeCloseTo(0.5);
      expect(report.mrr).toBeCloseTo((1 + 0.5 + 0) / 3);
      expect(report.embedding).toEqual({ provider: "fixed", model: "fixed-model" });
      expect(report.rerankedQueries).toBe(0);
    });

    it("counts a document with many matching chunks once and still finds k documents", async () => {
      seed([{ id: "long", chunks: 30 }, "d1", "d2", "d3", "d4", "d5"]);
      const plain = await searchDocuments(db, provider, { query: QUERY, limit: 20 });
      expect(new Set(plain.results.map((r) => r.documentId))).toEqual(new Set(["long"]));

      const result = await one(["long", "d4", "d5"]);
      expect(result.results.map((r) => r.documentId)).toEqual(["long", "d1", "d2", "d3", "d4"]);
      expect(result.found).toEqual(["long", "d4"]);
      expect(result.recall).toBeCloseTo(2 / 3);
      expect(result.firstRelevantRank).toBe(1);
    });

    it("returns fewer than k results when the index has fewer documents", async () => {
      seed(["d1", "d2"]);
      const result = await one(["d2"]);
      expect(result.results.map((r) => r.rank)).toEqual([1, 2]);
      expect(result).toMatchObject({ recall: 1, reciprocalRank: 0.5 });
    });

    it("reports no results on an empty index", async () => {
      const report = await evaluate([{ query: QUERY, expected: ["d1"] }]);
      expect(report.queries[0]).toMatchObject({
        results: [],
        unresolved: ["d1"],
        recall: 0,
        reciprocalRank: 0,
        firstRelevantRank: null,
        confidence: "none",
        reranked: false,
      });
      expect(report).toMatchObject({ recall: 0, mrr: 0, queryCount: 1 });
    });

    it("leaves out documents marked wrong unless status is ignored", async () => {
      seed([{ id: "d1", status: "wrong" }, "d2"]);
      expect((await one(["d1"])).results.map((r) => r.documentId)).toEqual(["d2"]);
      const any = await one(["d1"], { documentStatus: "any" });
      expect(any.results.map((r) => r.documentId)).toEqual(["d1", "d2"]);
      expect(any.recall).toBe(1);
    });
  });

  describe("side effects", () => {
    it("writes no analytics and emits no search.executed event", async () => {
      seed(SIX);
      const events: string[] = [];
      const off = onEvent((_db, event) => {
        events.push(event);
      });
      const count = (table: string): number =>
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      try {
        await evaluate([
          { query: QUERY, expected: ["d1"] },
          { query: "delta epsilon zeta", expected: ["d2"] },
        ]);
        expect(events).toEqual([]);
        for (const table of ["search_log", "search_queries", "document_hits"]) {
          expect(count(table), table).toBe(0);
        }
        await searchDocuments(db, provider, { query: QUERY });
        expect(events).toEqual(["search.executed"]);
        expect(count("search_log")).toBe(1);
      } finally {
        off();
      }
    });

    it("reports progress after each query", async () => {
      seed(SIX);
      const onProgress = vi.fn();
      await evaluate(
        [
          { query: QUERY, expected: ["d1"] },
          { query: QUERY, expected: ["d2"] },
          { query: QUERY, expected: ["d3"] },
        ],
        { onProgress },
      );
      expect(onProgress.mock.calls.map(([p]) => p as unknown)).toEqual([
        { done: 1, total: 3 },
        { done: 2, total: 3 },
        { done: 3, total: 3 },
      ]);
    });

    it("stops between queries when the signal is aborted", async () => {
      seed(SIX);
      const controller = new AbortController();
      const queries = [
        { query: QUERY, expected: ["d1"] },
        { query: QUERY, expected: ["d2"] },
        { query: QUERY, expected: ["d3"] },
      ];
      await expect(
        evaluate(queries, { signal: controller.signal, onProgress: () => controller.abort() }),
      ).rejects.toThrow(/abort/i);
      expect(provider.embed).toHaveBeenCalledTimes(1);

      provider.embed.mockClear();
      const aborted = AbortSignal.abort();
      await expect(evaluate(queries, { signal: aborted })).rejects.toThrow(/abort/i);
      expect(provider.embed).not.toHaveBeenCalled();
    });
  });

  describe("reranker", () => {
    /** Scores the passage of chunk `best` 0.9 and every other passage 0. */
    function fakeReranker(best: string): FakeReranker {
      return {
        name: "fake",
        model: "fake-model",
        score: vi.fn<Reranker["score"]>((_query, passages) =>
          Promise.resolve(passages.map((p) => (p.includes(`${best} `) ? 0.9 : 0))),
        ),
      };
    }

    function context(reranker: Reranker | null): OperationContext {
      return createOperationContext({
        db,
        provider,
        config: testConfig(),
        surface: "sdk",
        llm: null,
        reranker,
      });
    }

    it("flags the queries the reranker ordered: three terms yes, one term no", async () => {
      seed(SIX);
      const reranker = fakeReranker("d6-c0");
      const report = await evaluate(
        [
          { query: QUERY, expected: ["d6"] },
          { query: "alpha", expected: ["d6"] },
        ],
        { reranker },
      );
      expect(report.queries.map((q) => q.reranked)).toEqual([true, false]);
      expect(report.rerankedQueries).toBe(1);
      expect(report.queries[0]).toMatchObject({ firstRelevantRank: 1, recall: 1 });
      expect(report.queries[1]).toMatchObject({ firstRelevantRank: null, recall: 0 });
      expect(reranker.score).toHaveBeenCalledTimes(1);
    });

    it("the operation uses the context's reranker unless rerank is false", async () => {
      seed(SIX);
      const reranker = fakeReranker("d6-c0");
      const input = { queries: [{ query: QUERY, expected: ["d6"] }] };
      const on = await run(evaluateSearchOperation, context(reranker), input);
      expect(on).toMatchObject({ rerankedQueries: 1, recall: 1, mrr: 1, k: 5 });
      const explicit = await run(evaluateSearchOperation, context(reranker), {
        ...input,
        rerank: true,
      });
      expect(explicit.rerankedQueries).toBe(1);
      reranker.score.mockClear();
      const off = await run(evaluateSearchOperation, context(reranker), {
        ...input,
        rerank: false,
      });
      expect(off).toMatchObject({ rerankedQueries: 0, recall: 0, mrr: 0 });
      expect(off.queries[0]!.reranked).toBe(false);
      expect(reranker.score).not.toHaveBeenCalled();
    });

    it("the operation rejects rerank: true when no reranker is configured", async () => {
      seed(SIX);
      const input = { queries: [{ query: QUERY, expected: ["d1"] }], rerank: true };
      await expect(run(evaluateSearchOperation, context(null), input)).rejects.toThrow(
        /rerank: true needs a reranker/,
      );
      expect(provider.embed).not.toHaveBeenCalled();
    });

    it("the operation passes k, documentStatus, the signal and progress", async () => {
      seed([{ id: "d1", status: "wrong" }, "d2", "d3"]);
      const onProgress = vi.fn();
      const report = await run(
        evaluateSearchOperation,
        { ...context(null), onProgress },
        { queries: [{ query: QUERY, expected: ["d1"] }], k: 2, documentStatus: "any" },
      );
      expect(report.k).toBe(2);
      expect(report.queries[0]!.results.map((r) => r.documentId)).toEqual(["d1", "d2"]);
      expect(onProgress).toHaveBeenCalledWith({ done: 1, total: 1 });
      await expect(
        run(
          evaluateSearchOperation,
          { ...context(null), signal: AbortSignal.abort() },
          { queries: [{ query: QUERY, expected: ["d1"] }] },
        ),
      ).rejects.toThrow(/abort/i);
    });
  });

  describe("operation input", () => {
    const ctx = (): OperationContext =>
      createOperationContext({
        db,
        provider,
        config: testConfig(),
        surface: "cli",
        llm: null,
        reranker: null,
      });
    const query = { query: QUERY, expected: ["d1"] };

    it("is a read-only background operation at POST /search/evaluate", () => {
      expect(evaluateSearchOperation.annotations).toEqual({ readOnly: true, longRunning: true });
      expect(evaluateSearchOperation.http).toEqual({ method: "POST", path: "/search/evaluate" });
    });

    it("defaults k to 5 and accepts 1 to 50", async () => {
      seed(SIX);
      expect((await run(evaluateSearchOperation, ctx(), { queries: [query] })).k).toBe(5);
      for (const k of [1, 50]) {
        expect((await run(evaluateSearchOperation, ctx(), { queries: [query], k })).k).toBe(k);
      }
      for (const k of [0, 51, 2.5]) {
        await expectValidationError(run(evaluateSearchOperation, ctx(), { queries: [query], k }));
      }
    });

    it("needs 1 to 1000 queries, each with a query and 1 to 100 expected entries", async () => {
      const bad: unknown[] = [
        {},
        { queries: [] },
        { queries: Array.from({ length: 1001 }, () => query) },
        { queries: [{ query: QUERY, expected: [] }] },
        { queries: [{ query: QUERY, expected: [""] }] },
        { queries: [{ query: QUERY, expected: Array.from({ length: 101 }, (_, i) => `d${i}`) }] },
        { queries: [{ query: "", expected: ["d1"] }] },
        { queries: [{ expected: ["d1"] }] },
        { queries: [query], documentStatus: "all" },
      ];
      for (const input of bad) {
        await expectValidationError(run(evaluateSearchOperation, ctx(), input));
      }
      expect(provider.embed).not.toHaveBeenCalled();
      expect(
        evaluateSearchOperation.input.safeParse({
          queries: Array.from({ length: 1000 }, () => query),
        }).success,
      ).toBe(true);
    });
  });
});
