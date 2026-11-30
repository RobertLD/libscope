# How Search Works

LibScope uses a hybrid search strategy combining vector (semantic) search with full-text search (FTS5), merged via Reciprocal Rank Fusion (RRF).

## Search Pipeline

### 1. Query Embedding

Your search query is converted to a vector embedding using the configured embedding provider (local model, Ollama or OpenAI). This captures the semantic meaning of your query.

### 2. Vector Search (ANN)

The query vector is matched against all indexed chunk embeddings using approximate nearest-neighbour (ANN) search via `sqlite-vec`. Results are ranked by cosine similarity — chunks semantically related to your query rank highest, even if they use different words.

### 3. Full-Text Search (FTS5)

Simultaneously, SQLite's FTS5 (BM25 ranking) searches for chunks containing your query terms. LibScope first tries AND logic (all terms must match) for precision, then falls back to OR logic if no results are found.

### 4. Hybrid Fusion (RRF)

Vector and FTS5 results are merged using **Reciprocal Rank Fusion (RRF)** — a technique that combines ranked lists without needing calibrated scores:

```
RRF_score(chunk) = Σ 1 / (k + rank_in_list)
```

where `k = 60` (standard constant). Chunks that rank well in _both_ vector and FTS5 lists get the highest fused scores.

### 5. Title Boost

Chunks whose document title contains any query word receive a 1.5× score multiplier, lifting exact-title matches to the top.

### 6. Document Status

Documents marked `wrong` are left out of every query (step 2 and step 3), so they are not in the results or in `total`. A hit in a `superseded` document gets half its score (boost factor `superseded:x0.5`) and the results are sorted again. `documentStatus: "any"` (CLI: `--any-status`) turns both off. See [Document Lifecycle](/guide/document-lifecycle).

### 7. Reranker (optional)

