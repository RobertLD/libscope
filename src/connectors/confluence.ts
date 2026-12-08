import type Database from "better-sqlite3";
import { NodeHtmlMarkdown } from "node-html-markdown";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { indexDocument } from "../core/indexing.js";
import { createTopic } from "../core/topics.js";
import { addTagsToDocument } from "../core/tags.js";
import { deleteDocument } from "../core/documents.js";
import { getLogger } from "../logger.js";
import { FetchError, ValidationError } from "../errors.js";
import { forEachSequential } from "../utils/async.js";
import { trimTrailingSlashes } from "../utils/strings.js";
import { fetchWithRetry } from "./http-utils.js";
import { trackSync, type ConnectorSyncOptions } from "./sync-tracker.js";

export interface ConfluenceConfig {
  baseUrl: string;
  /** "cloud" uses Basic auth (email:token). "server" uses Bearer PAT. Default: "cloud". */
  type?: "cloud" | "server" | undefined;
  /** Email for Confluence Cloud (Basic auth). Required when type is "cloud". */
  email?: string | undefined;
  token: string;
  spaces: string[];
  lastSync?: string | undefined;
  excludeSpaces?: string[] | undefined;
}

export interface ConfluenceSyncResult {
  spaces: number;
  pagesIndexed: number;
  pagesUpdated: number;
  errors: Array<{ page: string; error: string }>;
}

interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
}

interface ConfluencePage {
  id: string;
  title: string;
  spaceId?: string | undefined;
  version: { number: number };
  body?: { storage?: { value: string } };
  labels?: { results: Array<{ name: string }> };
  metadata?: { labels?: { results: Array<{ name: string }> } };
  _links?: { webui?: string };
}

interface PaginatedResponse<T> {
  results: T[];
  _links?: { next?: string };
}

function buildAuthHeader(
  type: "cloud" | "server",
  email: string | undefined,
  token: string,
): string {
  if (type === "server") {
    return `Bearer ${token}`;
  }
  const encoded = Buffer.from(`${email ?? ""}:${token}`).toString("base64");
  return `Basic ${encoded}`;
}

interface ApiUrls {
  spaces: string;
  spacePages: (spaceIdOrKey: string) => string;
  pageContent: (pageId: string) => string;
  defaultPageUrl: (spaceKey: string, pageId: string) => string;
}

function getApiUrls(base: string, type: "cloud" | "server"): ApiUrls {
  if (type === "server") {
    return {
      spaces: `${base}/rest/api/space`,
      spacePages: (spaceKey: string) =>
        `${base}/rest/api/content?spaceKey=${encodeURIComponent(spaceKey)}&type=page&expand=version&limit=25`,
      pageContent: (pageId: string) =>
        `${base}/rest/api/content/${pageId}?expand=body.storage,version,metadata.labels`,
      defaultPageUrl: (_spaceKey: string, pageId: string) =>
        `${base}/pages/viewpage.action?pageId=${pageId}`,
    };
  }
  return {
    spaces: `${base}/wiki/api/v2/spaces`,
    spacePages: (spaceId: string) => `${base}/wiki/api/v2/spaces/${spaceId}/pages`,
    pageContent: (pageId: string) => `${base}/wiki/api/v2/pages/${pageId}?body-format=storage`,
    defaultPageUrl: (spaceKey: string, pageId: string) =>
      `${base}/wiki/spaces/${spaceKey}/pages/${pageId}`,
  };
}

