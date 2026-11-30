/**
 * Files and runtime shared by the models that run in-process (embedding models and the
 * reranker): download of a pinned Hugging Face ONNX export into ~/.libscope/models, and
 * loading of its tokenizer and inference session.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { availableParallelism, homedir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { InferenceSession, Tensor } from "onnxruntime-web";
import { FetchError } from "../errors.js";
import { forEachSequential } from "../utils/async.js";
import { withRetry } from "../utils/retry.js";

const TOKENIZER_FILE = "tokenizer.json";
const TOKENIZER_CONFIG_FILE = "tokenizer_config.json";
// Full precision: the quantized export's vectors drift from the original model's.
const ONNX_FILE = "onnx/model.onnx";
/** The files of a model's ONNX export that loadOnnxModel reads. */
const MODEL_FILES = [TOKENIZER_FILE, TOKENIZER_CONFIG_FILE, ONNX_FILE] as const;

/** Download events while the model files are fetched (first use only). */
export interface ModelDownloadEvent {
  /** "progress" while a file downloads, then "ready" once all files are cached. */
  status: "progress" | "ready";
  file?: string | undefined;
  /** Percent of `file` downloaded (status "progress"). */
  progress?: number | undefined;
}

/** Directory where the local models are cached (`~/.libscope/models`). */
export function getModelCacheDir(): string {
  return join(homedir(), ".libscope", "models");
}

/** Hugging Face repository and pinned revision of a model's ONNX export. */
export interface ModelSource {
  repo: string;
  revision: string;
}

/** Download one model file into the cache, through a temporary file of this download. */
async function downloadModelFile(
  model: ModelSource,
  file: string,
  dest: string,
  onProgress: ((event: ModelDownloadEvent) => void) | undefined,
): Promise<void> {
  const url = `https://huggingface.co/${model.repo}/resolve/${model.revision}/${file}`;
  const partial = `${dest}.${randomUUID()}.partial`;
  await mkdir(dirname(dest), { recursive: true });
  await withRetry(async () => {
    try {
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        throw new FetchError(`Download of ${url} failed: HTTP ${res.status}`);
      }
      const total = Number(res.headers.get("content-length"));
      let received = 0;
      await pipeline(
        res.body as AsyncIterable<Uint8Array>,
        async function* (parts: AsyncIterable<Uint8Array>) {
          for await (const part of parts) {
            received += part.length;
            if (onProgress && total > 0) {
              onProgress({ status: "progress", file, progress: (received / total) * 100 });
            }
            yield part;
          }
        },
        createWriteStream(partial),
      );
      await rename(partial, dest);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => undefined);
      throw err;
    }
  });
}

function missingModelFiles(modelDir: string): string[] {
  return MODEL_FILES.filter((file) => !existsSync(join(modelDir, file)));
}

/** True when every file of the model is in the cache. */
export function isModelCached(model: ModelSource): boolean {
  return missingModelFiles(join(getModelCacheDir(), model.repo)).length === 0;
}

/**
 * Make sure the files of the model are in the cache, downloading the missing ones, and return
 * the model's directory. `onProgress` is called only when something is downloaded.
 */
async function ensureModelFiles(
  model: ModelSource,
  onProgress: ((event: ModelDownloadEvent) => void) | undefined,
): Promise<string> {
  const modelDir = join(getModelCacheDir(), model.repo);
  const missing = missingModelFiles(modelDir);
  // One file at a time, so that download progress reports one file at a time.
  await forEachSequential(missing, (file) =>
    downloadModelFile(model, file, join(modelDir, file), onProgress),
  );
  if (missing.length > 0) onProgress?.({ status: "ready" });
  return modelDir;
}

/**
 * The part of the @huggingface/tokenizers Tokenizer used here. The package's own type
 * declarations use extensionless imports, which do not resolve under NodeNext.
 */
export interface Tokenizer {
  encode(text: string, options?: { add_special_tokens?: boolean }): { ids: number[] };
}

interface TokenizersModule {
  Tokenizer: new (tokenizerJson: object, tokenizerConfig: object) => Tokenizer;
}

/** Tokenizer and inference session of a loaded model. */
export interface LoadedModel {
  tokenizer: Tokenizer;
  session: InferenceSession;
  Tensor: typeof Tensor;
}

/**
 * Download the model's missing files, then load its tokenizer and ONNX session. `onProgress`
 * is called only when something is downloaded.
 */
export async function loadLocalModel(
  model: ModelSource,
  onProgress: ((event: ModelDownloadEvent) => void) | undefined,
): Promise<LoadedModel> {
  return loadOnnxModel(await ensureModelFiles(model, onProgress));
}

/** Load the tokenizer and ONNX session from a directory that holds MODEL_FILES. */
async function loadOnnxModel(modelDir: string): Promise<LoadedModel> {
  // Dynamic imports so that commands without a model do not load the runtime.
  const [{ Tokenizer }, ort] = await Promise.all([
    import("@huggingface/tokenizers") as Promise<unknown> as Promise<TokenizersModule>,
    import("onnxruntime-web"),
  ]);
  const [tokenizerJson, tokenizerConfig, onnx] = await Promise.all([
    readFile(join(modelDir, TOKENIZER_FILE), "utf8"),
    readFile(join(modelDir, TOKENIZER_CONFIG_FILE), "utf8"),
    readFile(join(modelDir, ONNX_FILE)),
  ]);
  // The runtime's default is min(4, cores / 2) threads.
  ort.env.wasm.numThreads = availableParallelism();
  return {
    tokenizer: new Tokenizer(
      JSON.parse(tokenizerJson) as object,
      JSON.parse(tokenizerConfig) as object,
    ),
    session: await ort.InferenceSession.create(onnx),
    Tensor: ort.Tensor,
  };
}
