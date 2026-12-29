# Mermaid diagrams

The `mermaid_to_canvas` tool imports Mermaid source to an existing AFFiNE
Edgeless document as editable shapes and connectors. Paste one diagram as raw
text or as a complete fenced `mermaid` code block. See the
[preview and apply workflow](diagrams.md) for the tool arguments and revision
requirements.

## Flowcharts

`flowchart` and `graph` both accept `TB`, `TD`, `BT`, `LR`, and `RL`. `TD` means
the same as `TB`, the default. A node without an explicit label displays its ID.
Use `A[Label]` for a rectangle, `A(Label)` or `A([Label])` for a rounded shape,
`A((Label))` for an ellipse, and `A{Question?}` for a diamond. Quote labels with
punctuation or Unicode, as in `A["Check booking"]`. A later explicit declaration of the
same ID replaces its label and shape.

Use `-->` for an arrow and `---` for a line. Add an edge label with
`A -->|Approved| B` or `A -- Approved --> B`. The same label forms work for an undirected
line. A line can chain edges, and semicolons can separate statements.

```mermaid
flowchart LR
  Request["Booking request"] --> Eligible{"Eligible?"}
  Eligible -->|Yes| Confirm(["Confirm booking"])
  Eligible -->|No| Review["Manual review"]
  Review --> Eligible
```

## Mindmaps

Start with `mindmap` and a single root. Indent children with spaces and use one
node per line. Plain-text labels can repeat. Explicit IDs on shaped nodes must be
unique. The outline is imported with left-to-right placement and editable lines.

On a plain label, `%%` starts a comment even without a preceding space. Wrap
the label in double quotes to keep a literal `%%`. For example, the two
children under `Set up operations` below display as `Add routes` and
`Check %% placeholders`.

```mermaid
mindmap
  root(("Service launch"))
    Set up operations
      Add routes %% Start with the busiest line
      "Check %% placeholders"
    User testing
      Test a booking
```

## Limits and errors

Each input can have up to 50,000 characters, 1,000 lines, 100 nodes, and 200
edges. Node IDs can have up to 120 characters and labels can have up to 500.
Mindmaps can have up to 32 levels, including the root. Use `%%` for comments.

The importer rejects unsupported syntax before creating the diagram. Unsupported
features include other diagram types, subgraphs, grouped endpoints, decorative
connection types, rank-length hints, diagram configuration, custom styling,
classes, icons, click handlers, and formatted or HTML labels. Labels are stored
as plain text, including any URL-looking text. Parser errors identify the source
line when it is available. Line numbers include a code fence or comments when
those appear in the submitted input.

See the upstream [flowchart syntax](https://mermaid.js.org/syntax/flowchart.html)
and [mindmap syntax](https://mermaid.js.org/syntax/mindmap.html) for the broader
Mermaid language.