async function confluenceFetch<T>(url: string, auth: string): Promise<T> {
  const log = getLogger();
  log.debug({ url }, "Confluence API request");

  const response = await fetchWithRetry(url, {
    headers: {
      Authorization: auth,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new FetchError(
      `Confluence API error ${response.status}: ${response.statusText} — ${body}`,
    );
  }

  return (await response.json()) as T;
}

async function fetchAllPages<T>(
  initialUrl: string,
  baseUrl: string,
  auth: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const all: T[] = [];

  // One page per call; follows the "next" link until there is none.
  const fetchFrom = async (url: string | undefined): Promise<void> => {
    if (!url) return;
    signal?.throwIfAborted();
    const resp = await confluenceFetch<PaginatedResponse<T>>(url, auth);
    all.push(...resp.results);
    const next: string | undefined = resp._links?.next;
    return fetchFrom(next ? `${baseUrl}${next}` : undefined);
  };

  await fetchFrom(initialUrl);
  return all;
}

/**
 * Iteratively find and replace `<ac:structured-macro ...>...</ac:structured-macro>` tags
 * using indexOf (no polynomial regex). The callback receives the inner content and the
 * opening tag's attribute string and returns the replacement, or `undefined` to skip.
 */
function replaceStructuredMacros(
  html: string,
  cb: (inner: string, attrs: string) => string | undefined,
): string {
  const OPEN = "<ac:structured-macro";
  const CLOSE = "</ac:structured-macro>";
  const lower = html.toLowerCase();
  let result = "";
  let pos = 0;

  while (pos < html.length) {
    const start = lower.indexOf(OPEN, pos);
    if (start === -1) {
      result += html.slice(pos);
      break;
    }
    const tagEnd = html.indexOf(">", start + OPEN.length);
    if (tagEnd === -1) {
      result += html.slice(pos);
      break;
    }
    const attrs = html.slice(start, tagEnd + 1);
    const closeStart = lower.indexOf(CLOSE, tagEnd + 1);
    if (closeStart === -1) {
      result += html.slice(pos);
      break;
    }
    const inner = html.slice(tagEnd + 1, closeStart);
    const replacement = cb(inner, attrs);
    if (replacement === undefined) {
      // Not handled — keep the original text and advance past this tag
      result += html.slice(pos, closeStart + CLOSE.length);
    } else {
      result += html.slice(pos, start) + replacement;
    }
    pos = closeStart + CLOSE.length;
  }
  return result;
}

/** Replace paired `<tagName ...>...</tagName>` using indexOf (no backtracking regex). */
function replaceTagPairs(html: string, tagName: string, cb: (inner: string) => string): string {
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  const lower = html.toLowerCase();
  const lowerOpen = openPrefix.toLowerCase();
  const lowerClose = closeTag.toLowerCase();
  let result = "";
  let pos = 0;

  while (pos < html.length) {
    const start = lower.indexOf(lowerOpen, pos);
    if (start === -1) {
      result += html.slice(pos);
      break;
    }
    const tagEnd = html.indexOf(">", start + openPrefix.length);
    if (tagEnd === -1) {
      result += html.slice(pos);
      break;
    }
    const closeStart = lower.indexOf(lowerClose, tagEnd + 1);
    if (closeStart === -1) {
      result += html.slice(pos);
      break;
    }
    const inner = html.slice(tagEnd + 1, closeStart);
    result += html.slice(pos, start) + cb(inner);
    pos = closeStart + closeTag.length;
  }
  return result;
}

/** Extract text content between `<tagName>` and `</tagName>` using indexOf. */
function extractTagContent(html: string, tagName: string): string {
  const open = `<${tagName}>`;
  const close = `</${tagName}>`;
  const lower = html.toLowerCase();
  const start = lower.indexOf(open.toLowerCase());
  if (start === -1) return "";
  const contentStart = start + open.length;
  const end = lower.indexOf(close.toLowerCase(), contentStart);
  if (end === -1) return "";
  return html.slice(contentStart, end);
}

/**
 * Remove self-closing `<ac:structured-macro ... />` tags whose attribute
 * string matches `nameTest`. Uses indexOf so there is no regex backtracking.
 */
function removeSelfClosingMacros(html: string, nameTest: RegExp): string {
  const OPEN = "<ac:structured-macro";
  const lower = html.toLowerCase();
  let result = "";
  let pos = 0;

  while (pos < html.length) {
    const start = lower.indexOf(OPEN, pos);
    if (start === -1) {
      result += html.slice(pos);
      break;
    }
    const tagEnd = html.indexOf(">", start + OPEN.length);
    if (tagEnd === -1) {
      result += html.slice(pos);
      break;
    }
    const isSelfClosing = html[tagEnd - 1] === "/";
    const attrs = html.slice(start, tagEnd + 1);
    if (isSelfClosing && nameTest.test(attrs)) {
      result += html.slice(pos, start); // drop the self-closing tag
    } else {
      result += html.slice(pos, tagEnd + 1); // keep it
    }
    pos = tagEnd + 1;
  }
  return result;
}

export function convertConfluenceStorage(html: string): string {
  let processed = html;

  // Replace <ac:structured-macro> tags iteratively to avoid polynomial regex backtracking.
  // Each pass handles one macro type; unrecognised macros are left for later stripping.
  processed = replaceStructuredMacros(processed, (inner, attrs) => {
    if (!/ac:name="code"/i.test(attrs)) return undefined; // skip — not a code macro
    const langMatch = /<ac:parameter\s+ac:name="language">([^<]*)<\/ac:parameter>/i.exec(inner);
    const lang = langMatch?.[1] ?? "";
    const cdataStart = inner.indexOf("<![CDATA[");
    const cdataEnd = cdataStart >= 0 ? inner.indexOf("]]>", cdataStart) : -1;
    const code = cdataStart >= 0 && cdataEnd >= 0 ? inner.slice(cdataStart + 9, cdataEnd) : "";
    const langAttr = lang ? ` class="language-${lang}"` : "";
    return `<pre><code${langAttr}>${code}</code></pre>`;
  });

  // Info/note/warning/tip panels
  processed = replaceStructuredMacros(processed, (inner, attrs) => {
    const nameMatch = /ac:name="(info|note|warning|tip)"/i.exec(attrs);
    if (!nameMatch) return undefined;
    const type = nameMatch[1] ?? "info";
    const body = extractTagContent(inner, "ac:rich-text-body");
    const prefix = type.charAt(0).toUpperCase() + type.slice(1);
    return `<blockquote><strong>${prefix}:</strong> ${body.trim()}</blockquote>`;
  });

  // Panel → blockquote
  processed = replaceStructuredMacros(processed, (inner, attrs) => {
    if (!/ac:name="panel"/i.test(attrs)) return undefined;
    const body = extractTagContent(inner, "ac:rich-text-body");
    return `<blockquote>${body.trim()}</blockquote>`;
  });

  // Expand → just content
  processed = replaceStructuredMacros(processed, (inner, attrs) => {
    if (!/ac:name="expand"/i.test(attrs)) return undefined;
    const titleMatch = /<ac:parameter\s+ac:name="title">([^<]*)<\/ac:parameter>/i.exec(inner);
    const title = titleMatch?.[1] ?? "Details";
    const body = extractTagContent(inner, "ac:rich-text-body");
    return `<p><strong>${title}</strong></p>${body.trim()}`;
  });

  // TOC → strip (paired tags handled by replaceStructuredMacros, self-closing by indexOf helper)
  processed = replaceStructuredMacros(processed, (_inner, attrs) => {
    if (!/ac:name="toc"/i.test(attrs)) return undefined;
    return "";
  });
  processed = removeSelfClosingMacros(processed, /ac:name="toc"/i);

  // JIRA macro → [JIRA: KEY-123] as a span to avoid escaping
  processed = replaceStructuredMacros(processed, (inner, attrs) => {
    if (!/ac:name="jira"/i.test(attrs)) return undefined;
    const keyMatch = /<ac:parameter\s+ac:name="key">([^<]*)<\/ac:parameter>/i.exec(inner);
    const key = keyMatch?.[1] ?? "UNKNOWN";
    return `<span>[JIRA: ${key}]</span>`;
  });

  // ac:image → [image] as span (use indexOf-based replacement)
  processed = replaceTagPairs(processed, "ac:image", () => "<span>[image]</span>");

  // ac:link → extract URL/title as an anchor
  processed = replaceTagPairs(processed, "ac:link", (inner) => {
    const titleMatch =
      /<ac:link-body>([^<]*)<\/ac:link-body>/i.exec(inner) ??
      /<ac:plain-text-link-body>[^<]*<!\[CDATA\[([^\]]*)\]\]>[^<]*<\/ac:plain-text-link-body>/i.exec(
        inner,
      );
    const title = titleMatch?.[1] ?? "link";
    const hrefMatch = /<ri:page\s+ri:content-title="([^"]*)"[^>]*/i.exec(inner);
    if (hrefMatch?.[1]) {
      return `<a href="${hrefMatch[1]}">${title}</a>`;
    }
    return `<span>[${title}]</span>`;
  });

  // ri:attachment → [attached: filename] as span
  processed = processed.replaceAll(
    /<ri:attachment\s+ri:filename="([^"]*)"[^>]{0,500}\/?>/gi,
    (_match, filename: string) => `<span>[attached: ${filename}]</span>`,
  );

  // Strip remaining ac:parameter tags
  processed = replaceTagPairs(processed, "ac:parameter", () => "");

  // Strip remaining ac:structured-macro wrappers but keep body
  processed = processed.replaceAll(/<\/?ac:structured-macro[^>]*>/gi, "");
  processed = processed.replaceAll(/<\/?ac:rich-text-body>/gi, "");
  processed = processed.replaceAll(/<\/?ac:plain-text-body>/gi, "");

  // Convert remaining HTML to markdown
  let markdown = NodeHtmlMarkdown.translate(processed);

  // Un-escape bracket patterns that NHM escaped
  markdown = markdown.replaceAll(/\\\[JIRA: ([^\]]+)\\\]/g, "[JIRA: $1]");
  markdown = markdown.replaceAll(String.raw`\[image\]`, "[image]");
  markdown = markdown.replaceAll(/\\\[attached: ([^\]]+)\\\]/g, "[attached: $1]");

  return markdown;
}

