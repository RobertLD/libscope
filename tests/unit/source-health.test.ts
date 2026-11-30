import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTestDb, createTestDbWithVec } from "../fixtures/test-db.js";
import { MockEmbeddingProvider } from "../fixtures/mock-provider.js";
import { installPack } from "../../src/core/packs.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

const { checkSources, localSourcePath } = await import("../../src/core/source-health.js");

describe("localSourcePath", () => {
  it("returns null without a URL", () => {
    expect(localSourcePath(null)).toBeNull();
    expect(localSourcePath("")).toBeNull();
  });

  it("returns an absolute path as it is", () => {
    expect(localSourcePath("/notes/guide.md")).toBe("/notes/guide.md");
    expect(localSourcePath("/notes/with space/guïde 文書.md")).toBe(
      "/notes/with space/guïde 文書.md",
    );
  });

  it("converts a file:// URL, decoding escapes", () => {
    const path = join(tmpdir(), "with space", "guïde.md");
    expect(localSourcePath(pathToFileURL(path).href)).toBe(path);
  });

  it("returns null for a file:// URL that names no local path", () => {
    expect(localSourcePath("file://remote-host/share/a.md")).toBeNull();
    expect(localSourcePath("file:///notes/a%2Fb.md")).toBeNull();
  });

  it("returns the note path of an obsidian:// URL with an absolute vault path", () => {
    expect(localSourcePath("obsidian:///vaults/notes/daily/today.md")).toBe(
      "/vaults/notes/daily/today.md",
    );
  });

  it("returns null for an obsidian:// URL without an absolute path", () => {
    expect(localSourcePath("obsidian://open?vault=notes&file=today")).toBeNull();
    expect(localSourcePath("obsidian://")).toBeNull();
  });

  it("ignores remote URLs, other schemes, repository files and relative paths", () => {
    for (const url of [
      "http://example.com/a.md",
      "https://example.com/docs/a.md",
      "https://example.com/org/repo#docs/a.md",
      "ftp://example.com/a.md",
      "notion://page/123",
      "docs/a.md",
      "./a.md",
      "a.md",
      "   ",
    ]) {
      expect(localSourcePath(url), url).toBeNull();
    }
  });
});

describe("checkSources", () => {
  let db: Database.Database;
  let dir: string;

  function addDoc(id: string, url: string | null): void {
    db.prepare(
      "INSERT INTO documents (id, source_type, title, content, url) VALUES (?, 'manual', ?, 'c', ?)",
    ).run(id, `Title ${id}`, url);
  }

  beforeEach(() => {
    db = createTestDb();
    dir = mkdtempSync(join(tmpdir(), "libscope-sources-"));
  });

  afterEach(() => {
    vi.mocked(statSync).mockClear();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports nothing for an empty knowledge base", () => {
    expect(checkSources(db)).toEqual({ checked: 0, problems: [] });
  });

  it("finds missing files among path, file:// and obsidian:// sources", () => {
    const present = join(dir, "present.md");
    writeFileSync(present, "x");
    const folder = join(dir, "folder");
    mkdirSync(folder);
    const deleted = join(dir, "deleted.md");
    const underFile = join(present, "child.md");
    const missingUrlFile = join(dir, "missing url.md");
    const missingNote = join(dir, "vault", "note.md");

    addDoc("present", present);
    addDoc("deleted", deleted);
    addDoc("folder", folder);
    addDoc("under-file", underFile);
    addDoc("file-url-present", pathToFileURL(present).href);
    addDoc("file-url-missing", pathToFileURL(missingUrlFile).href);
    addDoc("obsidian-present", `obsidian://${present}`);
    addDoc("obsidian-missing", `obsidian://${missingNote}`);
    addDoc("http", "https://example.com/a.md");
    addDoc("repo", "https://example.com/org/repo#docs/a.md");
    addDoc("relative", "docs/a.md");
    addDoc("no-url", null);

    const result = checkSources(db);
    expect(result.checked).toBe(8);
    expect(result.problems).toEqual([
      { documentId: "deleted", title: "Title deleted", path: deleted, problem: "missing" },
      { documentId: "under-file", title: "Title under-file", path: underFile, problem: "missing" },
      {
        documentId: "file-url-missing",
        title: "Title file-url-missing",
        path: missingUrlFile,
        problem: "missing",
      },
      {
        documentId: "obsidian-missing",
        title: "Title obsidian-missing",
        path: missingNote,
        problem: "missing",
      },
    ]);
  });

  it("never looks at documents without a local source", () => {
    addDoc("http", "https://example.com/a.md");
    addDoc("relative", "a.md");
    addDoc("no-url", null);
    expect(checkSources(db)).toEqual({ checked: 0, problems: [] });
    expect(statSync).not.toHaveBeenCalled();
  });

  it("does not check the documents of an installed pack", async () => {
    const packDb = createTestDbWithVec();
    const packPath = join(dir, "pack.json");
    const pack = {
      name: "sample-pack",
      version: "1.0.0",
      description: "A pack built from local files on another machine",
      documents: [
        {
          title: "Pack doc",
          content: "# Pack doc\n\nContent from the pack.",
          source: "file:///home/author/notes/a.md",
        },
      ],
      metadata: { author: "author", license: "MIT", createdAt: "2024-01-01T00:00:00.000Z" },
    };
    writeFileSync(packPath, JSON.stringify(pack), "utf-8");
    try {
      await installPack(packDb, new MockEmbeddingProvider(), packPath);
      expect(packDb.prepare("SELECT url, pack_name FROM documents").all()).toEqual([
        { url: "file:///home/author/notes/a.md", pack_name: "sample-pack" },
      ]);
      vi.mocked(statSync).mockClear();
      expect(checkSources(packDb)).toEqual({ checked: 0, problems: [] });
      expect(statSync).not.toHaveBeenCalled();
    } finally {
      packDb.close();
    }
  });

  it("reports a file that cannot be read as unreadable", () => {
    const locked = join(dir, "locked.md");
    writeFileSync(locked, "x");
    addDoc("locked", locked);
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    expect(checkSources(db)).toEqual({
      checked: 1,
      problems: [
        { documentId: "locked", title: "Title locked", path: locked, problem: "unreadable" },
      ],
    });
  });

  it("reports an error without a code as unreadable", () => {
    addDoc("odd", join(dir, "odd.md"));
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw new Error("unexpected");
    });
    expect(checkSources(db).problems[0]?.problem).toBe("unreadable");
  });
});
