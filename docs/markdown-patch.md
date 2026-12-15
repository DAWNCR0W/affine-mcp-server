# Editing existing documents with Markdown

Use the Markdown patch tools to update selected text in an existing AFFiNE document. They preserve native block IDs, block order, non-text properties, and other blocks such as images, attachments, and tables.

1. Find block IDs with `read_doc` or `find_blocks`.
2. Call `preview_doc_changes` with `edits` or a `section`. Check the before and after Markdown for each block.
3. Send the same edit or section to `patch_doc_markdown` or `replace_section` with the preview's `revision` as `expectedRevision`.
4. Confirm the receipt's `verified` field. Use `verify_doc_changes` to check those text blocks again later.

The `before` and `after` fields show up to 800 UTF-16 code units each. Long previews end with an ellipsis at a complete character boundary. The edit and its verification hash still cover the full block.

## Edit selected blocks

The preview input looks like this.

```json
{
  "docId": "project-plan",
  "edits": [
    {"blockId": "opening", "markdown": "The review is **Thursday**."},
    {"blockId": "review-check", "markdown": "- [x] Book the room"}
  ]
}
```

Each edit supplies exactly one Markdown block of the same kind as the selected native block. Match heading level, list style, and fenced code language. Formatting supported by both the Markdown importer and native rich text is stored on the target block. A batch is validated in full before any update is sent.

## Replace the text of a heading section

Use `section: { headingBlockId, markdown }` for a preview. Call `replace_section` with `docId`, `headingBlockId`, `markdown`, and `expectedRevision` to apply it. The heading must be a direct child of a document note. The section ends at the next sibling heading of equal or higher level or at the end of the note.

Supply one replacement Markdown block for each editable text block directly inside that section, in order. The heading that starts the section and non-text blocks keep their positions. A section patch preserves the native block and list hierarchy. Use the individual block tools for insertions, removals, and changes to block structure.

## Revisions and verification

The preview returns a document revision, a change count, and a `changes` list with the affected `blockId`, `kind`, `before`, `after`, `changed`, and `hash`. Long previews can be shortened. The hash covers the full resulting text, its supported formatting, and the relevant block properties.

Pass the preview revision as `expectedRevision`. If the document changed meanwhile, the apply tool returns `STALE_DOCUMENT_REVISION`. Preview again before retrying. The server coordinates writes through this MCP instance. A separate AFFiNE editor or server can still modify the document concurrently.

To verify later, call `verify_doc_changes` with `docId` and `checks: [{ blockId, hash }]` copied from the preview or apply receipt. Include the apply receipt's `revision` if the whole document revision must also match. The apply tool checks the selected blocks after the update is acknowledged. If the acknowledgement or verification is inconclusive, read the document before retrying.
