import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { LibScopeConfig } from "../../src/config.js";

const CLS = 101;
const SEP = 102;
const run = vi.fn();
const fetchMock = vi.fn();
const existsSync = vi.fn();
const rename = vi.fn();
const rm = vi.fn();
const written = new Map<string, Buffer[]>();

vi.stubGlobal("fetch", fetchMock);

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync,
    createWriteStream: vi.fn((path: string) => {
      const chunks: Buffer[] = [];
      written.set(path, chunks);
      return new Writable({
        write(chunk: Buffer, _encoding, done): void {
          chunks.push(chunk);
          done();
        },
      });
    }),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    mkdir: vi.fn(() => Promise.resolve(undefined)),
    readFile: vi.fn(() => Promise.resolve("{}")),
    rename,
    rm,
  };
});

vi.mock("../../src/utils/retry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/utils/retry.js")>();
  return {
    withRetry: <T>(fn: () => Promise<T>): Promise<T> => original.withRetry(fn, { baseDelayMs: 0 }),
  };
});

/** One token per word: its length. Special tokens are added unless switched off. */
vi.mock("@huggingface/tokenizers", () => ({
  Tokenizer: class {
    encode(text: string, options?: { add_special_tokens?: boolean }): { ids: number[] } {
      const words = text.split(" ").map((w) => w.length);
      return { ids: options?.add_special_tokens === false ? words : [CLS, ...words, SEP] };
    }
  },
}));

vi.mock("onnxruntime-web", () => ({
  env: { wasm: {} },
  InferenceSession: { create: vi.fn(() => Promise.resolve({ run })) },
  Tensor: class {
    constructor(
      readonly type: string,
      readonly data: BigInt64Array,
      readonly dims: number[],
    ) {}
  },
}));

const { LocalReranker, RERANKER_MODEL, buildPairInput, createReranker, sigmoid } =
  await import("../../src/providers/reranker.js");
const { getModelCacheDir } = await import("../../src/providers/model-files.js");
const { RerankerError } = await import("../../src/errors.js");
const { initLogger } = await import("../../src/logger.js");

interface Feeds {
  input_ids: { data: BigInt64Array; dims: number[] };
  attention_mask: { data: BigInt64Array };
  token_type_ids: { data: BigInt64Array };
}

function feedsOf(call: number): Feeds {
  return run.mock.calls[call]![0] as Feeds;
}

/** The session answers each pair with the logit queued for it. */
function mockLogits(...logits: number[]): void {
  for (const logit of logits) {
    run.mockResolvedValueOnce({ logits: { data: new Float32Array([logit]) } });
  }
}

beforeAll(() => {
  initLogger("silent");
});

beforeEach(() => {
  run.mockReset();
  fetchMock.mockReset();
  existsSync.mockReset();
  existsSync.mockReturnValue(true);
  rename.mockReset();
  rm.mockReset();
  written.clear();
});

describe("buildPairInput", () => {
  it("joins query and passage with a final [SEP] and marks the passage segment", () => {
    expect(buildPairInput([CLS, 7, 8, SEP], [20, 21], 512, 64)).toEqual({
      ids: [CLS, 7, 8, SEP, 20, 21, SEP],
      typeIds: [0, 0, 0, 0, 1, 1, 1],
    });
  });

  it("cuts a long passage so that the pair is exactly maxTokens with a final [SEP]", () => {
    const passage = Array.from({ length: 50 }, (_, i) => 200 + i);
    const { ids, typeIds } = buildPairInput([CLS, 7, SEP], passage, 10, 64);
    expect(ids).toEqual([CLS, 7, SEP, 200, 201, 202, 203, 204, 205, SEP]);
    expect(typeIds).toEqual([0, 0, 0, 1, 1, 1, 1, 1, 1, 1]);
  });

  it("cuts a query longer than maxQueryTokens and keeps its [SEP]", () => {
    const query = [CLS, 1, 2, 3, 4, 5, SEP];
    const { ids, typeIds } = buildPairInput(query, [20, 21], 512, 4);
    expect(ids).toEqual([CLS, 1, 2, SEP, 20, 21, SEP]);
    expect(typeIds).toEqual([0, 0, 0, 0, 1, 1, 1]);
  });

  it("keeps a query of exactly maxQueryTokens whole", () => {
    expect(buildPairInput([CLS, 1, 2, SEP], [20], 512, 4).ids).toEqual([CLS, 1, 2, SEP, 20, SEP]);
  });

  it("accepts an empty passage", () => {
    expect(buildPairInput([CLS, 7, SEP], [], 512, 64)).toEqual({
      ids: [CLS, 7, SEP, SEP],
      typeIds: [0, 0, 0, 1],
    });
  });

  it("leaves no room for the passage when the query fills maxTokens", () => {
    expect(buildPairInput([CLS, 1, 2, SEP], [20, 21], 5, 64).ids).toEqual([CLS, 1, 2, SEP, SEP]);
  });

  it("rejects query ids without special tokens", () => {
    expect(() => buildPairInput([], [20], 512, 64)).toThrow(RerankerError);
    expect(() => buildPairInput([CLS], [20], 512, 64)).toThrow(RerankerError);
  });
});

