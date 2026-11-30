/**
 * Search result detail: whole chunks by default on every surface, short excerpts by default
 * from the MCP search tool.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createDatabase } from "../../src/db/connection.js";
import { createVectorTable, runMigrations } from "../../src/db/schema.js";
import {
  runSavedSearchOperation,
  saveSearchOperation,
  searchOperation,
  type SearchPage,
  type Surface,
} from "../../src/core/operations/index.js";
import { SEARCH_DETAILS, type SearchResult } from "../../src/core/search.js";
import { HEAD_EXCERPT_CHARS, excerptResults, headExcerpt } from "../../src/core/snippets.js";
import { initLogger } from "../../src/logger.js";
import { formatSearchResults } from "../../src/mcp/format.js";
import { createMcpServer, registerOperationTool } from "../../src/mcp/server.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { addDoc, makeContext, run, type TestContext } from "./operations/helpers.js";

initLogger("silent");

const OPENING = "The opening paragraph describes the product in general words. ".repeat(6);
const MATCH = "Deployment of the gateway requires a signed certificate. ";
const CLOSING = "Closing notes list unrelated housekeeping topics. ".repeat(16);
const TAIL = "The final appendix mentions zeppelins.";
/** One chunk, longer than an excerpt, with the only query match in the middle. */
const LONG = `${OPENING}${MATCH}${CLOSING}${TAIL}`;
const SHORT = "A short note about the gateway certificate.";
/** Every term matches the long chunk only through stemming. */
const QUERY = "gateways requiring certificates";
const HINT = 'excerpts shown: pass detail "full" for whole chunks';

/** A context on a database with a real sqlite-vec table, so every chunk is a vector hit. */
function vectorContext(surface: Surface = "cli"): TestContext {
  const db = createDatabase(":memory:");
  runMigrations(db);
  createVectorTable(db, new MockEmbeddingProvider());
  return makeContext({ db, surface, llm: undefined });
}

function hit(page: SearchPage, documentId: string): SearchResult {
  const found = page.items.find((r) => r.documentId === documentId);
  if (!found) throw new Error(`no hit for ${documentId}`);
  return found;
}

describe("headExcerpt", () => {
  it("returns a chunk of at most the limit whole", () => {
    const exact = "a".repeat(HEAD_EXCERPT_CHARS);
    expect(headExcerpt(exact)).toBe(exact);
    expect(headExcerpt("")).toBe("");
    expect(headExcerpt(SHORT)).toBe(SHORT);
  });

  it("cuts a longer chunk at the last whitespace within the limit", () => {
    const excerpt = headExcerpt(LONG);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(HEAD_EXCERPT_CHARS + 1);
    const text = excerpt.slice(0, -1);
    expect(LONG.startsWith(text)).toBe(true);
    expect(LONG.charAt(text.length)).toBe(" ");
    expect(text.endsWith(" ")).toBe(false);
  });

  it("cuts at the limit when the start has no whitespace", () => {
    const unbroken = "x".repeat(HEAD_EXCERPT_CHARS + 50);
    expect(headExcerpt(unbroken)).toBe(`${"x".repeat(HEAD_EXCERPT_CHARS)}…`);
  });
});

