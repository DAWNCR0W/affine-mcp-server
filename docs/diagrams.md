# Editable AFFiNE canvas diagrams

Use `mermaid_to_canvas` to turn supported Mermaid source into editable AFFiNE
shapes with text and native connectors. Use `auto_layout_canvas` to reorganize
shapes and text that already exist. Both operate on an existing document.
See the [supported Mermaid syntax](mermaid.md).

## Convert Mermaid into canvas elements

Call `mermaid_to_canvas` with the document ID and Mermaid source. Omit `mode`
to preview positions and labels. This request previews a three-step flow.

```json
{
  "workspaceId": "workspace-id",
  "docId": "document-id",
  "source": "flowchart LR\n  A[Draft] -->|Send| B{Review}\n  B --> C(Ready)"
}
```

The response includes the preview's `revision`, the planned `nodes` and
`edges`, and any `warnings`. To create the shapes and connectors, send the same
arguments with `mode: "apply"` and `expectedRevision` copied from the preview.
A successful apply returns an AFFiNE `elementId` for each node and connector.
Use `get_edgeless_canvas` or `list_surface_elements` to inspect the saved
diagram. You can edit labels, positions and connectors in AFFiNE.

The tool estimates label widths in whole characters, keeping combining marks
and joined emoji together. The editor's fonts may affect the final appearance.
New diagrams start below existing content by default.
Set `origin` with `x` and `y` to choose the starting canvas
position. Mermaid node IDs belong to the source and can be reused across
imports. Reapplying against a fresh revision creates another diagram.

## Lay out existing elements

Call `auto_layout_canvas` with the document ID. By default, the tool selects
surface shapes and text with connector attachments. To restrict the operation
or include disconnected nodes, pass the selected shape or text IDs in
`elementIds`. Use `fixedElementIds` for positions you want to keep.

```json
{
  "workspaceId": "workspace-id",
  "docId": "document-id",
  "elementIds": ["shape-a", "shape-b", "shape-c"],
  "fixedElementIds": ["shape-a"],
  "direction": "TB"
}
```

`direction` accepts `LR`, `RL`, `TB` and `BT`. The default is `LR`.
The preview marks fixed nodes and proposes positions for movable nodes. Native
locked nodes, members of groups, frames or mindmaps, and nodes attached to
locked connectors keep their coordinates. Existing sizes, rotations, styles,
connector endpoint IDs and anchor positions are preserved. The native editor
routes connectors from those anchors, and the tool moves stored label bounds
with the connected elements. Use the preview revision and `mode: "apply"`
to save the positions.

If another writer changed the document after preview, the apply request returns
`STALE_DOCUMENT_REVISION`. Preview again with the same inputs to reconcile the
layout. Writes handled by one MCP server are serialized. Native editors and
other MCP servers can still write independently, so apply confirms the
affected elements by reading the document again. If the response reports an
unconfirmed write, check the current canvas before repeating the operation.
