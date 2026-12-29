export const MAX_MERMAID_SOURCE_LENGTH = 50_000;
const MAX_LINES = 1_000;
const MAX_NODES = 100;
const MAX_EDGES = 200;
const MAX_NODE_ID_LENGTH = 120;
const MAX_LABEL_LENGTH = 500;
const MAX_MINDMAP_DEPTH = 32;

export type MermaidDirection = "TB" | "BT" | "LR" | "RL";
export type MermaidShape = "rectangle" | "rounded" | "ellipse" | "diamond";
export type MermaidNode = { id: string; label: string; shape: MermaidShape };
export type MermaidEdge = { source: string; target: string; label?: string; directed: boolean };
export type MermaidDiagram = {
  kind: "flowchart" | "mindmap";
  direction: MermaidDirection;
  nodes: MermaidNode[];
  edges: MermaidEdge[];
};

export class MermaidParseError extends Error {
  constructor(
    readonly code: "EMPTY_DIAGRAM" | "UNSUPPORTED_DIAGRAM" | "UNSUPPORTED_SYNTAX" | "INVALID_SYNTAX" | "LIMIT_EXCEEDED",
    message: string,
    readonly line?: number,
  ) {
    super(line === undefined ? message : `Line ${line}: ${message}`);
    this.name = "MermaidParseError";
  }
}

type SourceLine = { text: string; number: number };

class LineReader {
  offset = 0;

  constructor(readonly text: string, readonly line: number) {}

  get rest(): string {
    return this.text.slice(this.offset);
  }

  spaces(): boolean {
    const start = this.offset;
    while (this.text[this.offset] === " " || this.text[this.offset] === "\t") this.offset++;
    return this.offset > start;
  }

  take(value: string): boolean {
    if (!this.text.startsWith(value, this.offset)) return false;
    this.offset += value.length;
    return true;
  }

  comment(): boolean {
    if (this.rest.startsWith("%%{")) this.unsupported("Mermaid directives are unsupported.");
    return this.rest.startsWith("%%");
  }

  quoted(): string {
    this.offset++;
    let label = "";
    while (this.offset < this.text.length) {
      const char = this.text[this.offset++];
      if (char === '"') return label;
      const next = this.text[this.offset];
      if (char === "\\" && (next === '"' || next === "\\")) {
        label += next;
        this.offset++;
      } else {
        label += char;
      }
    }
    return this.invalid("Unclosed quoted label.");
  }

