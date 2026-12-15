# Audit workspace documents

`audit_workspace` reviews one AFFiNE workspace for duplicate titles, duplicate page bodies, incoming document links, broken links, and pages with no incoming links in the audited set. It returns findings and a cleanup plan for review. The tool requires read access and makes no changes.

Start with a collection of related pages when comparing possible duplicates. An explicit selection can contain up to 20 distinct page IDs.

```json
{
  "workspaceId": "your-workspace",
  "docIds": ["meeting-notes", "release-notes"]
}
```

Omit `docIds` to scan a page of the visible workspace inventory. `maxDocuments` sets the page size up to 20. If `coverage.nextOffset` has a value, pass it as the next `offset` with the same `maxDocuments`. When the batch reaches its time or byte limit, this cursor resumes at the first unprocessed document. An individual oversized snapshot counts as skipped. Inventory can change between calls. Use a single explicit selection when you need to compare documents from different pages. Deployments restricted to particular document IDs require explicit `docIds`.

| Finding | How to interpret it |
| --- | --- |
| Duplicate title | Titles matched after Unicode, case, and whitespace normalization. |
| Duplicate content | SHA-256 fingerprints matched for the native page body. Fingerprints omit the page title and top-level block IDs. Empty pages and content that cannot be safely fingerprinted are skipped. Review both pages before choosing what to keep. |
| Incoming backlinks | Lists audited sources with native page references, inline links, bookmarks, database link cells and linked or synced embeds. Only local page links count. A deleted row, a removed column or a URL stored as plain text does not create a backlink. |
| Broken reference | AFFiNE confirmed read access for the target, then realtime reported that the document was absent. A known, readable trashed target is listed separately. |
| Unreadable or outside-scope reference | These are counts grouped by readable source. A missing inventory row alone cannot establish a broken link. |
| Unscanned reference | When the time or byte limit interrupts a batch, `unscannedTargets` counts linked targets still awaiting inspection. Resume at `coverage.nextOffset` or retry a smaller selection. |
| Orphan candidate | No incoming link from the audited documents. A hidden page, another inventory page, or the workspace organization tree may still link to it. |

Review coverage before acting. Legacy servers enumerate registered root metadata. Lifecycle servers use AFFiNE's permission-scoped inventory. Every document still requires a successful read permission check. Content snapshots that exceed audit limits or cannot be read safely count as skipped.