describe("search detail", () => {
  let t: TestContext;
  let long: string;
  let short: string;

  beforeEach(async () => {
    t = vectorContext();
    long = await addDoc(t, "Gateway manual", LONG);
    short = await addDoc(t, "Certificate note", SHORT);
  });

  afterEach(() => {
    t.db.close();
  });

  const search = (input: Record<string, unknown>, ctx = t.ctx): Promise<SearchPage> =>
    run(searchOperation, ctx, input);

  it.each(["cli", "api", "sdk", "mcp"] as const)(
    "returns whole chunks by default on the %s surface",
    async (surface) => {
      const ctx = { ...t.ctx, surface };
      const result = hit(await search({ query: QUERY }, ctx), long);
      expect(result.content).toContain("zeppelins");
      expect(result.content).toHaveLength(result.contentLength);
      expect(result.contentLength).toBeGreaterThan(HEAD_EXCERPT_CHARS);
    },
  );

  it("accepts only snippet and full", async () => {
    expect(SEARCH_DETAILS).toEqual(["snippet", "full"]);
    await expect(search({ query: QUERY, detail: "short" })).rejects.toThrow(/detail/);
  });

  it("snippet returns an excerpt around the stemmed match and the whole chunk's length", async () => {
    const full = hit(await search({ query: QUERY }), long);
    const excerpt = hit(await search({ query: QUERY, detail: "snippet" }), long);
    expect(excerpt.content).toContain("Deployment of the gateway");
    expect(excerpt.content.length).toBeLessThan(full.content.length);
    expect(excerpt.contentLength).toBe(full.content.length);
    expect(excerpt.content.startsWith("…")).toBe(true);
    expect(excerpt.content.endsWith("…")).toBe(true);
    expect(excerpt.content.startsWith(full.content.slice(0, 40))).toBe(false);
  });

  it("returns a chunk shorter than an excerpt whole", async () => {
    const result = hit(await search({ query: QUERY, detail: "snippet" }), short);
    expect(result.content).toContain(SHORT);
    expect(result.content).toHaveLength(result.contentLength);
  });

  it("gives a hit without a term match the start of its chunk", async () => {
    const full = hit(await search({ query: "zebra quantum xylophone" }), long);
    const result = hit(await search({ query: "zebra quantum xylophone", detail: "snippet" }), long);
    expect(result.content).toBe(headExcerpt(full.content));
    expect(result.content.length).toBeLessThan(result.contentLength);
  });

  it("gives the start of the chunk for a query without search terms", async () => {
    const result = hit(await search({ query: "?? !!", detail: "snippet" }), long);
    expect(result.content.endsWith("…")).toBe(true);
    expect(result.content.startsWith("…")).toBe(false);
    expect(result.content.length).toBeLessThan(result.contentLength);
  });

  it("gives related content the start of its chunk", async () => {
    const full = hit(await search({ relatedTo: short }), long);
    expect(full.content).toHaveLength(full.contentLength);
    const result = hit(await search({ relatedTo: short, detail: "snippet" }), long);
    expect(result.content).toBe(headExcerpt(full.content));
    expect(result.contentLength).toBe(full.content.length);
  });

  it("falls back to the start of the chunk when the keyword index fails", async () => {
    const full = (await search({ query: QUERY })).items;
    const withIndex = excerptResults(t.db, full, ["deployment"]);
    expect(hit({ items: withIndex } as SearchPage, long).content).toContain("Deployment");
    t.db.exec("DROP TABLE chunks_fts");
    const without = excerptResults(t.db, full, ["deployment"]);
    expect(hit({ items: without } as SearchPage, long).content).toBe(
      headExcerpt(hit({ items: full } as SearchPage, long).content),
    );
    expect(hit({ items: without } as SearchPage, short).content).toContain(SHORT);
  });

  it("leaves ranking, scores, relevance and citations as in full mode", async () => {
    const meta = (page: SearchPage): unknown =>
      page.items.map(({ chunkId, score, relevance, citation, contentLength }) => ({
        chunkId,
        score,
        relevance,
        citation,
        contentLength,
      }));
    const full = await search({ query: QUERY });
    const snippet = await search({ query: QUERY, detail: "snippet" });
    expect(meta(snippet)).toEqual(meta(full));
    expect(snippet.confidence).toBe(full.confidence);
    expect(snippet.total).toBe(full.total);
    expect(full.items[0]?.relevance?.termCoverage).toBeGreaterThan(0);
  });

  it("returns context chunks whole in snippet mode", async () => {
    const section = (name: string): string =>
      `## ${name}\n\n${`The ${name} section explains one part of the gateway in detail. `.repeat(16)}`;
    const manual = await addDoc(
      t,
      "Sectioned manual",
      [section("install"), section("rollback"), section("monitoring")].join("\n\n"),
    );
    const chunks = t.db
      .prepare("SELECT id, content FROM chunks WHERE document_id = ? ORDER BY chunk_index")
      .all(manual) as Array<{ id: string; content: string }>;
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    const page = await search({ query: "rollback section", detail: "snippet", contextChunks: 1 });
    const middle = page.items.find((r) => r.chunkId === chunks[1]!.id);
    expect(middle).toBeDefined();
    expect(middle!.content.length).toBeLessThan(middle!.contentLength);
    expect(middle!.contextBefore?.map((c) => c.content)).toEqual([chunks[0]!.content]);
    expect(middle!.contextAfter?.map((c) => c.content)).toEqual([chunks[2]!.content]);
  });

  it("a saved search run on the MCP surface returns whole chunks", async () => {
    const ctx = { ...t.ctx, surface: "mcp" as const };
    await run(saveSearchOperation, ctx, { name: "gateway", query: QUERY });
    const result = await run(runSavedSearchOperation, ctx, { search: "gateway" });
    const item = result.items.find((r) => r.documentId === long);
    expect(item?.content.length).toBe(item?.contentLength);
    expect(item?.content).toContain("zeppelins");
  });

  describe("MCP formatter", () => {
    it("adds the hint only when a result is an excerpt", async () => {
      const full = formatSearchResults(await search({ query: QUERY }));
      expect(full).not.toContain(HINT);
      const snippet = formatSearchResults(await search({ query: QUERY, detail: "snippet" }));
      const lines = snippet.split("\n");
      expect(lines[0]).toMatch(/^Results 1-2/);
      expect(lines[1]).toBe(`${HINT}, or use get-document / grep-document`);
      expect(snippet).not.toContain("zeppelins");
    });

    it("adds no hint when every chunk fits in an excerpt", async () => {
      const page = await search({ query: QUERY, detail: "snippet", limit: 10 });
      const onlyShort = { ...page, items: page.items.filter((r) => r.documentId === short) };
      expect(formatSearchResults(onlyShort)).not.toContain(HINT);
    });

    it("puts the hint after the confidence note", async () => {
      const page = await search({ query: "zebra quantum xylophone", detail: "snippet" });
      expect(page.confidence).toBe("low");
      const lines = formatSearchResults(page).split("\n");
      expect(lines[1]).toMatch(/^Weak match/);
      expect(lines[2]).toContain(HINT);
    });
  });
});

