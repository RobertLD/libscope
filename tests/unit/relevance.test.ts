import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createTestDb } from "../fixtures/test-db.js";
import { insertChunk, insertDoc } from "../fixtures/helpers.js";
import {
  computeRelevance,
  confidenceNote,
  higherLevel,
  lexicalLevel,
  pageConfidence,
  queryTerms,
  rerankLevel,
  type Relevance,
  type RelevanceHit,
} from "../../src/core/relevance.js";
import { initLogger } from "../../src/logger.js";

initLogger("silent");

describe("queryTerms", () => {
  it("lowercases and drops function words", () => {
    expect(queryTerms("How to Configure the Retry policy")).toEqual([
      "configure",
      "retry",
      "policy",
    ]);
  });

  it("keeps the words of a query made only of function words", () => {
    expect(queryTerms("to be or not to be")).toEqual(["to", "be"]);
  });

  it("drops punctuation-only terms and keeps terms that contain a letter or digit", () => {
    expect(queryTerms("a -> b ++ . c++ node.js 42 --")).toEqual(["b", "c++", "node.js", "42"]);
  });

  it("strips keyword-index syntax as the search does", () => {
    expect(queryTerms("content:widget* AND gadget")).toEqual(["widget", "gadget"]);
  });

  it.each([
    ["What is the retry timeout?", ["retry", "timeout"]],
    ["retry, backoff, jitter", ["retry", "backoff", "jitter"]],
    ["(retry) [timeout] {jitter}", ["retry", "timeout", "jitter"]],
    ['"retry timeout"', ["retry", "timeout"]],
    ["\u201Cretry timeout\u201D \u2018jitter\u2019", ["retry", "timeout", "jitter"]],
    ["retry; timeout: backoff! `jitter`.", ["retry", "timeout", "backoff", "jitter"]],
    ['(widget*) content:"gadget"', ["widget", "gadget"]],
    ["c++, node.js. .net? c#", ["c++", "node.js", ".net", "c#"]],
    ['?!, (AND) ""', []],
  ])("strips the punctuation around the words of %j", (query, expected) => {
    expect(queryTerms(query)).toEqual(expected);
  });

  it("keeps unicode letters", () => {
    expect(queryTerms("Überblick 設定 naïve")).toEqual(["überblick", "設定", "naïve"]);
  });

  it("removes duplicates, also when they differ in case", () => {
    expect(queryTerms("Retry retry RETRY backoff")).toEqual(["retry", "backoff"]);
  });

  it("keeps at most 32 terms", () => {
    const query = Array.from({ length: 40 }, (_, i) => `term${i}`).join(" ");
    const terms = queryTerms(query);
    expect(terms).toHaveLength(32);
    expect(terms[0]).toBe("term0");
    expect(terms[31]).toBe("term31");
  });

  it.each(["", "   ", "-> ++ .", "AND OR"])("returns no terms for %j", (query) => {
    expect(queryTerms(query)).toEqual([]);
  });
});

describe("levels", () => {
  it.each([
    [0.25, "high"],
    [0.2499, "medium"],
    [1, "high"],
    [0.01, "medium"],
    [0.0099, "low"],
    [0, "low"],
  ] as const)("rerank probability %d is %s", (probability, level) => {
    expect(rerankLevel(probability)).toBe(level);
  });

  it.each([
    [4, 3, 3, "high"],
    [4, 2, 2, "medium"],
    [2, 2, 2, "high"],
    [1, 1, 1, "medium"],
    [1, 0, 1, "medium"],
    [1, 0, 0, "low"],
    [5, 2, 2, "medium"],
    [5, 1, 1, "low"],
    [5, 1, 2, "medium"],
    [3, 0, 3, "medium"],
    [0, 0, 0, "low"],
  ] as const)(
    "%d terms with %d in the content and %d in content or title is %s",
    (terms, inContent, inEither, level) => {
      expect(lexicalLevel(terms, inContent, inEither)).toBe(level);
    },
  );

  it("takes the higher of two levels", () => {
    expect(higherLevel("low", "high")).toBe("high");
    expect(higherLevel("medium", "low")).toBe("medium");
    expect(higherLevel("medium", "medium")).toBe("medium");
  });
});