function extractLabels(page: ConfluencePage): string[] {
  const results = page.labels?.results ?? page.metadata?.labels?.results ?? [];
  return results.map((l) => l.name);
}

/** Check if a page version is unchanged since the last sync. Returns the existing doc if found. */
function checkExistingVersion(
  db: Database.Database,
  pageUrl: string,
  versionNumber: number,
): { existingDoc: { id: string } | undefined; unchanged: boolean } {
  const existingDoc = db.prepare("SELECT id, url FROM documents WHERE url = ?").get(pageUrl) as
    { id: string; url: string } | undefined;

  if (!existingDoc) return { existingDoc: undefined, unchanged: false };

  const existingMeta = db
    .prepare(
      "SELECT id FROM document_tags dt JOIN tags t ON dt.tag_id = t.id WHERE dt.document_id = ? AND t.name = ?",
    )
    .get(existingDoc.id, `confluence-version:${versionNumber}`) as { id: string } | undefined;

  return { existingDoc, unchanged: !!existingMeta };
}

interface IndexConfluencePageOptions {
  db: Database.Database;
  provider: EmbeddingProvider;
  page: ConfluencePage;
  space: ConfluenceSpace;
  topicId: string;
  base: string;
  urls: ApiUrls;
  auth: string;
}

/** Index a single Confluence page. Returns "indexed", "updated", or "skipped". */
async function indexConfluencePage(
  options: IndexConfluencePageOptions,
): Promise<"indexed" | "updated" | "skipped"> {
  const { db, provider, page, space, topicId, base, urls, auth } = options;
  const log = getLogger();
  const fullPage = await confluenceFetch<ConfluencePage>(urls.pageContent(page.id), auth);

  const storageHtml = fullPage.body?.storage?.value ?? "";
  const pageUrl = fullPage._links?.webui
    ? `${base}${fullPage._links.webui}`
    : urls.defaultPageUrl(space.key, page.id);

  const { existingDoc, unchanged } = checkExistingVersion(db, pageUrl, fullPage.version.number);

  if (existingDoc && unchanged) {
    log.debug({ pageId: page.id, title: page.title }, "Page unchanged, skipping");
    return "skipped";
  }

  let outcome: "indexed" | "updated" = "indexed";
  if (existingDoc) {
    deleteDocument(db, existingDoc.id);
    outcome = "updated";
  }

  const markdown = convertConfluenceStorage(storageHtml);

  const indexed = await indexDocument(db, provider, {
    title: fullPage.title,
    content: markdown,
    sourceType: "topic",
    topicId,
    url: pageUrl,
    submittedBy: "crawler",
    dedup: "force",
  });

  const labels = extractLabels(fullPage);
  const allTags = [
    ...labels,
    `confluence-space:${space.key}`,
    `confluence-version:${fullPage.version.number}`,
  ];
  addTagsToDocument(db, indexed.id, allTags);

  log.info(
    { pageId: page.id, title: fullPage.title, chunkCount: indexed.chunkCount },
    "Page indexed",
  );
  return outcome;
}

