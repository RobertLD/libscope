# Document Lifecycle

A knowledge base collects documents that are out of date or incorrect. Each document has a status, an optional replacement and an optional verified time, so that people and AI assistants can record what they know about it.

## Status

| Status       | Meaning                                                      |
| ------------ | ------------------------------------------------------------ |
| `current`    | The document is valid. This is the default.                  |
| `superseded` | A newer document replaces it. It can point at that document. |
| `wrong`      | The content is incorrect.                                    |

```bash
libscope docs mark <documentId> --status wrong
libscope docs mark <documentId> --superseded-by <newDocumentId>
libscope docs mark <documentId> --no-superseded-by
libscope docs mark <documentId> --status current
libscope docs list --status superseded
```

- `--superseded-by` sets the status to `superseded`. A document cannot supersede itself, and a chain of replacements cannot loop back.
- `--no-superseded-by` removes the replacement and keeps the status.
- A status other than `superseded` removes the replacement.
- If you delete the replacement document, the pointer is removed and the status stays `superseded`.

`libscope docs show` and `libscope docs list` show the status of a document that is not `current`.

## Search

- Documents marked `wrong` are left out of `search` and `ask`, and of `total`.
- Hits in `superseded` documents get half their score, so current documents rank above them. Each hit carries `status`, `supersededBy` and `verifiedAt`; follow `supersededBy` to the replacement.
- `documentStatus: "any"` on `search` (CLI: `libscope search --any-status`) ignores the status: `wrong` documents are included and `superseded` ones are not lowered. `ask` has no such option.
- A `relatedTo` search leaves out `wrong` documents and does not lower `superseded` ones.

See [How Search Works](/guide/how-search-works#document-status).

## Verified

Mark a document verified after you check that its content is right. LibScope records the time (UTC).

```bash
libscope docs mark <documentId> --verified
libscope docs mark <documentId> --unverified
```

A change to the content clears the verified time, because the new content is not checked. This applies to `docs update --content`, `docs rollback` and a re-indexed source. A change to the title, metadata or tags keeps it.

## Re-indexed files and URLs

When a file or URL that is already indexed changes, LibScope replaces its document with a new one that has a new ID. The new document keeps the status and the replacement of the old one, and documents that were superseded by the old one point at the new one. The verified time is cleared.

This applies to files, directories, watched folders, URLs and Obsidian vault notes. The lifecycle is not kept when you delete a document and add it again, or when a Confluence, Notion or OneNote sync replaces a changed page.

## Other surfaces

| Surface  | Mark                                   | Filter                             |
| -------- | -------------------------------------- | ---------------------------------- |
| MCP      | `mark-document`                        | `list-documents` with `status`     |
| REST API | `POST /api/v1/documents/{id}/mark`     | `GET /api/v1/documents?status=...` |
| SDK      | `scope.docs.mark({ documentId, ... })` | `scope.docs.list({ status })`      |

The input fields are `status`, `supersededBy` (a document ID, or `null` to remove the replacement) and `verified` (`true` or `false`). The `document.updated` [webhook event](/guide/webhooks) of a mark also carries `status`, `supersededBy` and `verifiedAt`.

Backups include the lifecycle. Knowledge packs do not.

## Missing source files

`libscope doctor` checks every document that was added from a local file (a file, a directory, a watched folder or an Obsidian vault) and reports the documents whose file is missing or unreadable. It does not check web URLs or documents installed from a knowledge pack, and it does not delete or change documents.

```
⚠ sources: 2 of 140 documents point at a local file that is missing or unreadable
    fix: libscope docs delete <documentId>, or restore the file
    missing: /home/me/notes/old-guide.md (0b7f6c1e-...)
```

`libscope doctor --json` lists up to 100 of these documents. The SDK has `scope.admin.checkSources({ limit })`.