describe("computeRelevance", () => {
  let db: Database.Database;
  const NO_RERANK = new Map<string, number>();

  beforeEach(() => {
    db = createTestDb();
  });

  afterEach(() => {
    db.close();
  });

  function hit(id: string, title: string, content: string): RelevanceHit {
    insertDoc(db, `doc-${id}`, title);
    insertChunk(db, id, `doc-${id}`, content);
    return { chunkId: id, title, content };
  }

  function relevanceOf(query: string, h: RelevanceHit, scores = NO_RERANK): Relevance {
    return computeRelevance(db, query, [h], scores).get(h.chunkId)!;
  }

  it("reports full, partial and no content coverage", () => {
    const full = hit("full", "Notes", "the widget and the gadget share a socket");
    const partial = hit("partial", "Notes", "only the widget is described here");
    const none = hit("none", "Notes", "nothing relevant in this text");
    const relevance = computeRelevance(
      db,
      "widget gadget socket",
      [full, partial, none],
      NO_RERANK,
    );
    expect(relevance.get("full")).toEqual({
      level: "high",
      termCoverage: 1,
      titleCoverage: 0,
      rerankScore: null,
    });
    expect(relevance.get("partial")).toMatchObject({ level: "low", termCoverage: 1 / 3 });
    expect(relevance.get("none")).toMatchObject({ level: "low", termCoverage: 0 });
  });

  it("matches word forms as the keyword index does", () => {
    const h = hit("stem", "Notes", "the client retries the connections");
    expect(relevanceOf("retry connection", h)).toMatchObject({ level: "high", termCoverage: 1 });
  });

  it("caps a one-term query at medium", () => {
    const h = hit("one", "Notes", "widget widget widget");
    expect(relevanceOf("widget", h)).toMatchObject({ level: "medium", termCoverage: 1 });
  });

  it("rates a two-term query fully in the content high", () => {
    const h = hit("two", "Notes", "the widget drives the gadget");
    expect(relevanceOf("widget gadget", h)).toMatchObject({ level: "high", termCoverage: 1 });
  });

  it("rates terms found only in the title medium", () => {
    const h = hit("title", "Widget Gadget Manual", "an unrelated paragraph");
    expect(relevanceOf("widget gadget", h)).toEqual({
      level: "medium",
      termCoverage: 0,
      titleCoverage: 1,
      rerankScore: null,
    });
  });

  it.each([
    ["log", "Catalog of Django settings"],
    ["api rate", "Therapist separate"],
    ["net", "Internet basics"],
  ])("does not match %j inside a longer word of the title %j", (query, title) => {
    const h = hit("sub", title, "an unrelated paragraph");
    expect(relevanceOf(query, h)).toMatchObject({ level: "low", titleCoverage: 0 });
  });

  it.each([
    ["What is the retry timeout?", "Retry timeout"],
    ["retry, timeout", "Timeout (retry)"],
    ["node.js c++", "Node.js and C++: a guide"],
    ["\u00FCberblick \u8A2D\u5B9A", "\u8A2D\u5B9A - \u00DCberblick"],
    ["a.c", "Building a.c"],
  ])("matches the terms of %j as whole words of the title %j", (query, title) => {
    const h = hit("whole", title, "an unrelated paragraph");
    expect(relevanceOf(query, h)).toMatchObject({ level: "medium", titleCoverage: 1 });
  });

  it("treats a term with regex syntax as literal text in the title", () => {
    const h = hit("lit", "Building abc", "an unrelated paragraph");
    expect(relevanceOf("a.c", h).titleCoverage).toBe(0);
  });

  it("looks the hits up by rowid instead of reading every chunk that holds the term", () => {
    const h = hit("plan", "Notes", "the widget drives the gadget");
    const prepare = vi.spyOn(db, "prepare");
    expect(relevanceOf("widget gadget", h).termCoverage).toBe(1);
    const sql = prepare.mock.calls.map(([source]) => source).find((s) => s.includes("MATCH"));
    prepare.mockRestore();
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('"widget"', "plan") as Array<{
      detail: string;
    }>;
    const details = plan.map((row) => row.detail);
    expect(details.some((d) => /^SCAN f VIRTUAL TABLE INDEX \d+:=/.test(d))).toBe(true);
    expect(details.some((d) => d.startsWith("SEARCH c "))).toBe(false);
  });

  it("adds title terms to a partial content match", () => {
    const h = hit("mix", "Gadget notes", "the widget is described here");
    const relevance = relevanceOf("widget gadget socket flange bracket", h);
    expect(relevance.termCoverage).toBeCloseTo(0.2);
    expect(relevance.titleCoverage).toBeCloseTo(0.2);
    expect(relevance.level).toBe("medium");
  });

  it("does not count a term twice when content and title both hold it", () => {
    const h = hit("both", "Widget notes", "the widget is described here");
    expect(relevanceOf("widget gadget socket flange bracket", h).level).toBe("low");
  });

  it("gives null coverages and low for a query without terms", () => {
    const h = hit("empty", "Notes", "some text");
    expect(relevanceOf("-> ++", h)).toEqual({
      level: "low",
      termCoverage: null,
      titleCoverage: null,
      rerankScore: null,
    });
  });

  it("falls back to a substring test when the keyword index is unavailable", () => {
    const yes = hit("yes", "Notes", "The Widget drives the gadget");
    const no = hit("no", "Notes", "nothing here");
    db.exec("DROP TRIGGER chunks_ai; DROP TRIGGER chunks_ad; DROP TRIGGER chunks_au");
    db.exec("DROP TABLE chunks_fts");
    const relevance = computeRelevance(db, "widget gadget", [yes, no], NO_RERANK);
    expect(relevance.get("yes")).toMatchObject({ level: "high", termCoverage: 1 });
    expect(relevance.get("no")).toMatchObject({ level: "low", termCoverage: 0 });
  });

  it("takes the rerank level when it is higher than the lexical level", () => {
    const h = hit("para", "Notes", "restart the service after changing the setting");
    const relevance = relevanceOf("apply new configuration", h, new Map([["para", 0.9]]));
    expect(relevance).toEqual({
      level: "high",
      termCoverage: 0,
      titleCoverage: 0,
      rerankScore: 0.9,
    });
  });

  it("keeps the lexical level when the rerank level is lower", () => {
    const h = hit("kw", "Notes", "the widget drives the gadget");
    expect(relevanceOf("widget gadget", h, new Map([["kw", 0.0002]]))).toMatchObject({
      level: "high",
      rerankScore: 0.0002,
    });
  });

  it("rates a medium rerank score medium", () => {
    const h = hit("mid", "Notes", "unrelated words");
    expect(relevanceOf("widget gadget", h, new Map([["mid", 0.01]])).level).toBe("medium");
  });

  it("returns an empty map for no hits", () => {
    expect(computeRelevance(db, "widget", [], NO_RERANK).size).toBe(0);
  });
});