describe("MCP search tool detail", () => {
  let t: TestContext;
  let client: Client;
  let close: () => Promise<void>;
  let long: string;
  let short: string;

  beforeEach(async () => {
    t = vectorContext("mcp");
    long = await addDoc(t, "Gateway manual", LONG);
    short = await addDoc(t, "Certificate note", SHORT);
    const mcp = createMcpServer({ ctx: t.ctx, toolsets: [] });
    client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.server.connect(serverTransport), client.connect(clientTransport)]);
    close = async (): Promise<void> => {
      await client.close();
      await mcp.close();
    };
  });

  afterEach(async () => {
    await close();
    t.db.close();
  });

  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    const text = result.content.map((c) => c.text ?? "").join("\n");
    expect(result.isError === true, text).toBe(false);
    return text;
  }

  it("shows snippet as the default in the tool's input schema", async () => {
    const { tools } = await client.listTools();
    const detail = tools.find((tool) => tool.name === "search")?.inputSchema.properties?.[
      "detail"
    ] as { default?: string; enum?: string[]; description?: string };
    expect(detail.default).toBe("snippet");
    expect(detail.enum).toEqual(["snippet", "full"]);
    expect(detail.description).toContain("snippet (default)");
    expect(searchOperation.input.parse({ query: "q" }).detail).toBe("full");
  });

  it("returns excerpts when detail is omitted", async () => {
    const text = await call("search", { query: QUERY });
    expect(text).toContain(HINT);
    expect(text).toContain("Deployment of the gateway");
    expect(text).not.toContain("zeppelins");
    expect(text).toContain(`documentId: ${long}`);
  });

  it("returns whole chunks with detail full, and excerpts with detail snippet", async () => {
    const full = await call("search", { query: QUERY, detail: "full" });
    expect(full).not.toContain(HINT);
    expect(full).toContain("zeppelins");
    const snippet = await call("search", { query: QUERY, detail: "snippet" });
    expect(snippet).toContain(HINT);
    expect(snippet).not.toContain("zeppelins");
  });

  it("returns the start of related chunks by default", async () => {
    const text = await call("search", { relatedTo: short });
    expect(text).toContain(HINT);
    expect(text).toContain(OPENING.slice(0, 60));
    expect(text).not.toContain("zeppelins");
    expect(await call("search", { relatedTo: short, detail: "full" })).toContain("zeppelins");
  });

  it("ask still reads whole chunks", async () => {
    const text = await call("ask", { question: `How is ${QUERY} done?` });
    expect(text).toContain("Passthrough mode");
    expect(text).toContain("Deployment of the gateway");
    expect(text).toContain("zeppelins");
  });
});

describe("registerOperationTool overrides", () => {
  const server = (): McpServer => new McpServer({ name: "test", version: "0" });
  const format = (): string => "";

  it("rejects an override of a field the operation does not have", () => {
    const t = makeContext({ surface: "mcp" });
    expect(() =>
      registerOperationTool(server(), searchOperation, t.ctx, {
        format,
        overrides: { detial: z.string() },
      }),
    ).toThrow('Tool search overrides "detial", which is not one of its input fields');
    t.db.close();
  });

  it("rejects an override of a field the tool omits", () => {
    const t = makeContext({ surface: "mcp" });
    expect(() =>
      registerOperationTool(server(), searchOperation, t.ctx, {
        name: "find",
        format,
        omit: ["detail"],
        overrides: { detail: z.string() },
      }),
    ).toThrow('Tool find overrides "detail"');
    t.db.close();
  });

  it("registers a tool whose overrides name input fields", () => {
    const t = makeContext({ surface: "mcp" });
    expect(
      registerOperationTool(server(), searchOperation, t.ctx, {
        format,
        overrides: { limit: z.number().default(3).describe("Maximum results") },
      }),
    ).toBe("search");
    t.db.close();
  });
});
