# Prepare external records for an AFFiNE database

`prepare_external_import` converts a supplied provider export into inputs for `upsert_database_rows`. Convert a sample, review its keys and fields, and preview the destination changes with the returned `keyColumn` and `rows`. [Database sync](database-sync.md)

```json
{
  "provider": "google_sheets",
  "payload": {
    "range": "Tasks!A1:C3",
    "majorDimension": "ROWS",
    "values": [
      ["Task ID", "Task name", "Estimated hours"],
      ["ticket-28", "Schedule review", 4],
      ["ticket-29", "Maintenance", 2]
    ]
  },
  "options": {
    "sourceId": "spreadsheet-id/sheet-id",
    "keyField": "Task ID",
    "keyColumn": "external-id",
    "mapping": {
      "Task name": "title",
      "Estimated hours": "estimated-hours"
    }
  }
}
```

Use destination column IDs for `mapping` when a display name is shared. A mapping entry names a supplied or supported source field and one destination column. Omitted mapping entries are omitted from the output. Without a mapping, the converter uses the provider’s standard display names or the source headers and property names. `keyColumn` defaults to `External ID`. It must be a text or other compatible key column as described in the sync guide.

## Partial exports

The converter can prepare one page of records at a time. A warning indicates
when the source reports more records. A list inside a row needs different
handling because an upsert replaces the stored list in that cell.

- For GitHub GraphQL exports, include `nodes` or `edges { node }` for the records
  and labels. Request `totalCount` and `pageInfo { hasNextPage hasPreviousPage }`
  on both connections so the converter can detect missing pages. A response
  with GraphQL errors stops conversion. See [GitHub pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api).
- For Notion relations with `has_more: true`, collect all related page IDs
  before syncing that property. See [Notion relation values](https://developers.notion.com/reference/page-property-values#relation).

If a label name or related page ID is missing, or pagination indicates that
the list is incomplete, the affected cell is omitted with a warning. Other
mapped fields still update. A complete empty list clears the field. When no
pagination metadata is present, the converter uses the supplied list as given.

## Provider exports

| Provider | Input and stable key |
| --- | --- |
| `github_issues` | GitHub REST or GraphQL issues, including REST search results. Issues use the GitHub node ID when supplied and otherwise the numeric API ID. Select arrays are returned as labels. Pull requests embedded in an issues export are skipped with a warning. |
| `github_pull_requests` | GitHub REST or GraphQL pull requests, using the same ID rules. Supports state, draft, merge time, labels, and head/base branch names. |
| `github_releases` | GitHub REST or GraphQL releases with tag names. The key uses the release ID, so changing a tag does not create another row. |
| `google_sheets` | A ValueRange or an array of rows with headers, including row-major and column-major ValueRanges. Use `sourceId` for the spreadsheet and sheet identity and `keyField` for the unique header. Reordering rows does not affect the keys. Use `UNFORMATTED_VALUE` when numeric and boolean cell types are needed. |
| `jira_issues` | Jira issue-search records including `id`, `key`, and `fields`. The stable key uses the numeric issue ID and the site from `sourceId`, cloud ID, or the issue URL. When possible, set `sourceId` to a permanent Jira site ID. Issue moves can change the issue key in the display column. |
| `notion_database` | Notion database query results or an array of pages with `id` and `properties`. Keys use the page UUID. Titles and rich text become visible text. Numbers, booleans, select/status, multi-select, dates, URLs, scalar formulas and rollups, relation IDs, people's display names, and unique IDs are supported. Date ranges use their start date. Hosted files, emails, and phone-number properties are omitted. |

GitHub field mappings use `number`, `title`, `state`, `url`, `labels`, `author`, `created_at`, `updated_at`, and `body` for issues. Pull requests also accept `draft`, `merged_at`, `base`, and `head`. Release mappings use `tag_name`, `title`, `url`, `author`, `body`, `draft`, `prerelease`, `created_at`, and `published_at`. Keep the GitHub identifier form and source namespace consistent across runs. For separate GitHub Enterprise installations, supply distinct `sourceId` values.

Jira mappings use `issue_key`, `summary`, `status`, `url`, `labels`, `issue_type`, `priority`, `assignee`, `created`, `updated`, `due_date`, and `description`. Jira document descriptions preserve visible text and line breaks. Sheets and Notion mappings use exact header or property names. On Sheets reimport, an explicit empty string in a mapped text cell clears the value. A trailing cell omitted from the source row leaves the existing value unchanged.

A provider result may be wrapped as MCP `structuredContent` or as one text content block containing JSON. The converter processes the provided page and reports pagination metadata when present. It stops on duplicate external keys and supports up to 200 records per request. The conversion runs locally without provider authentication. Unsafe provider URL fields are omitted. Formula-looking strings from spreadsheets remain text values and are protected if you later export them through `export_database_csv`.
