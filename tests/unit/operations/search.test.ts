import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDatabase } from "../../../src/db/connection.js";
import { createVectorTable, runMigrations } from "../../../src/db/schema.js";
import { askOperation, searchOperation } from "../../../src/core/operations/index.js";
import type { LlmProvider } from "../../../src/core/rag.js";
import { ConfigError, DocumentNotFoundError, RerankerError } from "../../../src/errors.js";
import { createOperationContext } from "../../../src/core/operations/index.js";
import { markDocument } from "../../../src/core/documents.js";
import { LocalReranker, type Reranker } from "../../../src/providers/reranker.js";
import { initLogger } from "../../../src/logger.js";
import { MockEmbeddingProvider } from "../../fixtures/mock-provider.js";
import {
  addDoc,
  expectValidationError,
  makeContext,
  run,
  testConfig,
  type TestContext,
} from "./helpers.js";

initLogger("silent");

interface FakeReranker {
  name: string;
  model: string;
  score: ReturnType<typeof vi.fn<Reranker["score"]>>;
}

const fakeLlm: LlmProvider = {
  model: "fake-model",
  complete: (prompt: string) =>
    Promise.resolve({ text: `answered (${prompt.length} chars)`, tokensUsed: 7 }),
};

describe("search operations", () => {
  let t: TestContext;

  beforeEach(() => {
    t = makeContext();
  });

  afterEach(() => {
    t.db.close();
  });

  describe("search", () => {
    it("finds documents by keyword and returns documentId and chunkId", async () => {
      const id = await addDoc(t, "Kubernetes", "Kubernetes pods and deployments explained");
      await addDoc(t, "Cooking", "Recipes for pasta");
      const result = await run(searchOperation, t.ctx, { query: "kubernetes" });
      expect(result.total).toBeGreaterThanOrEqual(1);
      expect(result.items[0]).toMatchObject({ documentId: id });
      expect(result.items[0]?.chunkId).toEqual(expect.any(String));
      expect(result.limit).toBe(10);
    });

    it("needs exactly one of query and relatedTo", async () => {
      await expectValidationError(run(searchOperation, t.ctx, {}));
      await expectValidationError(run(searchOperation, t.ctx, { query: "a", relatedTo: "b" }));
    });

    it("rejects limit above the maximum", async () => {
      await expectValidationError(run(searchOperation, t.ctx, { query: "a", limit: 500 }));
    });

    it("throws NotFoundError when relatedTo names nothing", async () => {
      await expect(run(searchOperation, t.ctx, { relatedTo: "missing" })).rejects.toBeInstanceOf(
        DocumentNotFoundError,
      );
    });

    it("finds content related to a document (sqlite-vec)", async () => {
      const db = createDatabase(":memory:");
      runMigrations(db);
      createVectorTable(db, new MockEmbeddingProvider());
      const v = makeContext({ db });
      try {
        const id = await addDoc(v, "Seed", "Vector search seed document");
        await addDoc(v, "Other", "Another document to compare with");
        const result = await run(searchOperation, v.ctx, { relatedTo: id });
        expect(result.items.every((r) => r.documentId !== id)).toBe(true);
        expect(result.total).toBe(result.items.length);
      } finally {
        db.close();
      }
    });
  });

  describe("search: status, relevance and reranking", () => {
    function fakeReranker(probability: number): FakeReranker {
      return {
        name: "fake",
        model: "fake-model",
        score: vi.fn<Reranker["score"]>((_query, passages) =>
          Promise.resolve(passages.map(() => probability)),
        ),
      };
    }

    it("returns confidence, reranked, relevance and status on a query search", async () => {
      const id = await addDoc(t, "Kubernetes", "Kubernetes pods and deployments explained");
      const result = await run(searchOperation, t.ctx, { query: "kubernetes pods" });
      expect(result).toMatchObject({ confidence: "high", reranked: false, total: 1 });
      expect(result.items[0]).toMatchObject({
        documentId: id,
        status: "current",
        supersededBy: null,
        verifiedAt: null,
        relevance: { level: "high", termCoverage: 1, titleCoverage: 0.5, rerankScore: null },
      });
    });

    it("leaves out wrong documents unless documentStatus is any", async () => {
      const wrong = await addDoc(t, "Old pods", "Kubernetes pods explained badly");
      const good = await addDoc(t, "Pods", "Kubernetes pods explained well");
      markDocument(t.db, wrong, { status: "wrong" });
      const result = await run(searchOperation, t.ctx, { query: "kubernetes pods" });
      expect(result.items.map((r) => r.documentId)).toEqual([good]);
      expect(result.total).toBe(1);
      const any = await run(searchOperation, t.ctx, {
        query: "kubernetes pods",
        documentStatus: "any",
      });
      expect(any.items.map((r) => r.documentId).sort()).toEqual([wrong, good].sort());
    });

    it("rejects an unknown documentStatus", async () => {
      await expectValidationError(
        run(searchOperation, t.ctx, { query: "a", documentStatus: "current" }),
      );
    });

    it("rejects rerank: true without a configured reranker", async () => {
      await expect(
        run(searchOperation, t.ctx, { query: "kubernetes pods explained", rerank: true }),
      ).rejects.toThrow(/search\.reranker local/);
      await expectValidationError(run(searchOperation, t.ctx, { query: "a", rerank: true }));
    });

    it("rejects rerank: true with relatedTo", async () => {
      const r = makeContext({ db: t.db, reranker: fakeReranker(0.9) });
      await expectValidationError(run(searchOperation, r.ctx, { relatedTo: "x", rerank: true }));
    });

    it("uses the context's reranker with search.rerankTopN", async () => {
      await addDoc(t, "One", "Kubernetes pods explained once");
      await addDoc(t, "Two", "Kubernetes pods explained twice");
      const reranker = fakeReranker(0.9);
      const config = { ...testConfig(), search: { rerankTopN: 1 } };
      const r = makeContext({ db: t.db, reranker, config });
      for (const rerank of [undefined, true]) {
        reranker.score.mockClear();
        const result = await run(searchOperation, r.ctx, {
          query: "kubernetes pods explained",
          rerank,
        });
        expect(reranker.score).toHaveBeenCalledTimes(1);
        expect(reranker.score.mock.calls[0]![1]).toHaveLength(1);
        expect(result.reranked).toBe(true);
        expect(result.items.map((i) => i.relevance?.rerankScore)).toEqual([0.9, null]);
      }
    });

    it("skips the reranker with rerank: false", async () => {
      await addDoc(t, "One", "Kubernetes pods explained once");
      const reranker = fakeReranker(0.9);
      const r = makeContext({ db: t.db, reranker });
      const result = await run(searchOperation, r.ctx, {
        query: "kubernetes pods explained",
        rerank: false,
      });
      expect(reranker.score).not.toHaveBeenCalled();
      expect(result.reranked).toBe(false);
    });

    it("fails the search with the reranker's error", async () => {
      await addDoc(t, "One", "Kubernetes pods explained once");
      const reranker = fakeReranker(0.9);
      reranker.score.mockRejectedValue(new RerankerError("no model"));
      const r = makeContext({ db: t.db, reranker });
      await expect(
        run(searchOperation, r.ctx, { query: "kubernetes pods explained" }),
      ).rejects.toMatchObject({ code: "RERANKER_ERROR" });
    });

    it("has no confidence, reranked or relevance on a relatedTo search (sqlite-vec)", async () => {
      const db = createDatabase(":memory:");
      runMigrations(db);
      createVectorTable(db, new MockEmbeddingProvider());
      const v = makeContext({ db, reranker: fakeReranker(0.9) });
      try {
        const id = await addDoc(v, "Seed", "Vector search seed document");
        const wrong = await addDoc(v, "Wrong", "A document that is marked wrong");
        await addDoc(v, "Other", "Another document to compare with");
        markDocument(db, wrong, { status: "wrong" });
        const result = await run(searchOperation, v.ctx, { relatedTo: id });
        expect(result.items).toHaveLength(1);
        expect(result.items[0]?.relevance).toBeUndefined();
        expect("confidence" in result).toBe(false);
        expect("reranked" in result).toBe(false);
        const any = await run(searchOperation, v.ctx, { relatedTo: id, documentStatus: "any" });
        expect(any.items.map((r) => r.documentId)).toContain(wrong);
      } finally {
        db.close();
      }
    });

    it("creates the configured reranker for a context, or none", () => {
      const base = { db: t.db, provider: t.provider, surface: "sdk" as const };
      const local = { ...testConfig(), search: { reranker: "local" as const } };
      expect(createOperationContext({ ...base, config: testConfig() }).reranker).toBeUndefined();
      expect(createOperationContext({ ...base, config: local }).reranker).toBeInstanceOf(
        LocalReranker,
      );
      expect(
        createOperationContext({ ...base, config: local, reranker: null }).reranker,
      ).toBeUndefined();
      const given = fakeReranker(0.5);
      expect(createOperationContext({ ...base, config: local, reranker: given }).reranker).toBe(
        given,
      );
    });
  });

  describe("ask", () => {
    it("leaves wrong documents out of the context and reranks with the context's reranker", async () => {
      const wrong = await addDoc(t, "Old pods", "Kubernetes pods explained badly");
      const good = await addDoc(t, "Pods", "Kubernetes pods explained well");
      markDocument(t.db, wrong, { status: "wrong" });
      const score = vi.fn<Reranker["score"]>((_query, passages) =>
        Promise.resolve(passages.map(() => 0.9)),
      );
      const r = makeContext({
        db: t.db,
        llm: fakeLlm,
        reranker: { name: "fake", model: "fake-model", score },
      });
      const result = await run(askOperation, r.ctx, { question: "kubernetes pods explained" });
      expect(result.sources.map((s) => s.documentId)).toEqual([good]);
      expect(score).toHaveBeenCalledTimes(1);
    });

    it("answers with the LLM and lists sources", async () => {
      const llmCtx = makeContext({ db: t.db, llm: fakeLlm });
      await addDoc(t, "Install", "Run npm install to install libscope");
      const result = await run(askOperation, llmCtx.ctx, { question: "How do I install?" });
      expect(result.mode).toBe("answer");
      if (result.mode === "answer") {
        expect(result.model).toBe("fake-model");
        expect(result.sources.length).toBeGreaterThan(0);
      }
    });

    it("returns context in passthrough mode", async () => {
      const p = makeContext({ db: t.db, config: testConfig("passthrough"), llm: undefined });
      await addDoc(t, "Install", "Run npm install to install libscope");
      const result = await run(askOperation, p.ctx, { question: "install" });
      expect(result.mode).toBe("context");
      if (result.mode === "context") expect(result.contextPrompt).toContain("install");
    });

    it("resolves llm.provider auto to passthrough under MCP", async () => {
      const mcp = makeContext({ db: t.db, surface: "mcp", llm: undefined });
      await addDoc(t, "Install", "Run npm install to install libscope");
      const result = await run(askOperation, mcp.ctx, { question: "install" });
      expect(result.mode).toBe("context");
    });

    it("throws ConfigError when no LLM is configured", async () => {
      await expect(run(askOperation, t.ctx, { question: "anything" })).rejects.toBeInstanceOf(
        ConfigError,
      );
    });

    it("rejects an empty question and topK above 20", async () => {
      await expectValidationError(run(askOperation, t.ctx, { question: "" }));
      await expectValidationError(run(askOperation, t.ctx, { question: "q", topK: 21 }));
    });
  });
});
