import type { Citation, SearchResult } from "../../src/core/search.js";

export function makeCitation(overrides: Partial<Citation> = {}): Citation {
  return {
    title: "Doc One",
    headingPath: [],
    page: null,
    pageEnd: null,
    source: null,
    label: "Doc One",
    ...overrides,
  };
}

export function makeSearchResult(overrides: Partial<SearchResult> = {}): SearchResult {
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
    scoreExplanation: { method: "vector", rawScore: 0.5, boostFactors: [], details: "" },
    citation: makeCitation(),
    status: "current",
    supersededBy: null,
    verifiedAt: null,
    ...overrides,
  };
}
