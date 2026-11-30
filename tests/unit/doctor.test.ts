/**
 * `libscope doctor` source check: bootstrap() is replaced by an in-memory database, so the
 * command reads no real knowledge base.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { testConfig } from "./operations/helpers.js";

let db: Database.Database;

vi.mock("../../src/core/bootstrap.js", () => ({
  bootstrap: (): unknown => ({
    db,
    provider: new MockEmbeddingProvider(),
    config: testConfig(),
    dbPath: ":memory:",
    close: (): void => {},
  }),
}));

vi.mock("../../src/core/source-health.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/source-health.js")>();
  return { ...actual, checkSources: vi.fn(actual.checkSources) };
});

const { checkSources } = await import("../../src/core/source-health.js");
const { main } = await import("../../src/cli/index.js");
const { runDoctor } = await import("../../src/cli/commands/doctor.js");
const { closeContext } = await import("../../src/cli/context.js");
const { invalidateConfigCache } = await import("../../src/config.js");
type DoctorReport = Awaited<ReturnType<typeof runDoctor>>;

let home: string;
let dir: string;
const savedHome = process.env["HOME"];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "libscope-doctor-"));
  process.env["HOME"] = home;
});

afterAll(() => {
  process.env["HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  db = createTestDb();
  dir = mkdtempSync(join(tmpdir(), "libscope-doctor-files-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  closeContext();
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.mocked(checkSources).mockClear();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function addFileDoc(name: string, present: boolean): string {
  const path = join(dir, name);
  if (present) writeFileSync(path, name);
  db.prepare(
    "INSERT INTO documents (id, source_type, title, content, url) VALUES (?, 'manual', ?, 'c', ?)",
  ).run(`id-${name}`, name, path);
  return path;
}

async function doctor(...flags: string[]): Promise<string> {
  await main(["node", "libscope", "doctor", "--fix", ...flags]);
  return vi.mocked(console.log).mock.calls.flat().join("\n");
}

async function jsonReport(): Promise<DoctorReport> {
  return JSON.parse(await doctor("--json")) as DoctorReport;
}

function sourcesCheck(report: DoctorReport): DoctorReport["checks"][number] | undefined {
  return report.checks.find((c) => c.name === "sources");
}

describe("doctor: reranker check", () => {
  const rerankerCheck = (report: DoctorReport): DoctorReport["checks"][number] | undefined =>
    report.checks.find((c) => c.name === "reranker");

  afterEach(() => {
    delete process.env["LIBSCOPE_SEARCH_RERANKER"];
    delete process.env["LIBSCOPE_SEARCH_RERANK_TOP_N"];
    invalidateConfigCache();
  });

  it("is absent when no reranker is configured", async () => {
    invalidateConfigCache();
    expect(rerankerCheck(await runDoctor(false))).toBeUndefined();
  });

  it("names the model and top N, and says the model is not downloaded yet", async () => {
    process.env["LIBSCOPE_SEARCH_RERANKER"] = "local";
    process.env["LIBSCOPE_SEARCH_RERANK_TOP_N"] = "7";
    invalidateConfigCache();
    expect(rerankerCheck(await runDoctor(false))).toEqual({
      name: "reranker",
      status: "ok",
      detail:
        "cross-encoder/ms-marco-MiniLM-L6-v2, top 7 results, " +
        "model is downloaded on the first reranked search",
    });
  });

  it("says when the model files are cached, and prints the check", async () => {
    process.env["LIBSCOPE_SEARCH_RERANKER"] = "local";
    invalidateConfigCache();
    const modelDir = join(home, ".libscope", "models", "cross-encoder", "ms-marco-MiniLM-L6-v2");
    mkdirSync(join(modelDir, "onnx"), { recursive: true });
    writeFileSync(join(modelDir, "tokenizer.json"), "");
    writeFileSync(join(modelDir, "tokenizer_config.json"), "");
    expect(await doctor()).toContain("model is downloaded on the first reranked search");
    writeFileSync(join(modelDir, "onnx", "model.onnx"), "");
    try {
      expect(await doctor()).toContain(
        "✓ reranker: cross-encoder/ms-marco-MiniLM-L6-v2, top 20 results, model cached",
      );
    } finally {
      rmSync(join(home, ".libscope", "models"), { recursive: true, force: true });
    }
  });
});

describe("doctor: sources check", () => {
  it("is ok when every local source file is present", async () => {
    addFileDoc("a.md", true);
    addFileDoc("b.md", true);
    const output = await doctor();
    expect(output).toContain("✓ sources: 2 local source files present");
    expect(process.exitCode).toBeUndefined();
  });

  it("uses the singular for one file", async () => {
    addFileDoc("a.md", true);
    expect(await doctor()).toContain("✓ sources: 1 local source file present");
  });

  it("is ok when no document comes from a local file", async () => {
    db.prepare(
      "INSERT INTO documents (id, source_type, title, content, url) VALUES ('web', 'manual', 't', 'c', 'https://example.com/a')",
    ).run();
    const report = await runDoctor(true);
    expect(sourcesCheck(report)).toEqual({
      name: "sources",
      status: "ok",
      detail: "no documents come from local files",
    });
    expect(report.sources).toEqual({ checked: 0, problemCount: 0, problems: [] });
  });

  it("warns with the missing files and does not fail the command", async () => {
    addFileDoc("present.md", true);
    const gone = addFileDoc("gone.md", false);
    const output = await doctor();
    expect(output).toContain(
      "⚠ sources: 1 of 2 documents point at a local file that is missing or unreadable",
    );
    expect(output).toContain("    fix: libscope docs delete <documentId>, or restore the file");
    expect(output).toContain(`    missing: ${gone} (id-gone.md)`);
    expect(output).not.toContain("more (use --json)");
    expect(process.exitCode).toBeUndefined();
  });

  it("lists ten problems and counts the rest", async () => {
    for (let i = 0; i < 13; i++) addFileDoc(`gone-${String(i).padStart(2, "0")}.md`, false);
    const output = await doctor();
    expect(output).toContain("⚠ sources: 13 of 13 documents point at");
    expect(output.match(/ {4}missing: /g)).toHaveLength(10);
    expect(output).toContain("(id-gone-09.md)");
    expect(output).not.toContain("(id-gone-10.md)");
    expect(output).toContain("    ... and 3 more (use --json)");
  });

  it("counts the rest from the full number when the check returns fewer problems", async () => {
    for (let i = 0; i < 103; i++) addFileDoc(`gone-${String(i).padStart(3, "0")}.md`, false);
    const output = await doctor();
    expect(output).toContain("⚠ sources: 103 of 103 documents point at");
    expect(output.match(/ {4}missing: /g)).toHaveLength(10);
    expect(output).toContain("    ... and 93 more (use --json)");
  });

  it("keeps the wording for one document", async () => {
    addFileDoc("gone.md", false);
    expect(await doctor()).toContain(
      "⚠ sources: 1 of 1 documents point at a local file that is missing or unreadable",
    );
  });

  it("lists exactly ten problems without a remainder line", async () => {
    for (let i = 0; i < 10; i++) addFileDoc(`gone-${i}.md`, false);
    const output = await doctor();
    expect(output.match(/ {4}missing: /g)).toHaveLength(10);
    expect(output).not.toContain("more (use --json)");
  });

  it("puts the result in the JSON report", async () => {
    addFileDoc("present.md", true);
    const gone = addFileDoc("gone.md", false);
    const report = await jsonReport();
    expect(report.sources).toEqual({
      checked: 2,
      problemCount: 1,
      problems: [{ documentId: "id-gone.md", title: "gone.md", path: gone, problem: "missing" }],
    });
    expect(sourcesCheck(report)).toMatchObject({ status: "warn" });
  });

  it("reports a failed check as an error and exits 1", async () => {
    vi.mocked(checkSources).mockImplementationOnce(() => {
      throw new Error("disk went away");
    });
    const output = await doctor();
    expect(output).toContain("✗ sources: disk went away");
    expect(process.exitCode).toBe(1);
  });

  it("leaves the failed check out of the report's sources", async () => {
    vi.mocked(checkSources).mockImplementationOnce(() => {
      throw new Error("disk went away");
    });
    const report = await runDoctor(true);
    expect(report.sources).toBeUndefined();
    expect(sourcesCheck(report)).toEqual({
      name: "sources",
      status: "error",
      detail: "disk went away",
    });
  });

  it("skips the check when the database does not exist", async () => {
    const report = await runDoctor(false);
    expect(sourcesCheck(report)).toBeUndefined();
    expect(report.sources).toBeUndefined();
    expect(checkSources).not.toHaveBeenCalled();
  });

  it("skips the check when the overview fails", async () => {
    db.exec(
      "DROP TABLE schema_version; DROP TABLE document_tags; DROP TABLE ratings; DROP TABLE chunks",
    );
    db.exec("PRAGMA foreign_keys = OFF; DROP TABLE documents");
    const report = await runDoctor(true);
    expect(report.overview).toBeUndefined();
    expect(sourcesCheck(report)).toBeUndefined();
    expect(checkSources).not.toHaveBeenCalled();
  });
});
