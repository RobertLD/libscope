/** Source health: which documents came from a local file that is no longer there. */
import type Database from "better-sqlite3";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export interface SourceProblem {
  documentId: string;
  title: string;
  path: string;
  problem: "missing" | "unreadable";
}

/** Result of check-sources: `problems` is cut to the limit, `problemCount` is not. */
export interface SourceCheckResult {
  checked: number;
  problemCount: number;
  problems: SourceProblem[];
}

const OBSIDIAN_PREFIX = "obsidian://";

/**
 * The local file a document URL names, or null when the URL is not a local file: an absolute
 * path (files, directories and the folder watcher), `file://`, or `obsidian://<vault path>/<note>`.
 */
export function localSourcePath(url: string | null): string | null {
  if (!url) return null;
  if (url.startsWith("file://")) {
    try {
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  const path = url.startsWith(OBSIDIAN_PREFIX) ? url.slice(OBSIDIAN_PREFIX.length) : url;
  return isAbsolute(path) ? path : null;
}

function sourceProblem(path: string): SourceProblem["problem"] | null {
  try {
    statSync(path);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

/**
 * Check the local source file of every document. Remote URLs are not checked, and neither are
 * pack documents, whose source is a path on the machine that built the pack.
 */
export function checkSources(db: Database.Database): {
  checked: number;
  problems: SourceProblem[];
} {
  const rows = db
    .prepare(
      "SELECT id, title, url FROM documents WHERE url IS NOT NULL AND pack_name IS NULL ORDER BY rowid",
    )
    .all() as Array<{ id: string; title: string; url: string }>;
  let checked = 0;
  const problems: SourceProblem[] = [];
  for (const row of rows) {
    const path = localSourcePath(row.url);
    if (path === null) continue;
    checked++;
    const problem = sourceProblem(path);
    if (problem !== null) problems.push({ documentId: row.id, title: row.title, path, problem });
  }
  return { checked, problems };
}