interface SyncConfluenceSpaceOptions {
  db: Database.Database;
  provider: EmbeddingProvider;
  space: ConfluenceSpace;
  confluenceType: "cloud" | "server";
  base: string;
  urls: ApiUrls;
  auth: string;
  result: ConfluenceSyncResult;
  signal: AbortSignal | undefined;
}

/** Sync all pages within a single Confluence space. */
async function syncConfluenceSpace(options: SyncConfluenceSpaceOptions): Promise<void> {
  const { db, provider, space, confluenceType, base, urls, auth, result, signal } = options;
  const log = getLogger();
  const topic = createTopic(db, { name: space.name });

  let pages: ConfluencePage[];
  try {
    const spaceRef = confluenceType === "server" ? space.key : space.id;
    pages = await fetchAllPages<ConfluencePage>(urls.spacePages(spaceRef), base, auth, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ spaceKey: space.key, err }, "Failed to fetch pages for space");
    result.errors.push({ page: `space:${space.key}`, error: msg });
    return;
  }

  await forEachSequential(pages, async (page) => {
    signal?.throwIfAborted();
    try {
      const outcome = await indexConfluencePage({
        db,
        provider,
        page,
        space,
        topicId: topic.id,
        base,
        urls,
        auth,
      });
      countPageOutcome(outcome, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ pageId: page.id, title: page.title, err }, "Failed to index page");
      result.errors.push({ page: page.title, error: msg });
    }
  });
}

