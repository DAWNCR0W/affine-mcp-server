# Sync external records to an AFFiNE database

Use `upsert_database_rows` for structured records from an adapter. Use `import_database_csv` for CSV records you already have. Both tools target one database block. They match rows on a column you designate and never remove rows missing from the source.

## Map records by a stable key

1. Create a rich-text column such as `External ID`. Keep identifiers unchanged across runs. Title, number, select, and link columns can also serve as keys.
2. Find the database block with `read_doc` and obtain column IDs with `read_database_columns`. Map source fields to the column IDs, particularly if multiple columns share a display name.
3. Preview the batch. Check `created`, `updated`, `unchanged`, and each row’s `changedColumns`.
4. Repeat the same request with `dryRun: false` and `expectedRevision` set to the revision from the preview. If the revision changed, preview again and inspect the new plan before applying.

```json
{
  "docId": "orders-document",
  "databaseBlockId": "orders-db",
  "keyColumn": "external-id",
  "rows": [
    { "external-id": "crm-order-17", "title": "Design review", "estimated-hours": 4 },
    { "external-id": "crm-order-23", "title": "Routine maintenance", "estimated-hours": 2 }
  ],
  "dryRun": true
}
```

Key values are compared exactly, including case and whitespace for text. Supply nonblank keys and use the same value type on each run. Use a text column for numeric-looking IDs that would need rounding, including integers outside JavaScript's safe range. Duplicate input or stored keys and malformed stored keys stop the batch. Existing rows without external keys remain outside the sync. An unchanged replay returns the same row IDs without a write. A changed batch produces one AFFiNE document update and verifies matching keys, row IDs, and supplied cells in a fresh read. A failure to verify means the update might already be stored. Read the database before retrying.

This revision check serializes writers through one MCP server. AFFiNE editors or other processes can make concurrent updates. Inspect any unverified results and resolve duplicate external keys before the next batch.

## Read or export in pages

Start with `offset: 0` to get page metadata from `read_database_cells` or `export_database_csv`. For example, to export the first 100 orders, call `export_database_csv` with this input.

```json
{
  "docId": "orders-document",
  "databaseBlockId": "orders-db",
  "columns": ["external-id", "title", "estimated-hours"],
  "offset": 0,
  "limit": 100
}
```

Keep the same selection and pass `nextOffset` as the next `offset`. Include the first response's `pageRevision` on each later request. A change anywhere in the document then produces `database_page_changed`. Discard the earlier pages and restart at offset zero without a revision. This check detects changes between reads. It does not lock the document.

`totalCount` counts matching rows before pagination. Stop when `nextOffset` is null. For row reads, the server filters and sorts before paging. CSV pages follow database order. Each CSV page starts with the same column ID header, so keep just the first header if joining pages into one file. When importing, submit each page separately with its header.

Pages default to 200 rows. Choose a smaller `limit` if your CSV exceeds 2 MiB. Without pagination, `read_database_cells` keeps its existing response shape and `export_database_csv` rejects databases with more than 200 rows. A CSV `limit` alone also starts a paged export.

## CSV

Pass a UTF-8 CSV document in `csv` with the same workspace, document, database, key, and preview arguments. Header fields are column IDs or unambiguous names. Quoted commas, quotes, line breaks, and a leading UTF-8 BOM are supported. A blank field omits that value from the update. Use structured rows when you want to set a text cell to an empty string rather than omit it.

Numbers accept decimal values. Checkboxes accept true/false, 1/0, or yes/no. Dates use ISO dates or timestamps with a timezone. Multi-select and attachment values are JSON arrays encoded as quoted CSV fields. Keep the corresponding attachment block in the document while an attachment cell uses its blob key. Use `[]` to clear an array cell.

`export_database_csv` emits column IDs in database order unless you request a column list. It exports text, numeric values, booleans, ISO dates, and JSON arrays for multi-select and attachments. Rich-text formatting and inline references are represented as plain text. Exports prefix an apostrophe on formula-like text and double an existing leading apostrophe. When importing a file from this exporter, set `spreadsheetEscaped: true` to reverse those escapes. Ordinary CSV imports preserve literal apostrophes. If you re-import an export containing blank external keys, remove those rows or assign their keys first.

Each call supports up to 200 data rows and 200 columns. The 2 MiB CSV cap covers the entire UTF-8 document, including the header, delimiters, and quoting. The 32 KiB field cap counts UTF-8 bytes after CSV quote decoding, including any formula-protection apostrophe. For structured rows, strings are measured as UTF-8 text and arrays or objects by their JSON representation.
