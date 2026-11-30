/**
 * CLI contract tests: each command line maps to one operation with the expected input.
 * runOperation is replaced by a spy that returns a canned result, and bootstrap() by an
 * in-memory database, so nothing touches disk or the network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { Command } from "commander";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operation } from "../../src/core/operations/index.js";
import { createTestDb } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { testConfig } from "./operations/helpers.js";

const db = createTestDb();

vi.mock("../../src/core/bootstrap.js", () => ({
  bootstrap: (): unknown => ({
    db,
    provider: new MockEmbeddingProvider(),
    config: testConfig(),
    dbPath: ":memory:",
    close: (): void => {},
  }),
}));

const CANNED: Record<string, unknown> = {
  add: { kind: "file", documents: [], errors: [], skipped: [] },
  "get-document": { document: { title: "Doc" } },
  "bulk-delete": { affected: 2, documentIds: ["d1", "d2"] },
  "bulk-retag": { affected: 2, documentIds: ["d1", "d2"] },
  "bulk-move": { affected: 2, documentIds: ["d1", "d2"] },
  "create-pack": { name: "p", version: "1.0.0", documents: [] },
};

vi.mock("../../src/core/operations/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/operations/index.js")>();
  return {
    ...actual,
    runOperation: vi.fn((op: Operation): Promise<unknown> =>
      Promise.resolve(CANNED[op.name] ?? { items: [] }),
    ),
  };
});

const { runOperation } = await import("../../src/core/operations/index.js");
const { main, program } = await import("../../src/cli/index.js");

/**
 * Run `libscope --json <args>` and return [operation name, input] of each operation call.
 * Each input must pass the operation's own schema, which the runOperation spy skips.
 */
async function invoke(args: string[]): Promise<Array<[string, unknown]>> {
  vi.mocked(runOperation).mockClear();
  await main(["node", "libscope", "--json", ...args]);
  expect(process.exitCode ?? 0).toBe(0);
  return vi.mocked(runOperation).mock.calls.map(([op, , input]) => {
    expect(op.input.safeParse(input ?? {}).error, `${op.name} input`).toBeUndefined();
    return [op.name, input];
  });
}

let home: string;
const savedHome = process.env["HOME"];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "libscope-cli-"));
  process.env["HOME"] = home;
});