/** Add one page's outcome to the sync counts (an updated page also counts as indexed). */
function countPageOutcome(
  outcome: Awaited<ReturnType<typeof indexConfluencePage>>,
  result: ConfluenceSyncResult,
): void {
  if (outcome === "indexed") result.pagesIndexed++;
  if (outcome === "updated") {
    result.pagesUpdated++;
    result.pagesIndexed++;
  }
}

/** Validate Confluence config and throw if invalid. */
function validateConfluenceConfig(config: ConfluenceConfig): void {
  if (!config.baseUrl.trim()) {
    throw new ValidationError("Confluence baseUrl is required");
  }
  if (!config.token.trim()) {
    throw new ValidationError("Confluence token is required");
  }
  const confluenceType = config.type ?? "cloud";
  if (confluenceType === "cloud" && !config.email?.trim()) {
    throw new ValidationError(
      "Confluence email is required for Cloud. For Server/Data Center, use --server",
    );
  }
}

export async function syncConfluence(
  db: Database.Database,
  provider: EmbeddingProvider,
  config: ConfluenceConfig,
  options: ConnectorSyncOptions = {},
): Promise<ConfluenceSyncResult> {
  return trackSync(
    db,
    "confluence",
    options.syncName ?? trimTrailingSlashes(config.baseUrl),
    () => runConfluenceSync(db, provider, config, options.signal),
    (result) => ({
      added: result.pagesIndexed,
      updated: result.pagesUpdated,
      deleted: 0,
      errored: result.errors.length,
    }),
  );
}

async function runConfluenceSync(
  db: Database.Database,
  provider: EmbeddingProvider,
  config: ConfluenceConfig,
  signal: AbortSignal | undefined,
): Promise<ConfluenceSyncResult> {
  const log = getLogger();

  validateConfluenceConfig(config);

  const confluenceType = config.type ?? "cloud";
  const auth = buildAuthHeader(confluenceType, config.email, config.token);
  const base = trimTrailingSlashes(config.baseUrl);
  const urls = getApiUrls(base, confluenceType);

  const result: ConfluenceSyncResult = {
    spaces: 0,
    pagesIndexed: 0,
    pagesUpdated: 0,
    errors: [],
  };

  log.info({ baseUrl: base }, "Starting Confluence sync");

  const allSpaces = await fetchAllPages<ConfluenceSpace>(urls.spaces, base, auth, signal);
  const excludeSet = new Set(config.excludeSpaces ?? []);
  const requestedAll = config.spaces.length === 1 && config.spaces[0] === "all";
  const spacesToSync = allSpaces.filter((s) => {
    if (excludeSet.has(s.key)) return false;
    return requestedAll || config.spaces.includes(s.key);
  });

  result.spaces = spacesToSync.length;
  log.info({ spaceCount: spacesToSync.length }, "Spaces to sync");

  await forEachSequential(spacesToSync, (space) =>
    syncConfluenceSpace({
      db,
      provider,
      space,
      confluenceType,
      base,
      urls,
      auth,
      result,
      signal,
    }),
  );

  log.info(
    {
      spaces: result.spaces,
      indexed: result.pagesIndexed,
      updated: result.pagesUpdated,
      errors: result.errors.length,
    },
    "Confluence sync complete",
  );

  return result;
}

export function disconnectConfluence(db: Database.Database): number {
  const log = getLogger();

  // Find all documents tagged as confluence content
  const rows = db
    .prepare(
      `SELECT DISTINCT dt.document_id
       FROM document_tags dt
       JOIN tags t ON dt.tag_id = t.id
       WHERE t.name LIKE 'confluence-space:%'`,
    )
    .all() as Array<{ document_id: string }>;

  for (const row of rows) {
    deleteDocument(db, row.document_id);
  }

  log.info({ removedCount: rows.length }, "Confluence disconnected");
  return rows.length;
}

export { buildAuthHeader, getApiUrls };