describe("pageConfidence", () => {
  const rel = (level: Relevance["level"], rerankScore: number | null): Relevance => ({
    level,
    termCoverage: 0,
    titleCoverage: 0,
    rerankScore,
  });

  it("is none for an empty page", () => {
    expect(pageConfidence([])).toBe("none");
  });

  it("is the best level on the page", () => {
    expect(pageConfidence([rel("low", null), rel("high", null), rel("medium", null)])).toBe("high");
    expect(pageConfidence([rel("low", 0.001), rel("medium", 0.02)])).toBe("medium");
  });

  it("stays low when nothing was reranked", () => {
    expect(pageConfidence([rel("low", null), rel("low", null)])).toBe("low");
  });

  it("stays low when only part of the page was reranked", () => {
    expect(pageConfidence([rel("low", 0.001), rel("low", null)])).toBe("low");
  });

  it("is none when every hit was reranked and all are low", () => {
    expect(pageConfidence([rel("low", 0.001), rel("low", 0)])).toBe("none");
  });
});

describe("confidenceNote", () => {
  it("explains low and none only", () => {
    expect(confidenceNote("high")).toBeUndefined();
    expect(confidenceNote("medium")).toBeUndefined();
    expect(confidenceNote("low")).toMatch(/^Weak match/);
    expect(confidenceNote("none")).toMatch(/^No match/);
  });
});
