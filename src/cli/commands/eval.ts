/** `libscope eval <file>`: measure search quality with queries whose relevant documents are known. */
import type { Command } from "commander";
import { readFileSync } from "node:fs";
import type { EvalReport } from "../../core/evaluation.js";
import { evaluateSearchOperation } from "../../core/operations/index.js";
import { ValidationError } from "../../errors.js";
import { defined } from "../options.js";
import { run } from "../run.js";

/** The queries of a query file: a JSON array, or an object with a `queries` array. */
export function readQueryFile(file: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch (err) {
    throw new ValidationError(
      `Cannot read the query file ${file}: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  const queries = Array.isArray(parsed)
    ? parsed
    : (parsed as { queries?: unknown } | null)?.queries;
  if (!Array.isArray(queries)) {
    throw new ValidationError(
      `The query file ${file} must hold a JSON array of queries, or an object with a "queries" array`,
    );
  }
  return queries as unknown[];
}

interface EvalFlags {
  k?: number;
  anyStatus?: boolean;
  /** Commander sets this to true unless --no-rerank is given. */
  rerank?: boolean;
}

export function evalInput(file: string, flags: EvalFlags): Record<string, unknown> {
  return defined({
    queries: readQueryFile(file),
    k: flags.k,
    documentStatus: flags.anyStatus === true ? "any" : undefined,
    rerank: flags.rerank === false ? false : undefined,
  });
}

export function printEvalReport(report: EvalReport): void {
  for (const q of report.queries) {
    const unresolved =
      q.unresolved.length > 0 ? `  (no such document: ${q.unresolved.join(", ")})` : "";
    console.log(
      `recall ${q.recall.toFixed(2)}  rr ${q.reciprocalRank.toFixed(2)}  ` +
        `${q.confidence.padEnd(6)}  ${q.query}${unresolved}`,
    );
  }
  const model = [report.embedding.provider, report.embedding.model].filter(Boolean).join("/");
  console.log(
    `\nrecall@${report.k} ${report.recall.toFixed(3)} | MRR ${report.mrr.toFixed(3)} | ` +
      `${report.queryCount} queries | embedding ${model} | ` +
      `reranked ${report.rerankedQueries} of ${report.queryCount} queries`,
  );
}

export function register(program: Command): void {
  program
    .command("eval <file>")
    .description(
      "Run the queries of a JSON file against the index and report recall@k and MRR for their expected documents",
    )
    .option("-k <n>", "Documents per query that count (default 5, max 50)", Number)
    .option("--no-rerank", "Skip the configured reranker (search.reranker)")
    .option("--any-status", "Ignore document status: include wrong and do not lower superseded")
    .action(async (file: string, flags: EvalFlags) => {
      await run(evaluateSearchOperation, evalInput(file, flags), printEvalReport, {
        embeddings: true,
      });
    });
}
