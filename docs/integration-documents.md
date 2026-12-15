# Prepare document imports

Use `prepare_external_import` to convert export records you supply into reviewable Markdown. The tool returns a stable source ID, title, Markdown, and content hash for each record. Review the output and warnings before using `create_doc_from_markdown`. Track source IDs in your migration records so repeated exports can be matched to previously imported documents.

The converter reads the provided JSON and Markdown in memory. Export files, zip archives, web addresses, and local paths must be read by the caller. Binary assets and credentials are outside the input format.

Titles longer than 500 UTF-16 code units are shortened at a whole character boundary. Check the returned warnings before creating a page. The title limit does not shorten the document body.

## Obsidian vaults

Set `provider` to `obsidian` and supply Markdown notes in `payload.files`. Use each note's vault-relative path as `path`.

```json
{
  "provider": "obsidian",
  "payload": {
    "files": [
      {"path": "Projects/Overview.md", "markdown": "See [[Design|project design]]."},
      {"path": "Projects/Design.md", "markdown": "Design notes"}
    ]
  },
  "options": {
    "linkedPages": {"Projects/Design.md": "affine-design-document"}
  }
}
```

Declared destinations become native AFFiNE page references. The converter resolves paths relative to the source note and can match a unique exported basename. Unresolved links remain visible as text and generate warnings. Wiki section links, block links, and embeds with known destinations are reduced to page references. A simple front-matter `title` can set the document title. Front matter remains visible as a YAML code block. [Obsidian internal links](https://obsidian.md/help/links)

## Notion Markdown exports

Set `provider` to `notion` and supply `payload.files` in the same format, preserving the paths from the Markdown export. For page files ending in a 32-character Notion ID, the converter uses that ID as the source ID. Other files use their relative paths. Map file paths or Notion export IDs in `options.linkedPages` to replace known relative page links with AFFiNE page references. Unmapped links retain their original destinations and generate warnings. [Notion export formats](https://www.notion.com/help/export-your-content)

## Google Docs API exports

Set `provider` to `google_docs` and supply the JSON from the Google Docs API's `documents.get` method for a single document. For a batch, use `payload.documents`. The converter uses `documentId` as the source ID and reads `body.content` or the returned tabs.

Paragraphs, headings, supported inline styles and links, bullet lists, numbered lists, and tables convert to Markdown. Google Docs objects, internal-only links, and formatting that Markdown cannot represent are recorded in the warnings. [Google Docs document resource](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents)

## Confluence Cloud ADF exports

Set `provider` to `confluence` and supply a page record with its `id`, `title`, and ADF JSON under `body.atlas_doc_format.value`. You can also provide the ADF document as `adf` in a record with the same page ID and title. ADF may be a JSON object or a serialized JSON string. For a batch, use `payload.documents`.

The converter supports common headings, paragraphs, rich text, links, lists, quotes, code blocks, and tables. Layout macros and embedded assets can require manual handling. Review each conversion warning before importing. [Confluence pages API](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/) · [Atlassian Document Format](https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/)