With `search.reranker` set to `local`, a cross-encoder model reads the query together with each of the top results and gives each a probability (0 to 1) that the passage answers the query. See [Reranker](#reranker).

### 8. MMR Diversity Reranking

When you set the `diversity` option (0–1), results are reranked using **Maximal Marginal Relevance (MMR)**. This penalizes results that are too similar to already-selected results, pushing diverse content higher in the list.

- `diversity: 0` — pure relevance (no reranking)
- `diversity: 0.5` — balanced relevance and diversity
- `diversity: 1` — maximum diversity

MMR is applied after title boost and score sorting. It's useful when you want to cover different aspects of a topic rather than getting multiple chunks from the same document.

MMR is not applied to a search that the reranker ran on: `diversity` then has no effect.

`diversity` is a parameter of the `search` MCP tool, `GET /api/v1/search` and `scope.search()`. The CLI has no flag for it.

```bash
curl "http://localhost:3378/api/v1/search?query=authentication&diversity=0.5"
```

### 9. Pagination & Deduplication

Results are optionally deduplicated by document (`maxChunksPerDocument`) and paginated. Use `offset` and `limit` for pagination (CLI: `--offset` and `-n, --limit`). When the reranker runs, the per-document limit is applied before it, so that a few documents do not fill the reranked pool.

### 10. Relevance and Confidence

Each hit on the page gets a `relevance` object and the page gets a `confidence`. See [Relevance and Confidence](#relevance-and-confidence).

## Reranker

The reranker is off by default. To turn it on:

```bash
libscope config set search.reranker local
libscope config set search.rerankTopN 20   # optional, 1-100
```

The model is `cross-encoder/ms-marco-MiniLM-L6-v2` (about 90 MB). LibScope downloads it into `~/.libscope/models` on the first reranked search and runs it in-process. It takes roughly 0.1 to 0.2 seconds per result on a CPU, so the default of 20 results adds a few seconds to a search.

- **Three-term rule.** A query with fewer than 3 search terms is a keyword or identifier lookup, which a cross-encoder scores unreliably. The reranker is not called and the hybrid order stands. Search terms are the query words without function words, without punctuation-only words and without the sentence punctuation, brackets and quotes around a word (`timeout?` counts as `timeout`; `c++` and `node.js` stay whole).
- **Pool.** The reranker scores the first `search.rerankTopN` results. Results after them keep their hybrid order behind the pool.
- **Bucket order.** The pool is ordered by bucket: probability 0.25 or more, then 0.01 or more, then the rest. The first two buckets are ordered by probability. The last bucket keeps its hybrid order, so a pool that the model scores as all noise is not reordered.
- **Superseded documents.** Their probability is halved for the ordering (not with `documentStatus: "any"`). `relevance.rerankScore` keeps the model's value.
- **Score.** `score` stays the hybrid score of every hit. The probability is in `relevance.rerankScore` and in `scoreExplanation.boostFactors` as `rerank:<probability>`.
- **Paging.** `reranked` in the result is `true` when at least one hit on the returned page was scored.
- **One search.** `rerank: false` (CLI: `--no-rerank`) skips the reranker for one search.
- **Errors.** If the model cannot be downloaded or run, the search fails with `RERANKER_ERROR`. There is no silent fallback: set `search.reranker` to `none` or pass `rerank: false`.

`ask` uses the reranker in the same way.

## Relevance and Confidence

Hybrid scores are rank-based (about 0.02 to 0.05) and do not tell a match from noise. Each hit of a query search therefore has:

```typescript
relevance: {
  level: "high" | "medium" | "low",
  termCoverage: number | null, // share of the search terms found in the chunk
  titleCoverage: number | null, // share of the search terms found in the document title
  rerankScore: number | null // reranker probability; null when the hit was not reranked
}
```

`termCoverage` uses the keyword index, so word forms match as they do in search (`retry` matches `retries`). Both coverages are `null` when the query has no search terms.

| Level    | From the terms                                                           | From the reranker   |
| -------- | ------------------------------------------------------------------------ | ------------------- |
| `high`   | The query has 2 or more terms and the chunk contains 75% or more of them | Probability >= 0.25 |
| `medium` | The chunk and the title together contain 40% or more of the terms        | Probability >= 0.01 |
| `low`    | Less than that, or the query has no terms                                | Probability < 0.01  |

The level of a hit is the higher of the two. A title match alone never gives `high`, and a one-term query gives at most `medium` from the terms. A term counts as found in the title only as a whole word (`log` is not found in `Catalog`); the title is not stemmed.

The result has one `confidence` for the returned page: the best level on the page. It is `none` when the page is empty, and when the reranker scored every hit on the page and no hit is above `low`.

Without the reranker the scale is `high`, `medium`, `low`. `low` then means unverified: a passage that answers the query in other words shares no term with it and is `low`. Only the reranker can tell such a passage from noise.

The term signal does not depend on the embedding model, and the reranker reads the text itself. The levels mean the same with the local, Ollama and OpenAI embedding providers.

A `relatedTo` search has no `relevance` and no `confidence`.

## Search Methods

| Method    | When Used                                  | Best For                               |
| --------- | ------------------------------------------ | -------------------------------------- |
| `hybrid`  | sqlite-vec available + FTS5 match          | Most queries — best precision & recall |
| `vector`  | sqlite-vec available, FTS5 returns nothing | Conceptual/semantic queries            |
| `fts5`    | Part of hybrid pipeline                    | Keyword-heavy queries                  |
| `keyword` | sqlite-vec unavailable                     | Fallback — exact word matching only    |

The active method is returned in each result's `scoreExplanation.method` field.

## Score Explanation

Every search result includes a `scoreExplanation` object:

```typescript
{
  method: "hybrid" | "vector" | "fts5" | "keyword",
  rawScore: number,       // raw score before boosts
  boostFactors: string[], // e.g. ["title_match:x1.5", "superseded:x0.5", "rerank:0.9312"]
  details: string         // human-readable scoring breakdown
}
```

## Citations

Every search result has a `citation` object. Each source of an `ask` answer has the same object.

```typescript
{
  title: string,          // document title
  headingPath: string[],  // headings above the chunk, outermost first
  page: number | null,    // first page of the chunk (PDF files only)
  pageEnd: number | null, // last page of the chunk; equal to page for one page
  source: string | null,  // document URL or path, with #page=<page> when the page is known
  label: string           // one line, for example "Admin Guide > Backups > Restore, pp. 12-13"
}
```

- `headingPath` comes from the markdown headings (`#` to `###`) above the chunk.
- `page` and `pageEnd` are set only for PDF files added from disk with `libscope add` or indexed by the folder watcher. Connectors and other formats do not record pages.
- `source` gets the `#page=` anchor only when the URL has no `#` already. There are no heading anchors for web pages.
- `label` leaves out a first heading that repeats the document title.

The MCP `search` tool prints the citation on a `cite:` line. The CLI prints the label and the source under each hit.

Documents indexed before this feature have an empty `headingPath` and no pages: `reindex` only re-embeds. To get the structure, delete the document and add it again.

## Excerpts

With `detail: "snippet"`, the `content` of each hit is a short excerpt instead of the whole chunk. `contentLength` is always the length of the whole chunk, so `content.length < contentLength` means that the content is an excerpt.

- A hit that contains a query term gets about 64 words around the first match. The match uses the keyword index, so `certificates` finds `certificate`.
- A hit with no query term, a `relatedTo` result and a search with no usable terms get the first 320 characters, cut at a word.
- A chunk of 320 characters or fewer is returned whole. `contextChunks` are always whole.

Excerpts are cut after ranking: scores, relevance, confidence and citations are the same in both modes.

The default is `full` in the CLI, the REST API and the SDK. The MCP `search` tool has the default `snippet`, and its output says when excerpts are shown. `ask` always reads whole chunks.

To read more of a document, use `get-document`, or `grep-document` (CLI: `libscope docs grep`) for the lines that match a text or a regular expression.

## PDF Structure

LibScope reads three things from a PDF in addition to its text:

- **Pages.** Each chunk records the pages it covers.
- **Outline (bookmarks).** A text line that an outline entry of depth 1 to 3 names becomes a markdown heading of that depth, so the chunker splits there and the heading goes into the citation. An entry matches a line on the page it points at. A line that repeats the title elsewhere (a running header, a contents page) is not changed.
- **Ruled tables.** A table drawn with grid lines becomes a markdown table when each of its rows is one line of text. The chunker keeps a table that fits in one chunk whole, and splits a larger table only between rows. Tables without grid lines and tables with multi-line cells stay as plain text.

Table detection is bounded: LibScope looks for tables on the first 200 pages, 10 pages at a time, and starts no new batch after 5 seconds. Pages past either limit keep their plain text.

::: warning Upgrading
A PDF with an outline or a ruled table now produces different text than before. The next `libscope add` of an unchanged file of this kind re-indexes it under a new document ID. The document's [status](/guide/document-lifecycle) is carried over. Its ratings and links are not.
:::

## Tuning Search

These are the parameters of the `search` operation: the MCP `search` tool, `GET /api/v1/search` and `scope.search()` use these names. The CLI flag is in the last column.

| Option                 | Default   | Effect                                                                     | CLI flag        |
| ---------------------- | --------- | -------------------------------------------------------------------------- | --------------- |
| `limit`                | 10        | Results per page (max 100)                                                 | `-n, --limit`   |
| `offset`               | 0         | Pagination offset                                                          | `--offset`      |
| `maxChunksPerDocument` | unlimited | Max chunks returned per document                                           | `--max-per-doc` |
| `contextChunks`        | 0         | Adjacent chunks to include for context (max 2)                             | `--context`     |
| `diversity`            | 0         | MMR diversity factor (0 = relevance only, 1 = max diversity)               | —               |
| `documentStatus`       | `default` | `any`: include `wrong` documents and do not lower `superseded` ones        | `--any-status`  |
| `rerank`               | unset     | `false`: skip the configured reranker for this search                      | `--no-rerank`   |
| `detail`               | `full`    | `snippet`: return a short excerpt of each chunk instead of the whole chunk | `--detail`      |
| `minRating`            | none      | Filter by minimum avg document rating                                      | `--min-rating`  |
| `tags`                 | none      | Filter by document tags (AND logic)                                        | `--tags`        |
| `relatedTo`            | none      | Find content similar to a document or chunk ID instead of running a query  | `--related`     |

See the [MCP Tools Reference](/reference/mcp-tools#search) and the [CLI reference](/reference/cli#libscope-search) for all parameters. To measure the effect of a change, see [Evaluating Search](/guide/evaluating-search).