describe("sigmoid", () => {
  it("maps 0 to 0.5 and saturates at both ends", () => {
    expect(sigmoid(0)).toBe(0.5);
    expect(sigmoid(40)).toBeCloseTo(1, 12);
    expect(sigmoid(1000)).toBe(1);
    expect(sigmoid(-1000)).toBe(0);
    expect(sigmoid(-40)).toBeGreaterThan(0);
  });
});

describe("LocalReranker.score", () => {
  it("returns the sigmoid of each logit in input order", async () => {
    mockLogits(0, 8, -8);
    const scores = await new LocalReranker().score("how to retry", ["a bb", "ccc", "dddd e"]);
    expect(scores).toEqual([0.5, sigmoid(8), sigmoid(-8)]);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("feeds [CLS] query [SEP] passage [SEP] with segment ids and a full attention mask", async () => {
    mockLogits(1);
    await new LocalReranker().score("ab cde", ["x yy zzz"]);
    const feeds = feedsOf(0);
    expect([...feeds.input_ids.data]).toEqual([CLS, 2, 3, SEP, 1, 2, 3, SEP].map(BigInt));
    expect([...feeds.token_type_ids.data]).toEqual([0, 0, 0, 0, 1, 1, 1, 1].map(BigInt));
    expect([...feeds.attention_mask.data]).toEqual(new Array(8).fill(1n));
    expect(feeds.input_ids.dims).toEqual([1, 8]);
  });

  it("truncates a long pair to the model's token limit", async () => {
    mockLogits(1);
    await new LocalReranker().score("q", [new Array(2000).fill("w").join(" ")]);
    const ids = feedsOf(0).input_ids.data;
    expect(ids).toHaveLength(RERANKER_MODEL.maxTokens);
    expect(ids.at(-1)).toBe(BigInt(SEP));
  });

  it("returns [] for no passages without loading the model", async () => {
    existsSync.mockReturnValue(false);
    expect(await new LocalReranker().score("query", [])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("scores a blank passage 0 without running the model", async () => {
    mockLogits(8);
    expect(await new LocalReranker().score("query", ["  \n", "text"])).toEqual([0, sigmoid(8)]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["", "   "])("rejects the blank query %j", async (query) => {
    await expect(new LocalReranker().score(query, ["text"])).rejects.toBeInstanceOf(RerankerError);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("rejects the logit %d", async (logit) => {
    mockLogits(logit);
    await expect(new LocalReranker().score("query", ["text"])).rejects.toMatchObject({
      code: "RERANKER_ERROR",
      message: expect.stringContaining("no finite score") as unknown,
    });
  });

  it("rejects an output without logits", async () => {
    run.mockResolvedValueOnce({});
    await expect(new LocalReranker().score("query", ["text"])).rejects.toBeInstanceOf(
      RerankerError,
    );
  });

  it("names both remedies when inference fails", async () => {
    run.mockRejectedValueOnce(new Error("out of memory"));
    const failure = new LocalReranker().score("query", ["text"]);
    await expect(failure).rejects.toBeInstanceOf(RerankerError);
    await expect(failure).rejects.toThrow(/out of memory.*search\.reranker none.*rerank: false/);
  });
});

describe("LocalReranker model files", () => {
  const { repo, revision } = RERANKER_MODEL;
  const content = new Uint8Array([1, 2, 3, 4]);
  const tokenizerDest = join(getModelCacheDir(), repo, "tokenizer.json");

  function okResponse(): Promise<Response> {
    return Promise.resolve(new Response(content, { headers: { "content-length": "4" } }));
  }

  beforeEach(() => {
    rename.mockResolvedValue(undefined);
    rm.mockResolvedValue(undefined);
  });

  it("does not fetch when the files are cached", async () => {
    mockLogits(1);
    const reranker = new LocalReranker();
    const events: unknown[] = [];
    reranker.onDownloadProgress = (event): void => {
      events.push(event);
    };
    await reranker.score("query", ["text"]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("downloads the files of the pinned revision into the model's cache directory", async () => {
    existsSync.mockReturnValue(false);
    fetchMock.mockImplementation(okResponse);
    mockLogits(1);
    const reranker = new LocalReranker();
    const events: unknown[] = [];
    reranker.onDownloadProgress = (event): void => {
      events.push(event);
    };

    await reranker.score("query", ["text"]);

    expect(fetchMock.mock.calls.map((call) => call[0] as string)).toEqual(
      ["tokenizer.json", "tokenizer_config.json", "onnx/model.onnx"].map(
        (file) => `https://huggingface.co/${repo}/resolve/${revision}/${file}`,
      ),
    );
    expect(revision).toMatch(/^[0-9a-f]{40}$/);
    const renamed = rename.mock.calls.map((call) => call[1] as string);
    expect(renamed).toContain(tokenizerDest);
    expect(renamed).toContain(join(getModelCacheDir(), repo, "onnx/model.onnx"));
    expect(events).toContainEqual({ status: "progress", file: "onnx/model.onnx", progress: 100 });
    expect(events.at(-1)).toEqual({ status: "ready" });
  });

  it("downloads only the missing file", async () => {
    existsSync.mockImplementation((path: string) => !path.endsWith("model.onnx"));
    fetchMock.mockImplementation(okResponse);
    mockLogits(1);
    await new LocalReranker().score("query", ["text"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toContain("/onnx/model.onnx");
  });

  it("removes the partial file when a download fails, and loads again on the next call", async () => {
    existsSync.mockReturnValue(false);
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 503 })));
    const reranker = new LocalReranker();

    const failure = reranker.score("query", ["text"]);
    await expect(failure).rejects.toBeInstanceOf(RerankerError);
    await expect(failure).rejects.toThrow(/search\.reranker none.*rerank: false/);
    await expect(failure).rejects.toMatchObject({
      cause: { message: expect.stringContaining("HTTP 503") as unknown },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(rm).toHaveBeenCalledTimes(4);
    for (const [path, options] of rm.mock.calls as Array<[string, unknown]>) {
      expect(path.startsWith(`${tokenizerDest}.`) && path.endsWith(".partial")).toBe(true);
      expect(options).toEqual({ force: true });
    }
    expect(rename).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    fetchMock.mockImplementation(okResponse);
    mockLogits(0);
    expect(await reranker.score("query", ["text"])).toEqual([0.5]);
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("loads the model once for several calls", async () => {
    existsSync.mockReturnValue(false);
    fetchMock.mockImplementation(okResponse);
    mockLogits(1, 1);
    const reranker = new LocalReranker();
    await reranker.score("query", ["text"]);
    await reranker.score("query", ["text"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("createReranker", () => {
  const base = { embedding: { provider: "local" } } as LibScopeConfig;

  it("creates no reranker when the search section is absent", () => {
    expect(createReranker(base)).toBeUndefined();
  });

  it("creates no reranker for none", () => {
    expect(createReranker({ ...base, search: { reranker: "none" } })).toBeUndefined();
    expect(createReranker({ ...base, search: {} })).toBeUndefined();
  });

  it("creates the local reranker without loading the model", () => {
    existsSync.mockReturnValue(false);
    const reranker = createReranker({ ...base, search: { reranker: "local" } });
    expect(reranker).toBeInstanceOf(LocalReranker);
    expect(reranker).toMatchObject({ name: "local", model: RERANKER_MODEL.model });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