  plainLabel(value: string): string {
    const label = value.trim();
    if (!label) this.invalid("A label must contain text.");
    if (label.length > MAX_LABEL_LENGTH) this.limit(`Labels may contain at most ${MAX_LABEL_LENGTH} characters.`);
    if (/`|<\/?[a-z!?][^>]*>|\[[^\]]*\]\s*\(/i.test(label)) {
      this.unsupported("Labels support plain text. HTML, Markdown links and formatted labels are unsupported.");
    }
    return label;
  }

  enclosedLabel(close: string): string {
    this.spaces();
    if (this.rest.startsWith('"')) {
      const label = this.quoted();
      this.spaces();
      if (!this.take(close)) this.invalid(`Expected ${close} after the quoted label.`);
      return this.plainLabel(label);
    }
    const end = this.text.indexOf(close, this.offset);
    if (end < 0) this.invalid(`Unclosed label. Expected ${close}.`);
    const label = this.plainLabel(this.text.slice(this.offset, end));
    this.offset = end + close.length;
    return label;
  }

  invalid(message: string): never {
    throw new MermaidParseError("INVALID_SYNTAX", message, this.line);
  }

  unsupported(message: string): never {
    throw new MermaidParseError("UNSUPPORTED_SYNTAX", message, this.line);
  }

  limit(message: string): never {
    throw new MermaidParseError("LIMIT_EXCEEDED", message, this.line);
  }
}

const NODE_ID = /^[\p{L}\p{M}\p{N}_]+(?:-[\p{L}\p{M}\p{N}_]+)*/u;
const UNSUPPORTED_STATEMENT = /^(?:click|classDef|class|style|linkStyle|subgraph|end|direction|accTitle|accDescr)(?:[ \t:;]|$)/;
const UNSUPPORTED_SHAPE = /^(?:\(\(\(|\[\[|\[\(|\{\{|\[[/\\]|>)/;
const SHAPES = [
  { open: "((", close: "))", shape: "ellipse" },
  { open: "([", close: "])", shape: "rounded" },
  { open: "(", close: ")", shape: "rounded" },
  { open: "[", close: "]", shape: "rectangle" },
  { open: "{", close: "}", shape: "diamond" },
] as const;

function shapedNode(reader: LineReader, id: string): MermaidNode | undefined {
  reader.spaces();
  if (UNSUPPORTED_SHAPE.test(reader.rest)) reader.unsupported("This node shape is unsupported.");
  for (const { open, close, shape } of SHAPES) {
    if (reader.take(open)) return { id, label: reader.enclosedLabel(close), shape };
  }
}

function addNode(nodes: Map<string, MermaidNode>, node: MermaidNode, reader: LineReader): void {
  if (!nodes.has(node.id) && nodes.size >= MAX_NODES) reader.limit(`A diagram may contain at most ${MAX_NODES} nodes.`);
  nodes.set(node.id, node);
}

function flowchartNode(reader: LineReader, nodes: Map<string, MermaidNode>): string {
  const id = NODE_ID.exec(reader.rest)?.[0];
  if (!id) return reader.invalid("Expected a node ID.");
  if (id.length > MAX_NODE_ID_LENGTH) reader.limit(`Node IDs may contain at most ${MAX_NODE_ID_LENGTH} characters.`);
  reader.offset += id.length;
  const declared = shapedNode(reader, id);
  if (declared) addNode(nodes, declared, reader);
  else if (!nodes.has(id)) addNode(nodes, { id, label: id, shape: "rectangle" }, reader);
  return id;
}

function flowchartEdge(reader: LineReader): Pick<MermaidEdge, "directed" | "label"> {
  let directed = reader.take("-->");
  const solidLine = !directed && reader.take("---");
  let label: string | undefined;
  if (!directed && !solidLine) {
    if (!reader.take("--") || !reader.spaces()) return reader.unsupported("Use a solid arrow (-->) or line (---) for edges.");
    if (reader.rest.startsWith('"')) {
      label = reader.plainLabel(reader.quoted());
      reader.spaces();
      directed = reader.take("-->");
      if (!directed && !reader.take("---")) reader.invalid("Expected --> or --- after the edge label.");
    } else {
      const end = /[ \t](-->|---)/.exec(reader.rest);
      if (!end || end.index === 0) return reader.invalid("Expected an edge label followed by --> or ---.");
      label = reader.plainLabel(reader.rest.slice(0, end.index));
      reader.offset += end.index + end[0].length;
      directed = end[1] === "-->";
    }
  }
  if (/^[-<>]/.test(reader.rest)) reader.unsupported("Extended edge lengths and decorated endpoints are unsupported.");
  if (!directed && /^[ox]/.test(reader.rest)) reader.unsupported("Circle and cross edge endpoints are unsupported.");
  reader.spaces();
  if (reader.take("|")) {
    if (label !== undefined) reader.invalid("An edge can have only one label.");
    label = reader.enclosedLabel("|");
    reader.spaces();
  }
  return label === undefined ? { directed } : { directed, label };
}

function parseFlowchartLine(reader: LineReader, nodes: Map<string, MermaidNode>, edges: MermaidEdge[]): void {
  while (true) {
    reader.spaces();
    if (!reader.rest || reader.comment()) return;
    if (reader.take(";")) continue;
    if (UNSUPPORTED_STATEMENT.test(reader.rest)) reader.unsupported("Subgraphs, styles and interactive statements are unsupported.");

    let source = flowchartNode(reader, nodes);
    while (true) {
      reader.spaces();
      if (!reader.rest || reader.comment() || reader.take(";")) break;
      if (!reader.rest.startsWith("-")) reader.unsupported("Use plain nodes and solid edges or separate statements with a semicolon.");
      if (edges.length >= MAX_EDGES) reader.limit(`A diagram may contain at most ${MAX_EDGES} edges.`);
      const edge = flowchartEdge(reader);
      const target = flowchartNode(reader, nodes);
      edges.push({ source, target, ...edge });
      source = target;
    }
  }
}

function parseMindmap(lines: SourceLine[], nodes: Map<string, MermaidNode>, edges: MermaidEdge[]): void {
  const stack: Array<{ id: string; indent: number }> = [];
  for (const { text, number } of lines) {
    const reader = new LineReader(text, number);
    reader.spaces();
    const indent = reader.offset;
    if (!reader.rest || reader.comment()) continue;
    if (/\t/.test(text.slice(0, indent))) reader.unsupported("Indent mindmap nodes with spaces.");
    if (reader.rest.startsWith("::")) reader.unsupported("Mindmap class and icon directives are unsupported.");

    const explicitId = NODE_ID.exec(reader.rest)?.[0];
    let node: MermaidNode | undefined;
    if (explicitId && /^[([{>]/.test(reader.rest.slice(explicitId.length))) {
      reader.offset += explicitId.length;
      if (explicitId.length > MAX_NODE_ID_LENGTH) reader.limit(`Node IDs may contain at most ${MAX_NODE_ID_LENGTH} characters.`);
      node = shapedNode(reader, explicitId);
      reader.spaces();
      if (reader.rest && !reader.comment()) reader.unsupported("Mindmap nodes support only one plain or shaped label per line.");
      if (nodes.has(explicitId)) reader.invalid("Mindmap node IDs must be unique.");
    }
    if (!node) {
      let label: string;
      if (reader.rest.startsWith('"')) {
        label = reader.quoted();
        reader.spaces();
        if (reader.rest && !reader.comment()) reader.unsupported("Mindmap nodes support only one plain or shaped label per line.");
      } else {
        const comment = reader.rest.indexOf("%%");
        if (comment >= 0) {
          label = reader.rest.slice(0, comment);
          reader.offset += comment;
          reader.comment();
        } else {
          label = reader.rest;
        }
        if (label.includes(":::")) reader.unsupported("Mindmap class directives are unsupported.");
      }
      node = { id: `mindmap-node:${number}`, label: reader.plainLabel(label), shape: "rectangle" };
    }

    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (!parent && nodes.size > 0) reader.invalid("A mindmap must have one root. Indent all branches beneath it.");
    if (stack.length >= MAX_MINDMAP_DEPTH) reader.limit(`A mindmap may nest at most ${MAX_MINDMAP_DEPTH} levels.`);

    addNode(nodes, node, reader);
    stack.push({ id: node.id, indent });
    if (parent) edges.push({ source: parent.id, target: node.id, directed: false });
  }
}

export function parseMermaid(source: string): MermaidDiagram {
  if (typeof source !== "string") throw new MermaidParseError("INVALID_SYNTAX", "Mermaid source must be text.");
  if (source.length > MAX_MERMAID_SOURCE_LENGTH) {
    throw new MermaidParseError("LIMIT_EXCEEDED", `Mermaid source may contain at most ${MAX_MERMAID_SOURCE_LENGTH} characters.`);
  }
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|[\r\n]/).map((text, index) => ({ text, number: index + 1 }));
  if (lines.length > MAX_LINES) throw new MermaidParseError("LIMIT_EXCEEDED", `Mermaid source may contain at most ${MAX_LINES} lines.`);
  for (const { text, number } of lines) {
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
      throw new MermaidParseError("INVALID_SYNTAX", "Unexpected control character.", number);
    }
  }

  let start = lines.findIndex(({ text }) => text.trim() !== "");
  if (start < 0) throw new MermaidParseError("EMPTY_DIAGRAM", "Provide a Mermaid diagram.");
  let end = lines.length;
  if (/^\s*```mermaid[ \t]*$/i.test(lines[start].text)) {
    while (end > start + 1 && !lines[end - 1].text.trim()) end--;
    if (end <= start + 1 || !/^\s*```[ \t]*$/.test(lines[end - 1].text)) {
      throw new MermaidParseError("INVALID_SYNTAX", "Close the Mermaid code fence after the diagram.", lines[start].number);
    }
    start++;
    end--;
  }
  for (; start < end; start++) {
    const reader = new LineReader(lines[start].text, lines[start].number);
    reader.spaces();
    if (reader.rest && !reader.comment()) break;
  }
  if (start >= end) throw new MermaidParseError("EMPTY_DIAGRAM", "Provide a Mermaid diagram.");

  const header = new LineReader(lines[start].text.trimStart(), lines[start].number);
  const nodes = new Map<string, MermaidNode>();
  const edges: MermaidEdge[] = [];
  let kind: MermaidDiagram["kind"];
  let direction: MermaidDirection;
  const flowHeader = /^(?:flowchart|graph)(?=[ \t;]|$)(?:[ \t]+(TB|TD|BT|LR|RL)(?=[ \t;]|$))?/.exec(header.text);
  if (flowHeader) {
    kind = "flowchart";
    const declaredDirection = flowHeader[1] as MermaidDirection | "TD" | undefined;
    direction = !declaredDirection || declaredDirection === "TD" ? "TB" : declaredDirection;
    header.offset = flowHeader[0].length;
    header.spaces();
    if (header.take(";")) parseFlowchartLine(header, nodes, edges);
    else if (header.rest && !header.comment()) header.invalid("Expected TB, TD, BT, LR or RL, followed by a newline or semicolon.");
    for (const { text, number } of lines.slice(start + 1, end)) {
      parseFlowchartLine(new LineReader(text, number), nodes, edges);
    }
  } else if (/^mindmap(?=[ \t]|$)/.test(header.text)) {
    kind = "mindmap";
    direction = "LR";
    header.take("mindmap");
    header.spaces();
    if (header.rest && !header.comment()) header.invalid("Start the mindmap outline on the next line.");
    parseMindmap(lines.slice(start + 1, end), nodes, edges);
  } else {
    throw new MermaidParseError("UNSUPPORTED_DIAGRAM", "Use a Mermaid flowchart, graph, or mindmap declaration.", header.line);
  }
  if (!nodes.size) throw new MermaidParseError("EMPTY_DIAGRAM", "The diagram must have at least one node.", header.line);
  return { kind, direction, nodes: [...nodes.values()], edges };
}