afterAll(() => {
  process.env["HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

let stderrWrite: MockInstance;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

/** [argv, operation, expected input] for commands that call exactly one operation. */
const SINGLE: Array<[string[], string, Record<string, unknown>]> = [
  [
    ["add", "a.md", "--topic", "t", "--library", "lib", "--lib-version", "1", "--tags", "x, y"],
    "add",
    { source: "a.md", topic: "t", library: "lib", version: "1", tags: ["x", "y"] },
  ],
  [
    ["add", "https://e.com/docs", "--spider", "--max-pages", "5", "--no-same-domain"],
    "add",
    { source: "https://e.com/docs", spider: true, maxPages: 5, sameDomain: false },
  ],
  [
    ["add", "https://e.com/d", "--spider", "--exclude-urls", "*.pdf", "--path-prefix", "/d"],
    "add",
    { spider: true, sameDomain: true, excludePatterns: ["*.pdf"], pathPrefix: "/d" },
  ],
  [
    ["add", "https://github.com/o/r", "--branch", "dev", "--path", "docs,guide", "--token", "T"],
    "add",
    { source: "https://github.com/o/r", branch: "dev", paths: ["docs", "guide"], token: "T" },
  ],
  [
    ["add", "dir", "--include", "**/*.md", "--exclude", "drafts/**", "--dry-run"],
    "add",
    { source: "dir", include: ["**/*.md"], exclude: ["drafts/**"], dryRun: true },
  ],
  [
    [
      "add",
      "a.md",
      "--title",
      "T",
      "--format",
      ".txt",
      "--dedup",
      "skip",
      "--source-type",
      "topic",
    ],
    "add",
    { title: "T", format: ".txt", dedup: "skip", sourceType: "topic" },
  ],
  [
    ["search", "how", "--topic", "t", "--source-type", "library", "--tags", "a", "-n", "3"],
    "search",
    { query: "how", topic: "t", sourceType: "library", tags: ["a"], limit: 3 },
  ],
  [
    ["search", "q", "--offset", "2", "--min-rating", "4", "--max-per-doc", "1", "--context", "1"],
    "search",
    { query: "q", offset: 2, minRating: 4, maxChunksPerDocument: 1, contextChunks: 1 },
  ],
  [["search", "--related", "doc-1", "-n", "4"], "search", { relatedTo: "doc-1", limit: 4 }],
  [
    ["search", "q", "--any-status", "--no-rerank"],
    "search",
    { query: "q", documentStatus: "any", rerank: false },
  ],
  [["search", "q", "--detail", "snippet"], "search", { query: "q", detail: "snippet" }],
  [
    ["ask", "why?", "-n", "7", "--library", "lib", "--model", "m"],
    "ask",
    { question: "why?", topK: 7, library: "lib" },
  ],
  [
    ["docs", "list", "--library", "lib", "-n", "5", "--offset", "10"],
    "list-documents",
    { library: "lib", limit: 5, offset: 10 },
  ],
  [["docs", "list", "--status", "superseded"], "list-documents", { status: "superseded" }],
  [
    ["docs", "mark", "d1", "--superseded-by", "d2", "--verified"],
    "mark-document",
    { documentId: "d1", supersededBy: "d2", verified: true },
  ],
  [
    ["docs", "mark", "d1", "--status", "wrong", "--unverified"],
    "mark-document",
    { documentId: "d1", status: "wrong", verified: false },
  ],
  [
    ["docs", "mark", "d1", "--no-superseded-by"],
    "mark-document",
    { documentId: "d1", supersededBy: null },
  ],
  [
    ["docs", "mark", "d1", "--status", "current"],
    "mark-document",
    { documentId: "d1", status: "current" },
  ],
  [["docs", "grep", "d1", "E100"], "grep-document", { documentId: "d1", pattern: "E100" }],
  [
    ["docs", "grep", "d1", "E\\d+", "-E", "-i", "-C", "0", "-m", "5"],
    "grep-document",
    {
      documentId: "d1",
      pattern: "E\\d+",
      regex: true,
      ignoreCase: true,
      context: 0,
      maxMatches: 5,
    },
  ],
  [
    [
      "docs",
      "grep",
      "d1",
      "a b",
      "--regex",
      "--ignore-case",
      "--context",
      "3",
      "--max-matches",
      "9",
    ],
    "grep-document",
    { pattern: "a b", regex: true, ignoreCase: true, context: 3, maxMatches: 9 },
  ],
  [
    ["docs", "show", "d1", "--offset", "10", "--max-length", "100"],
    "get-document",
    { documentId: "d1", offset: 10, maxLength: 100 },
  ],
  [
    ["docs", "update", "d1", "--title", "T", "--lib-version", "2", "--tags", "a,b", "--topic", "t"],
    "update-document",
    { documentId: "d1", title: "T", version: "2", tags: ["a", "b"], topic: "t" },
  ],
  [["docs", "history", "d1"], "document-history", { documentId: "d1" }],
  [["docs", "rollback", "d1", "3"], "rollback-document", { documentId: "d1", version: 3 }],
  [
    ["docs", "rate", "d1", "4", "--feedback", "good", "--chunk", "c1"],
    "rate-document",
    { documentId: "d1", rating: 4, feedback: "good", chunkId: "c1" },
  ],
  [
    ["docs", "link", "d1", "d2", "--type", "prerequisite", "--label", "first"],
    "link-documents",
    { documentId: "d1", targetDocumentId: "d2", linkType: "prerequisite", label: "first" },
  ],
  [["docs", "unlink", "l1"], "unlink-documents", { linkId: "l1" }],
  [
    ["docs", "links", "d1", "--type", "related"],
    "list-links",
    { documentId: "d1", linkType: "related" },
  ],
  [["docs", "links"], "list-links", {}],
  [["docs", "prereqs", "d1"], "prerequisites", { documentId: "d1" }],
  [["docs", "tag", "d1", "a", "b,c"], "add-tags", { documentId: "d1", tags: ["a", "b", "c"] }],
  [["docs", "untag", "d1", "a"], "remove-tags", { documentId: "d1", tags: ["a"] }],
  [["docs", "suggest-tags", "d1", "-n", "3"], "suggest-tags", { documentId: "d1", limit: 3 }],
  [["topics", "list", "--parent", "p"], "list-topics", { parent: "p" }],
  [
    ["topics", "create", "n", "--description", "d", "--parent", "p"],
    "create-topic",
    { name: "n", description: "d", parent: "p" },
  ],
  [
    ["topics", "delete", "t", "--delete-documents", "-y"],
    "delete-topic",
    { topic: "t", deleteDocuments: true },
  ],
  [["tags", "list"], "list-tags", {}],
  [
    ["searches", "save", "n", "q", "--topic", "t", "-n", "5", "--min-rating", "3"],
    "save-search",
    { name: "n", query: "q", topic: "t", limit: 5, minRating: 3 },
  ],
  [
    ["searches", "list", "-n", "2", "--offset", "1"],
    "list-saved-searches",
    { limit: 2, offset: 1 },
  ],
  [["searches", "run", "n"], "run-saved-search", { search: "n" }],
  [["searches", "delete", "n"], "delete-saved-search", { search: "n" }],
  [["sync", "conn"], "sync", { name: "conn" }],
  [["sync", "--all"], "sync", { all: true }],
  [
    ["disconnect", "conn", "--type", "slack", "--keep-documents", "-y"],
    "disconnect",
    { name: "conn", type: "slack", keepDocuments: true },
  ],
  [["connections"], "list-connections", {}],
  [
    [
      "pack",
      "install",
      "./p.json",
      "--batch-size",
      "5",
      "--resume-from",
      "2",
      "--concurrency",
      "3",
    ],
    "install-pack",
    { pack: "./p.json", batchSize: 5, resumeFrom: 2, concurrency: 3 },
  ],
  [["pack", "remove", "p", "-y"], "remove-pack", { pack: "p" }],
  [
    ["pack", "install", "react-docs@1.2.0", "--registry", "official"],
    "install-pack",
    { pack: "react-docs@1.2.0", registry: "official" },
  ],
  [["pack", "list"], "list-packs", {}],
  [
    ["pack", "list", "--available", "--registry", "official"],
    "list-packs",
    { available: true, registry: "official" },
  ],
  [
    ["registry", "add", "https://g.example/org/packs.git", "--name", "team", "--no-sync"],
    "add-registry",
    { url: "https://g.example/org/packs.git", name: "team", sync: false },
  ],
  [["registry", "remove", "team", "-y"], "remove-registry", { name: "team" }],
  [["registry", "list"], "list-registries", {}],
  [["registry", "sync"], "sync-registries", {}],
  [["registry", "sync", "team"], "sync-registries", { name: "team" }],
  [
    ["registry", "search", "react", "--registry", "team"],
    "search-registries",
    { query: "react", registry: "team" },
  ],
  [["registry", "create", "./reg"], "create-registry", { path: "./reg" }],
  [
    [
      "registry",
      "publish",
      "p.json.gz",
      "--registry",
      "team",
      "--pack-version",
      "2.0.0",
      "-m",
      "msg",
      "--submit",
    ],
    "publish-pack",
    { file: "p.json.gz", registry: "team", version: "2.0.0", message: "msg", submit: true },
  ],
  [
    ["registry", "unpublish", "p@1.0.0", "--registry", "team", "-y"],
    "unpublish-pack",
    { pack: "p@1.0.0", registry: "team" },
  ],
  [
    ["pack", "create", "--name", "p", "--from", "./src", "--exclude", "*.min.js"],
    "create-pack",
    { name: "p", from: ["./src"], outputPath: "p.json.gz", exclude: ["*.min.js"], recursive: true },
  ],
  [
    ["pack", "create", "--name", "p", "--topic", "t", "--pack-version", "2.0.0"],
    "create-pack",
    { name: "p", topic: "t", version: "2.0.0", outputPath: "p.json" },
  ],
  [
    ["webhooks", "create", "https://h.example", "--events", "document.created,document.deleted"],
    "create-webhook",
    { url: "https://h.example", events: ["document.created", "document.deleted"] },
  ],
  [["webhooks", "list"], "list-webhooks", {}],
  [["webhooks", "delete", "w1"], "delete-webhook", { webhookId: "w1" }],
  [["webhooks", "test", "w1"], "test-webhook", { webhookId: "w1" }],
  [["admin", "reindex", "--rebuild"], "reindex", { rebuild: true }],
  [
    ["admin", "reindex", "--doc", "d1", "d2", "--since", "2024-01-01", "--batch-size", "10"],
    "reindex",
    { documentIds: ["d1", "d2"], since: "2024-01-01", batchSize: 10 },
  ],
  [
    ["admin", "dedupe", "--threshold", "0.9", "--strategy", "exact"],
    "dedupe",
    { threshold: 0.9, strategy: "exact" },
  ],
  [["admin", "backup", "kb.json"], "backup", { outputPath: "kb.json" }],
  [["admin", "restore", "kb.json", "-y"], "restore", { backupPath: "kb.json" }],
  [["admin", "prune"], "prune-expired", {}],
];

describe("CLI command -> operation contract", () => {
  it.each(SINGLE)("%j calls %s", async (argv, opName, expected) => {
    const calls = await invoke(argv);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(opName);
    expect(calls[0]?.[1]).toMatchObject(expected);
  });

  it("leaves unset flags out so operation defaults apply", async () => {
    const [[, input]] = (await invoke(["search", "q"])) as [[string, unknown]];
    expect(input).toEqual({ query: "q" });
  });

  describe("eval", () => {
    const QUERIES = [
      { query: "how do I reset the device", expected: ["Troubleshooting"] },
      { query: "battery life", expected: ["doc-2", "https://example.com/specs"] },
    ];

    function queryFile(name: string, content: string): string {
      const file = join(home, name);
      writeFileSync(file, content);
      return file;
    }

    it("reads a file that holds an array of queries", async () => {
      const file = queryFile("array.json", JSON.stringify(QUERIES));
      const calls = await invoke(["eval", file]);
      expect(calls).toEqual([["evaluate-search", { queries: QUERIES }]]);
    });

    it("reads a file that holds an object with queries, and maps the flags", async () => {
      const file = queryFile("object.json", JSON.stringify({ queries: QUERIES }));
      const calls = await invoke(["eval", file, "-k", "10", "--no-rerank", "--any-status"]);
      expect(calls).toEqual([
        ["evaluate-search", { queries: QUERIES, k: 10, rerank: false, documentStatus: "any" }],
      ]);
    });

    it.each([
      ["a missing file", undefined, "Cannot read the query file"],
      ["invalid JSON", "[{ not json", "Cannot read the query file"],
      ["an object without queries", '{ "items": [] }', "must hold a JSON array of queries"],
      ["a JSON value that is not a list", "null", "must hold a JSON array of queries"],
      ["queries that are not a list", '{ "queries": "all" }', "must hold a JSON array of queries"],
    ])("rejects %s and names the file", async (_what, content, message) => {
      const file =
        content === undefined ? join(home, "missing.json") : queryFile("bad.json", content);
      vi.mocked(runOperation).mockClear();
      await main(["node", "libscope", "eval", file]);
      expect(process.exitCode).toBe(1);
      const output = stderrWrite.mock.calls.join("");
      expect(output).toContain(message);
      expect(output).toContain(file);
      expect(runOperation).not.toHaveBeenCalled();
    });

    it("prints one line per query and a summary", async () => {
      const file = queryFile("array.json", JSON.stringify(QUERIES));
      const result = {
        expected: [],
        found: [],
        firstRelevantRank: null,
        reranked: false,
        results: [],
      };
      vi.mocked(runOperation).mockResolvedValueOnce({
        k: 5,
        queryCount: 2,
        recall: 0.75,
        mrr: 0.5,
        rerankedQueries: 1,
        embedding: { provider: "local", model: "example-model" },
        queries: [
          {
            ...result,
            query: "how do I reset the device",
            unresolved: [],
            recall: 1,
            reciprocalRank: 1,
            confidence: "high",
            reranked: true,
          },
          {
            ...result,
            query: "battery life",
            unresolved: ["doc-2", "Specs"],
            recall: 0.5,
            reciprocalRank: 0,
            confidence: "low",
          },
        ],
      });
      const log = vi.mocked(console.log);
      await main(["node", "libscope", "eval", file]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([
        "recall 1.00  rr 1.00  high    how do I reset the device",
        "recall 0.50  rr 0.00  low     battery life  (no such document: doc-2, Specs)",
        "\nrecall@5 0.750 | MRR 0.500 | 2 queries | embedding local/example-model | " +
          "reranked 1 of 2 queries",
      ]);
    });
  });

  it("adds each source with its own operation call", async () => {
    const calls = await invoke(["add", "a.md", "b.md", "--library", "lib"]);
    expect(calls.map(([name, input]) => [name, (input as { source: string }).source])).toEqual([
      ["add", "a.md"],
      ["add", "b.md"],
    ]);
  });

  it("docs mark rejects --verified together with --unverified", async () => {
    vi.mocked(runOperation).mockClear();
    await main(["node", "libscope", "docs", "mark", "d1", "--verified", "--unverified"]);
    expect(process.exitCode).toBe(1);
    expect(stderrWrite.mock.calls.join("")).toContain("Give --verified or --unverified, not both");
    expect(runOperation).not.toHaveBeenCalled();
  });

  it("docs mark without a flag names the flags to give", async () => {
    vi.mocked(runOperation).mockClear();
    await main(["node", "libscope", "docs", "mark", "d1"]);
    expect(process.exitCode).toBe(1);
    expect(stderrWrite.mock.calls.join("")).toContain(
      "Nothing to mark: give --status, --superseded-by, --no-superseded-by, --verified or --unverified",
    );
    expect(runOperation).not.toHaveBeenCalled();
  });

  it("docs mark and docs list print the status", async () => {
    const document = {
      documentId: "d1",
      title: "Old guide",
      sourceType: "manual",
      library: null,
      url: null,
      updatedAt: "2030-01-01 00:00:00",
      status: "superseded",
      supersededBy: "d2",
      verifiedAt: "2030-01-02 03:04:05",
    };
    const log = vi.mocked(console.log);
    vi.mocked(runOperation).mockResolvedValueOnce({ document });
    await main(["node", "libscope", "docs", "mark", "d1", "--superseded-by", "d2", "--verified"]);
    expect(log.mock.calls.flat().join("\n")).toContain(
      '✓ Marked "Old guide" (d1): superseded by d2, verified 2030-01-02 03:04:05',
    );

    log.mockClear();
    const current = { ...document, documentId: "d3", status: "current", supersededBy: null };
    const wrong = { ...current, documentId: "d4", status: "wrong", verifiedAt: null };
    vi.mocked(runOperation).mockResolvedValueOnce({
      items: [document, current, wrong],
      total: 3,
      limit: 50,
      offset: 0,
    });
    await main(["node", "libscope", "docs", "list"]);
    const lines = log.mock.calls.flat().join("\n");
    expect(lines).toContain("manual | superseded by d2 | updated 2030-01-01 00:00:00");
    expect(lines).toContain("manual | wrong | updated 2030-01-01 00:00:00");
    expect(lines).toContain("manual | updated 2030-01-01 00:00:00");

    log.mockClear();
    vi.mocked(runOperation).mockResolvedValueOnce({
      document: { ...wrong, submittedBy: "manual", createdAt: "c", topicId: null, version: null },
      content: "body",
      contentLength: 4,
      offset: 0,
      nextOffset: null,
      tags: [],
      links: { outgoing: [], incoming: [] },
      ratings: { totalRatings: 0, averageRating: 0, corrections: 0 },
    });
    await main(["node", "libscope", "docs", "show", "d4"]);
    const shown = log.mock.calls.flat().join("\n");
    expect(shown).toContain("Status:    wrong");
    expect(shown).not.toContain("Verified:");

    log.mockClear();
    vi.mocked(runOperation).mockResolvedValueOnce({
      document: {
        ...document,
        submittedBy: "manual",
        createdAt: "c",
        topicId: null,
        version: null,
      },
      content: "body",
      contentLength: 4,
      offset: 0,
      nextOffset: null,
      tags: [],
      links: { outgoing: [], incoming: [] },
      ratings: { totalRatings: 0, averageRating: 0, corrections: 0 },
    });
    await main(["node", "libscope", "docs", "show", "d1"]);
    const superseded = log.mock.calls.flat().join("\n");
    expect(superseded).toContain("Status:    superseded by d2");
    expect(superseded).toContain("Verified:  2030-01-02 03:04:05");
  });

  it("docs delete looks the document up, then deletes it", async () => {
    const calls = await invoke(["docs", "delete", "d1", "-y"]);
    expect(calls).toEqual([
      ["get-document", { documentId: "d1" }],
      ["delete-document", { documentId: "d1" }],
    ]);
  });

  it.each([
    [["bulk", "delete", "--topic", "t", "-y"], "bulk-delete", { topic: "t" }],
    [
      ["bulk", "retag", "--tags", "old", "--add", "a,b", "--remove", "c", "-y"],
      "bulk-retag",
      { tags: ["old"], addTags: ["a", "b"], removeTags: ["c"] },
    ],
    [
      ["bulk", "move", "--library", "lib", "--since", "2024-01-01", "--to", "t2", "-y"],
      "bulk-move",
      { library: "lib", dateFrom: "2024-01-01", targetTopic: "t2" },
    ],
  ])("%j previews (dryRun) and then applies %s", async (argv, opName, expected) => {
    const calls = await invoke(argv);
    expect(calls.map(([name]) => name)).toEqual([opName, opName]);
    expect(calls[0]?.[1]).toEqual({ ...expected, dryRun: true });
    expect(calls[1]?.[1]).toEqual(expected);
  });

  it("bulk --dry-run only previews", async () => {
    const calls = await invoke(["bulk", "delete", "--topic", "t", "--dry-run"]);
    expect(calls).toEqual([["bulk-delete", { topic: "t", dryRun: true }]]);
  });

  it("admin stats combines overview, popular, stale and search analytics", async () => {
    const calls = await invoke(["admin", "stats", "--days", "7"]);
    expect(calls).toEqual([
      ["overview", {}],
      ["popular", {}],
      ["stale", { days: 7 }],
      ["search-analytics", { days: 7 }],
    ]);
  });

  it("connect saves the connection (with schedule) and skips the sync with --no-sync", async () => {
    const vault = join(home, "vault");
    const calls = await invoke([
      "connect",
      "obsidian",
      vault,
      "--name",
      "notes",
      "--schedule",
      "0 * * * *",
      "--no-sync",
    ]);
    expect(calls).toEqual([]);
    const saved = JSON.parse(
      readFileSync(join(home, ".libscope", "connectors", "notes.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(saved).toMatchObject({
      connectorType: "obsidian",
      vaultPath: vault,
      topicMapping: "folder",
      excludePatterns: [],
      schedule: { cronExpression: "0 * * * *" },
    });

    // Re-running changes only what is given; "off" removes the schedule; then it syncs.
    const again = await invoke(["connect", "obsidian", "--name", "notes", "--schedule", "off"]);
    expect(again).toEqual([["sync", { name: "notes" }]]);
    const updated = JSON.parse(
      readFileSync(join(home, ".libscope", "connectors", "notes.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(updated["schedule"]).toBeUndefined();
    expect(updated["vaultPath"]).toBe(vault);
  });

  it("connect rejects missing required settings", async () => {
    await main(["node", "libscope", "connect", "slack", "--no-sync"]);
    expect(process.exitCode).toBe(1);
    expect(stderrWrite.mock.calls.join("")).toContain("Invalid Slack settings: token");
  });
});

/** Every leaf command path, e.g. "docs show". */
function leafCommands(cmd: Command, prefix: string[] = []): string[] {
  return cmd.commands.flatMap((sub) => {
    const path = [...prefix, sub.name()];
    return sub.commands.length > 0 ? leafCommands(sub, path) : [path.join(" ")];
  });
}

/** The command path an argv selects, e.g. ["docs", "show", "d1"] -> "docs show". */
function commandPath(argv: string[]): string {
  const path: string[] = [];
  let cmd: Command = program;
  for (const word of argv) {
    const sub = cmd.commands.find((c) => c.name() === word);
    if (!sub) break;
    path.push(word);
    cmd = sub;
  }
  return path.join(" ");
}

describe("CLI command set", () => {
  /** Commands not covered above: they do not call operations (config files, servers). */
  const NOT_OPERATIONS = new Set([
    "serve",
    "doctor",
    "config show",
    "config get",
    "config set",
    "config unset",
    "config path",
    "workspace create",
    "workspace list",
    "workspace use",
    "workspace delete",
  ]);

  it("covers every command with a contract test", () => {
    const tested = new Set([
      ...SINGLE.map(([argv]) => commandPath(argv)),
      "docs delete",
      "eval",
      "bulk delete",
      "bulk retag",
      "bulk move",
      "admin stats",
      "connect",
    ]);
    const missing = leafCommands(program).filter((c) => !NOT_OPERATIONS.has(c) && !tested.has(c));
    expect(missing).toEqual([]);
  });

  it.each([
    "init",
    "import",
    "import-batch",
    "add-repo",
    "repl",
    "related",
    "ratings",
    "stats",
    "search-analytics",
    "watch",
    "dedupe",
    "reindex",
    "export",
    "import-backup",
    "link",
    "links",
    "unlink",
    "prereqs",
    "tag",
    "schedule",
    "update",
  ])("has no top-level %s command", (name) => {
    expect(program.commands.map((c) => c.name())).not.toContain(name);
  });
});
