/** `libscope search` text output and the model-download line of the CLI context. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchPage } from "../../src/core/operations/search.js";
import type { SearchResult } from "../../src/core/search.js";
import { LocalReranker } from "../../src/providers/reranker.js";
import { createTestDb } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { testConfig } from "./operations/helpers.js";

vi.mock("../../src/core/bootstrap.js", () => ({
  bootstrap: (): unknown => ({
    db: createTestDb(),
    provider: new MockEmbeddingProvider(),
    config: { ...testConfig(), search: { reranker: "local" } },
    dbPath: ":memory:",
    close: (): void => {},
  }),
}));

const { printSearchResults, searchInput } = await import("../../src/cli/commands/search.js");
const { closeContext, getContext } = await import("../../src/cli/context.js");

function makeResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    documentId: "doc-1",
    chunkId: "chunk-1",
    title: "Doc One",
    content: "chunk body",
    contentLength: 10,
    sourceType: "manual",
    library: null,
    version: null,
    topicId: null,
    url: null,
    score: 0.5,
    avgRating: null,
    scoreExplanation: { method: "hybrid", rawScore: 0.5, boostFactors: [], details: "" },
    citation: {
      title: "Doc One",
      headingPath: [],
      page: null,
      pageEnd: null,
      source: null,
      label: "Doc One",
    },
    status: "current",
    supersededBy: null,
    verifiedAt: null,
    ...overrides,
  };
}

function page(items: SearchResult[], extra: Partial<SearchPage> = {}): SearchPage {
  return { items, total: items.length, limit: 10, offset: 0, ...extra };
}

describe("search output", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the confidence and each hit's relevance level", () => {
    const relevance = { level: "high", termCoverage: 1, titleCoverage: 0, rerankScore: null };
    printSearchResults(
      page([makeResult({ relevance: { ...relevance, level: "high" } })], {
        confidence: "high",
        reranked: false,
      }),
    );
    expect(lines.slice(0, 3)).toEqual([
      "Results 1-1 of 1:",
      "Confidence: high",
      "\n── Doc One (relevance high, score 0.50)",
    ]);
  });

  it.each([
    ["low", "Confidence: low (Weak match: no result contains most of the query terms.)"],
    [
      "none",
      "Confidence: none (No match: the results below are the nearest content and are probably unrelated.)",
    ],
  ] as const)("explains confidence %s", (confidence, line) => {
    printSearchResults(page([makeResult()], { confidence, reranked: false }));
    expect(lines[1]).toBe(line);
  });

  it("prints no confidence line or level for related results", () => {
    printSearchResults(page([makeResult()]));
    expect(lines.slice(0, 2)).toEqual(["Results 1-1 of 1:", "\n── Doc One (score 0.50)"]);
  });
});

describe("searchInput", () => {
  it("sends rerank: false only for --no-rerank and never rerank: true", () => {
    expect(searchInput("q", { rerank: true })).toEqual({ query: "q" });
    expect(searchInput("q", {})).toEqual({ query: "q" });
    expect(searchInput("q", { rerank: false })).toEqual({ query: "q", rerank: false });
  });

  it("maps --any-status to documentStatus any", () => {
    expect(searchInput("q", { anyStatus: true })).toEqual({ query: "q", documentStatus: "any" });
    expect(searchInput("q", { anyStatus: false })).toEqual({ query: "q" });
  });
});

describe("reranker download line", () => {
  afterEach(() => {
    closeContext();
    vi.restoreAllMocks();
  });

  it("prints one line when the reranker model starts to download", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { reranker } = getContext();
    expect(reranker).toBeInstanceOf(LocalReranker);
    const local = reranker as LocalReranker;
    expect(write).not.toHaveBeenCalled();
    local.onDownloadProgress?.({ status: "progress", file: "onnx/model.onnx", progress: 50 });
    local.onDownloadProgress?.({ status: "ready" });
    const text = write.mock.calls.map((call) => String(call[0])).join("");
    expect(text).toContain(
      "Downloading reranker model cross-encoder/ms-marco-MiniLM-L6-v2 (first run only)...",
    );
    expect(text.match(/Downloading reranker model/g)).toHaveLength(process.stderr.isTTY ? 3 : 1);
  });
});
