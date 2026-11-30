# Evaluating Search

`libscope eval` runs a set of queries whose relevant documents you know against the current index. It reports recall@k and MRR for each query and overall. Use it to measure a change, for example a different embedding model or the reranker.

## Query file

A JSON array of queries, or an object with a `queries` array. Each query has the documents that a good search returns for it.

```json
[
  {
    "query": "how do I reset the thermostat to factory settings",
    "expected": ["Thermostat manual: Troubleshooting"]
  },
  {
    "query": "replace the battery",
    "expected": ["https://example.com/manual/battery", "3f2c9a7e-6f0d-4b6e-9d0a-1c2b3d4e5f60"]
  }
]
```

An `expected` entry names a document by its document ID, its URL (exact) or its title (upper and lower case alike). A title that several documents share names all of them: the entry is found when one of them is returned. An entry that names no document is reported as unresolved and counts as not found.

A file holds 1 to 1000 queries, each with 1 to 100 expected entries.

## Run

```bash
libscope eval queries.json
```

```text
recall 1.00  rr 1.00  high    how do I reset the thermostat to factory settings
recall 0.50  rr 0.50  medium  replace the battery

recall@5 0.750 | MRR 0.750 | 2 queries | embedding local/sentence-transformers/all-MiniLM-L6-v2 | reranked 0 of 2 queries
```

| Option         | Effect                                                  |
| -------------- | ------------------------------------------------------- |
| `-k <n>`       | Documents per query that count (default 5, max 50)      |
| `--no-rerank`  | Skip the configured reranker                            |
| `--any-status` | Include `wrong` documents and do not lower `superseded` |
| `--json`       | Print the full report                                   |

The report of `--json` has, for each query, `expected`, `unresolved`, `found`, `recall`, `reciprocalRank`, `firstRelevantRank`, `confidence`, `reranked` and the top k documents (`results`).

## Metrics

- **Ranks are document ranks.** A document counts once, at the rank of its best chunk. Rank 3 means the third different document in the results.
- **recall@k** of a query: the expected entries with a document in the top k, divided by all expected entries. The overall value is the mean over the queries.
- **Reciprocal rank** of a query: 1 divided by the rank of the first relevant document in the top k, or 0 when there is none. **MRR** is the mean over the queries.

An evaluation does not write search analytics and does not send `search.executed` webhooks.

## Compare two configurations

Run the same file before and after the change, and compare the summary lines.

Reranker on and off (with `search.reranker` set to `local`):

```bash
libscope eval queries.json
libscope eval queries.json --no-rerank
```

Two embedding models: a change of model needs a rebuilt index, so use one workspace for each model.

```bash
libscope eval queries.json                       # the current model
libscope workspace create candidate
LIBSCOPE_EMBEDDING_MODEL=<model> libscope --workspace candidate add ./docs
LIBSCOPE_EMBEDDING_MODEL=<model> libscope --workspace candidate eval queries.json
```

The summary line names the embedding model of each run.

## Short queries

The reranker does not run for a query with fewer than 3 search terms (see [Reranker](/guide/how-search-works#reranker)). The summary line shows how many queries were reranked. If your query file has mostly short keyword queries, the reranker changes few results.

## Other surfaces

| Surface  | Call                                                                      |
| -------- | ------------------------------------------------------------------------- |
| REST API | `POST /api/v1/search/evaluate` (answers `202` with a task; poll the task) |
| SDK      | `await scope.evaluate({ queries, k: 5 })`                                 |
