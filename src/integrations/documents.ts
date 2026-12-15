import MarkdownIt from "markdown-it";
import {
  escapeMarkdownPlainText,
  hasUnsafeMarkdownLinkScheme,
  renderFencedCodeBlock,
  renderMarkdownLink,
  renderMarkdownLinkWithSafeLabel,
} from "../markdown/safety.js";
import { wholeGraphemeSlice } from "../util/unicode.js";
import { ToolFailure } from "../util/mcp.js";

export const EXTERNAL_DOCUMENT_PROVIDERS = ["obsidian", "notion", "google_docs", "confluence"] as const;
export type ExternalDocumentProvider = typeof EXTERNAL_DOCUMENT_PROVIDERS[number];
export type DocumentConverterOptions = { linkedPages?: Record<string, string> };
export type ConvertedDocument = { sourceId: string; title: string; markdown: string };
type RecordValue = Record<string, unknown>;
type Warn = (message: string) => void;
const MAX_DOCUMENTS = 40;
const MAX_INPUT_CHARS = 750_000;
const MAX_INPUT_NODES = 75_000;
const MAX_DEPTH = 50;
const MAX_WARNINGS = 80;
const markdownBlockOptions = { html: false, maxNesting: 100 };
const markdownBlockParser = new MarkdownIt(markdownBlockOptions);

function invalid(message: string): never {
  throw new ToolFailure(message, "invalid_integration_document");
}

function validateBoundedInput(payload: unknown) {
  const pending: { value: unknown; depth: number }[] = [{ value: payload, depth: 0 }];
  let nodes = 0;
  let characters = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++nodes > MAX_INPUT_NODES || depth > MAX_DEPTH) invalid("Document export JSON exceeds the size or nesting limit.");
    if (typeof value === "string") characters += value.length;
    if (characters > MAX_INPUT_CHARS) invalid("Document export JSON exceeds the total text limit.");
    if (value === null || ["number", "string", "boolean"].includes(typeof value)) continue;
    if (Array.isArray(value)) {
      if (value.length + nodes + pending.length > MAX_INPUT_NODES) invalid("Document export JSON contains too many entries.");
      for (const child of value) pending.push({ value: child, depth: depth + 1 });
    } else if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (nodes + pending.length >= MAX_INPUT_NODES) invalid("Document export JSON contains too many entries.");
        characters += key.length;
        if (characters > MAX_INPUT_CHARS) invalid("Document export JSON exceeds the total text limit.");
        pending.push({ value: (value as RecordValue)[key], depth: depth + 1 });
      }
    } else {
      invalid("Document export must contain JSON values.");
    }
  }
}

function object(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function idString(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : str(value);
}

function compact(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
}

function documentTitle(value: string, warn: Warn): string {
  const title = compact(value) || "Untitled";
  if (title.length <= 500) return title;
  warn("A document title was shortened to fit the 500-character limit.");
  return wholeGraphemeSlice(title, 0, 500) || "Untitled";
}

function stableId(value: unknown, description: string): string {
  const id = idString(value).trim();
  if (!id || id.length > 1024 || compact(id) !== id) invalid(`Provide a valid ${description} (at most 1024 characters).`);
  return id;
}

function filePath(value: unknown): string {
  const raw = stableId(value, "export file path").replaceAll("\\", "/");
  const path = raw.split("/").filter(part => part && part !== ".").join("/");
  if (raw.startsWith("/") || /^[a-z]:/i.test(raw) || path.split("/").includes("..") || !/\.md$/i.test(path)) {
    invalid("Export file paths must be relative Markdown paths within the supplied export.");
  }
  return path;
}

function relativePath(current: string, target: string): string | null {
  const parts = target.startsWith("/") ? [] : current.split("/").slice(0, -1);
  for (const entry of target.split("/")) {
    if (entry === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (entry !== "" && entry !== ".") {
      parts.push(entry);
    }
  }
  return parts.join("/");
}

function baseName(path: string): string {
  return path.split("/").at(-1)!.replace(/\.md$/i, "");
}

function notionPageId(path: string): string | undefined {
  return /(?:^| )([a-f0-9]{32})$/i.exec(baseName(path))?.[1]?.toLowerCase();
}

function linkTarget(destination: string): boolean {
  if (!destination || hasUnsafeMarkdownLinkScheme(destination) || /[\u0000-\u0020\u007f-\u009f]/.test(destination)) return false;
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(destination)?.[0].toLowerCase();
  if (!scheme) return !/^[/\\]{2}/.test(destination);
  if (!["http:", "https:", "mailto:", "tel:"].includes(scheme)) return false;
  try {
    const parsed = new URL(destination);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function safeLink(label: string, destination: string, warn: Warn, preEscaped = false): string {
  if (linkTarget(destination)) {
    const rendered = preEscaped ? renderMarkdownLinkWithSafeLabel(label, destination) : renderMarkdownLink(label, destination);
    if (rendered !== null) return rendered;
  }
  warn("A link with an unsupported destination was kept as text.");
  return preEscaped ? label : escapeMarkdownPlainText(label);
}

function markdownText(value: string): string {
  return value.split("\n").map(line => escapeMarkdownPlainText(line)).join("  \n");
}

function inlineCode(value: string): string {
  let longest = 0;
  for (const run of value.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(longest + 1);
  const safe = value.replace(/\r?\n/g, " ");
  return `${fence} ${safe} ${fence}`;
}

function styles(value: string, marks: { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean }): string {
  const pieces = /^(\s*)([\s\S]*?)(\s*)$/.exec(value)!;
  if (!pieces[2]) return markdownText(value);
  let rendered = marks.code ? inlineCode(pieces[2]) : markdownText(pieces[2]);
  if (marks.bold) rendered = `**${rendered}**`;
  if (marks.italic) rendered = `*${rendered}*`;
  if (marks.strike) rendered = `~~${rendered}~~`;
  return markdownText(pieces[1] ?? "") + rendered + markdownText(pieces[3] ?? "");
}

function linkedPages(options: DocumentConverterOptions): Map<string, string> {
  const mappings = new Map<string, string>();
  for (const [name, id] of Object.entries(options.linkedPages ?? {})) {
    if (mappings.size >= 1000) invalid("Use at most 1000 declared linked pages.");
    const cleanName = stableId(name, "source reference").replaceAll("\\", "/");
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) invalid("Mapped AFFiNE document IDs require letters, numbers, underscores or hyphens.");
    mappings.set(cleanName, id);
  }
  return mappings;
}

function frontMatter(markdown: string): { markdown: string; title?: string; metadata?: string } {
  const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
  if (!match) return { markdown: source };
  const metadata = match[1]!;
  const scalar = /^title:[ \t]*(.*)$/m.exec(metadata)?.[1]?.trim();
  let title = scalar?.replace(/[ \t]+#.*$/, "");
  if (scalar?.startsWith('"')) {
    try { title = str(JSON.parse(scalar)); } catch { title = undefined; }
  } else if (scalar?.startsWith("'")) {
    title = scalar.endsWith("'") ? scalar.slice(1, -1).replaceAll("''", "'") : undefined;
  } else if (title && /^[{[>|]/.test(title)) {
    title = undefined;
  }
  return { markdown: source.slice(match[0].length), title, metadata };
}

function mapMarkdownLinks(markdown: string, transform: (line: string) => string): string {
  const lines = markdown.split("\n");
  const codeLines = new Uint8Array(lines.length);
  for (const token of markdownBlockParser.parse(markdown, {})) {
    if ((token.type === "fence" || token.type === "code_block") && token.map) {
      codeLines.fill(1, token.map[0], token.map[1]);
    }
  }
  return lines.map((line, index) => codeLines[index] ? line : transform(line)).join("\n");
}

function trimBlankLines(markdown: string): string {
  const lines = markdown.split("\n");
  let first = 0;
  let end = lines.length;
  while (first < end && /^[ \t]*$/.test(lines[first]!)) first++;
  while (end > first && /^[ \t]*$/.test(lines[end - 1]!)) end--;
  return lines.slice(first, end).join("\n");
}

function resolveWikiTarget(target: string, path: string, sources: string[], mappings: Map<string, string>) {
  const direct = mappings.get(target) ?? mappings.get(target + ".md");
  if (direct) return direct;
  const relative = relativePath(path, target);
  if (relative === null) return undefined;
  const mapped = mappings.get(relative) ?? mappings.get(relative + ".md");
  if (mapped || target.includes("/")) return mapped;
  const candidates = sources.filter(source => baseName(source) === target);
  return candidates.length === 1 ? mappings.get(candidates[0]!) : undefined;
}

function markdownExport(
  provider: "obsidian" | "notion", payload: unknown, mappings: Map<string, string>, warn: Warn,
): ConvertedDocument[] {
  const files = object(payload).files;
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_DOCUMENTS) invalid(`Provide 1–${MAX_DOCUMENTS} export files in files.`);
  const entries = files.map(value => {
    const entry = object(value);
    const path = filePath(entry.path);
    if (typeof entry.markdown !== "string") invalid(`Export file '${path}' requires a Markdown string.`);
    return { path, markdown: entry.markdown, title: str(entry.title) };
  });
  const paths = entries.map(entry => entry.path);
  if (new Set(paths).size !== paths.length) invalid("The export includes duplicate file paths.");
  return entries.map(entry => {
    const meta = frontMatter(entry.markdown);
    const localWarn = (message: string) => warn(`${entry.path}: ${message}`);
    const converted = mapMarkdownLinks(meta.markdown, line => line.replace(
      /(\\.)|(?<!`)(`+)(?!`)([^\n]*?)(?<!`)\2(?!`)|(!?)\[\[([^\[\]\n]+)\]\]|(!?)\[([^\[\]\n]+)\]\(<?([^\s<>()]+)>?\)/g,
      (original, escaped: string | undefined, code: string | undefined, _body: string | undefined,
        embed: string | undefined, reference: string | undefined, image: string | undefined,
        label: string | undefined, destination: string | undefined) => {
        if (escaped || code) return original;
        if (reference !== undefined && provider === "obsidian") {
          const [location, ...alias] = reference.split("|");
          const [target, fragment] = location!.split(/[#^]/, 2);
          const display = alias.join("|").trim() || target!.trim() || fragment?.trim() || reference;
          const id = target?.trim() ? resolveWikiTarget(target.trim(), entry.path, paths, mappings) : undefined;
          if (!id) {
            localWarn(`Unresolved wiki reference '${wholeGraphemeSlice(compact(location!), 0, 160)}' was kept as text.`);
            return escapeMarkdownPlainText(original);
          }
          if (fragment || embed) localWarn("A wiki heading, block, or embed was converted to a page link.");
          return renderMarkdownLink(display, `LinkedPage:${id}`) ?? escapeMarkdownPlainText(display);
        }
        if (label === undefined || destination === undefined) return original;
        if (!linkTarget(destination)) {
          localWarn("A link with an unsupported destination was kept as text.");
          return escapeMarkdownPlainText(label);
        }
        if (provider !== "notion" || image) return original;
        const [rawPath, fragment] = destination.split("#", 2);
        if (!rawPath || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(rawPath)) return original;
        let decoded = rawPath;
        try { decoded = decodeURIComponent(rawPath); } catch { return original; }
        if (!/\.md$/i.test(decoded)) return original;
        const path = relativePath(entry.path, decoded);
        const notionId = notionPageId(decoded);
        const pageId = (path === null ? undefined : mappings.get(path)) ?? (notionId ? mappings.get(notionId) : undefined);
        if (!pageId) {
          localWarn(`Unmapped Notion page '${wholeGraphemeSlice(compact(decoded), 0, 160)}' kept its original link.`);
          return original;
        }
        if (fragment) localWarn("A Notion page fragment was converted to a page link.");
        return renderMarkdownLinkWithSafeLabel(label, `LinkedPage:${pageId}`) ?? original;
      },
    ));
    const slug = baseName(entry.path);
    const notionId = provider === "notion" ? notionPageId(entry.path) : undefined;
    const heading = /^# (.+)$/m.exec(meta.markdown)?.[1];
    if (meta.metadata !== undefined) localWarn("Front matter was preserved as YAML text and was not imported as native metadata.");
    const body = meta.metadata === undefined
      ? converted
      : [trimBlankLines(converted), renderFencedCodeBlock(meta.metadata, "yaml").join("\n")].filter(Boolean).join("\n\n");
    return {
      sourceId: notionId ?? entry.path,
      title: documentTitle(entry.title || meta.title || heading || (notionId ? slug.slice(0, -33) || slug : slug), localWarn),
      markdown: trimBlankLines(body),
    };
  });
}

type Cell = { text: string; columns?: number; rows?: number };
function tableMarkdown(rows: Cell[][], warn: Warn): string {
  const width = Math.max(0, ...rows.map(row => row.length));
  if (!width) return "";
  if (width > 200 || width * rows.length > MAX_INPUT_NODES) invalid("The exported table exceeds the conversion limit.");
  if (rows.some(row => row.some(cell => (cell.columns ?? 1) > 1 || (cell.rows ?? 1) > 1))) {
    warn("Merged table cells were flattened for Markdown.");
  }
  const matrix = rows.map(row => Array.from({ length: width }, (_, column) =>
    (row[column]?.text ?? "").replace(/\s*\n\s*/g, " / ").replace(/\|/g, "\\|")));
  return [matrix[0], Array<string>(width).fill("---"), ...matrix.slice(1)].map(row => `| ${row!.join(" | ")} |`).join("\n");
}

function googleInline(elements: unknown[], warn: Warn): string {
  return elements.map(raw => {
    const element = object(raw);
    if (element.textRun !== undefined) {
      const run = object(element.textRun);
      const style = object(run.textStyle);
      if (style.underline === true || style.baselineOffset === "SUPERSCRIPT" || style.baselineOffset === "SUBSCRIPT") {
        warn("Underline, superscript, and subscript styling may flatten in Markdown.");
      }
      const rendered = styles(str(run.content).replace(/\n$/, ""), {
        bold: style.bold === true, italic: style.italic === true, strike: style.strikethrough === true,
      });
      const link = object(style.link);
      if (typeof link.url === "string") return safeLink(rendered, link.url, warn, true);
      if (Object.keys(link).length) warn("An internal Google Docs link was kept as text.");
      return rendered;
    }
    if (element.horizontalRule !== undefined) return "---";
    if (element.inlineObjectElement !== undefined) {
      warn("An embedded Google Docs object needs a separately uploaded asset.");
      return "[Embedded object]";
    }
    if (element.footnoteReference !== undefined) {
      warn("Google Docs footnotes were represented by their reference numbers.");
      return `[Footnote ${escapeMarkdownPlainText(str(object(element.footnoteReference).footnoteNumber))}]`;
    }
    warn("An unsupported Google Docs paragraph element was represented as a placeholder.");
    return "[Unsupported paragraph element]";
  }).join("");
}

function googleBlocks(elements: unknown[], lists: RecordValue, warn: Warn): string {
  const output: string[] = [];
  let inList = false;
  let lastList: string | undefined;
  const contentColumns: number[] = [];
  for (const raw of elements) {
    const node = object(raw);
    const paragraph = object(node.paragraph);
    if (node.paragraph !== undefined) {
      const style = object(paragraph.paragraphStyle);
      const named = str(style.namedStyleType);
      const level = /^HEADING_([1-6])$/.exec(named)?.[1];
      const rendered = googleInline(items(paragraph.elements), warn).trimEnd();
      const bullet = object(style.bullet);
      if (typeof bullet.listId === "string") {
        const depth = Number.isInteger(bullet.nestingLevel) ? Number(bullet.nestingLevel) : 0;
        if (depth < 0 || depth > 8) invalid("Google Docs list nesting exceeds the conversion limit.");
        const levels = items(object(object(lists[bullet.listId]).listProperties).nestingLevels);
        const format = object(levels[depth]);
        const glyph = str(format.glyphType);
        const ordered = Boolean(glyph && glyph !== "GLYPH_TYPE_UNSPECIFIED");
        if (ordered && glyph !== "DECIMAL") warn("A Google Docs list numbering style was converted to decimal Markdown numbering.");
        const start = Number(format.startNumber);
        const marker = ordered ? `${Number.isInteger(start) && start >= 1 && start <= 999_999_999 ? start : 1}.` : "-";
        if (inList && lastList !== bullet.listId && depth === 0) output.push("");
        if (!inList) contentColumns.length = 0;
        const column = depth === 0 ? 0 : (contentColumns[depth - 1] ?? depth * 4);
        const indent = " ".repeat(column);
        contentColumns[depth] = column + marker.length + 1;
        contentColumns.length = depth + 1;
        output.push(indent + marker + " " + rendered.replace(/\n/g, "\n" + indent + " ".repeat(marker.length + 1)));
        inList = true;
        lastList = bullet.listId;
        continue;
      }
      if (inList) output.push("");
      inList = false;
      if (rendered) output.push(level ? `${"#".repeat(Number(level))} ${rendered}` : named === "TITLE" ? `# ${rendered}` : rendered, "");
      continue;
    }
    if (inList) output.push("");
    inList = false;
    if (node.table !== undefined) {
      const table = object(node.table);
      const rows = items(table.tableRows).map(row => items(object(row).tableCells).map(cell => {
        const data = object(cell);
        const style = object(data.tableCellStyle);
        return {
          text: googleBlocks(items(data.content), lists, warn),
          columns: Number(style.columnSpan ?? 1),
          rows: Number(style.rowSpan ?? 1),
        };
      }));
      warn("Markdown uses the first row of converted tables as their header.");
      output.push(tableMarkdown(rows, warn), "");
    } else if (node.sectionBreak !== undefined) {
      warn("Google Docs page layout and section breaks are not represented in Markdown.");
    } else {
      warn("An unsupported Google Docs block was represented as a placeholder.");
      output.push("[Unsupported Google Docs block]", "");
    }
  }
  return output.join("\n").trimEnd();
}

function googleDoc(raw: unknown, warn: Warn): ConvertedDocument {
  const input = object(raw);
  const sourceId = stableId(input.documentId, "Google Docs documentId");
  const localWarn: Warn = message => warn(`${sourceId}: ${message}`);
  const title = documentTitle(str(input.title), localWarn);
  const parts: string[] = [];
  function tabs(rawTabs: unknown[]) {
    for (const tab of rawTabs) {
      const node = object(tab);
      const label = compact(str(object(node.tabProperties).title));
      const content = object(node.documentTab);
      const body = items(object(content.body).content);
      if (label) parts.push(`## ${escapeMarkdownPlainText(label)}`);
      if (body.length) parts.push(googleBlocks(body, object(content.lists ?? input.lists), localWarn));
      tabs(items(node.childTabs));
    }
  }
  if (Array.isArray(input.tabs) && input.tabs.length) tabs(input.tabs);
  else if (Array.isArray(object(input.body).content)) {
    parts.push(googleBlocks(items(object(input.body).content), object(input.lists), localWarn));
  } else {
    invalid(`Google Docs document '${sourceId}' requires body.content or tabs.`);
  }
  return { sourceId, title, markdown: parts.filter(Boolean).join("\n\n") };
}

function adfMarkdown(doc: RecordValue, warn: Warn): string {
  function inline(raw: unknown): string {
    const node = object(raw);
    const attrs = object(node.attrs);
    if (node.type === "hardBreak") return "  \n";
    if (node.type === "mention" || node.type === "emoji" || node.type === "status" || node.type === "date") {
      warn("A Confluence mention, status, emoji, or date was kept as text.");
      return markdownText(str(attrs.text) || str(attrs.shortName) || str(attrs.timestamp) || `[${node.type}]`);
    }
    if (node.type === "inlineCard" || node.type === "blockCard") {
      return safeLink(str(attrs.title) || str(attrs.url) || "[Card]", str(attrs.url), warn);
    }
    if (node.type !== "text") {
      warn("An unsupported Confluence inline node was represented as a placeholder.");
      return "[Unsupported inline content]";
    }
    const marks = items(node.marks).map(object);
    const known = new Set(["strong", "em", "strike", "code", "link"]);
    if (marks.some(mark => !known.has(str(mark.type)))) warn("Unsupported Confluence inline styling was flattened.");
    const rendered = styles(str(node.text), {
      bold: marks.some(mark => mark.type === "strong"),
      italic: marks.some(mark => mark.type === "em"),
      strike: marks.some(mark => mark.type === "strike"),
      code: marks.some(mark => mark.type === "code"),
    });
    const link = marks.find(mark => mark.type === "link");
    return link ? safeLink(rendered, str(object(link.attrs).href), warn, true) : rendered;
  }

  function blocks(raw: unknown): string {
    const node = object(raw);
    const children = items(node.content);
    const attrs = object(node.attrs);
    switch (node.type) {
      case "text":
      case "hardBreak":
      case "inlineCard":
      case "blockCard":
        return inline(node);
      case "paragraph":
        return children.map(inline).join("");
      case "heading": {
        const level = Number(attrs.level);
        if (!Number.isInteger(level) || level < 1 || level > 6) invalid("Confluence heading levels must be between 1 and 6.");
        return `${"#".repeat(level)} ${children.map(inline).join("")}`;
      }
      case "rule":
        return "---";
      case "blockquote":
        return children.map(blocks).join("\n\n").split("\n").map(line => `> ${line}`).join("\n");
      case "codeBlock":
        return renderFencedCodeBlock(children.map(child => str(object(child).text)).join(""), str(attrs.language)).join("\n");
      case "bulletList":
      case "orderedList":
      case "taskList": {
        const order = typeof attrs.order === "number" && Number.isInteger(attrs.order) && attrs.order >= 1 && attrs.order <= 999_000 ? attrs.order : 1;
        return children.map((rawItem, index) => {
          const item = object(rawItem);
          const marker = node.type === "orderedList" ? `${order + index}.` :
            node.type === "taskList" ? (object(item.attrs).state === "DONE" ? "- [x]" : "- [ ]") : "-";
          const indent = " ".repeat(node.type === "taskList" ? 2 : marker.length + 1);
          const itemChildren = items(item.content);
          const content = node.type === "taskList" ? itemChildren.map(inline).join("") :
            itemChildren.map(blocks).join("\n\n");
          return `${marker} ${content.replace(/\n(?!$)/g, "\n" + indent)}`;
        }).join("\n");
      }
      case "table": {
        const rows = children.map(row => items(object(row).content).map(cell => {
          const data = object(cell);
          const cellAttrs = object(data.attrs);
          return { text: items(data.content).map(blocks).join("\n"), columns: Number(cellAttrs.colspan ?? 1), rows: Number(cellAttrs.rowspan ?? 1) };
        }));
        if (items(object(children[0]).content).some(cell => object(cell).type !== "tableHeader")) {
          warn("Markdown uses the first row of converted tables as their header.");
        }
        return tableMarkdown(rows, warn);
      }
      case "panel":
      case "expand":
      case "nestedExpand":
        warn("A Confluence panel or expandable section was flattened.");
        return [escapeMarkdownPlainText(str(attrs.title)), ...children.map(blocks)].filter(Boolean).join("\n\n");
      case "mediaSingle":
      case "mediaGroup":
      case "media":
        warn("An embedded Confluence asset needs a separately uploaded file.");
        return `[Embedded asset${attrs.alt ? ` — ${escapeMarkdownPlainText(str(attrs.alt))}` : ""}]`;
      default: {
        const name = wholeGraphemeSlice(compact(str(node.type)), 0, 60) || "unknown";
        warn(`Unsupported Confluence node '${name}' was flattened.`);
        return [`[Unsupported Confluence block: ${escapeMarkdownPlainText(name)}]`, ...children.map(blocks)].join("\n\n");
      }
    }
  }
  return items(doc.content).map(blocks).filter(Boolean).join("\n\n");
}

function confluenceDoc(raw: unknown, warn: Warn): ConvertedDocument {
  const input = object(raw);
  const sourceId = stableId(input.id ?? input.sourceId, "Confluence page id");
  const localWarn: Warn = message => warn(`${sourceId}: ${message}`);
  const atlasValue = object(object(input.body).atlas_doc_format).value;
  let data: unknown = input.adf ?? (input.type === "doc" ? input : atlasValue);
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { invalid(`Confluence page '${sourceId}' contains invalid ADF JSON.`); }
    validateBoundedInput(data);
  }
  const doc = object(data);
  if (doc.type !== "doc" || !Array.isArray(doc.content)) {
    invalid(`Confluence page '${sourceId}' requires an ADF doc in adf or body.atlas_doc_format.value.`);
  }
  return { sourceId, title: documentTitle(str(input.title), localWarn), markdown: adfMarkdown(doc, localWarn) };
}

export function convertExternalDocuments(
  provider: ExternalDocumentProvider, payload: unknown, options: DocumentConverterOptions = {},
): { documents: ConvertedDocument[]; warnings: string[] } {
  validateBoundedInput(payload);
  if (!EXTERNAL_DOCUMENT_PROVIDERS.includes(provider)) invalid("Unknown document export provider.");
  const warnings = new Set<string>();
  let omitted = false;
  const warn: Warn = message => {
    if (warnings.size < MAX_WARNINGS) warnings.add(message);
    else if (!warnings.has(message)) omitted = true;
  };
  const mappings = linkedPages(options);
  let documents: ConvertedDocument[];
  if (provider === "obsidian" || provider === "notion") {
    documents = markdownExport(provider, payload, mappings, warn);
  } else {
    const raw = object(payload).documents ?? [payload];
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_DOCUMENTS) invalid(`Provide 1–${MAX_DOCUMENTS} source documents.`);
    const convert = provider === "google_docs" ? googleDoc : confluenceDoc;
    documents = raw.map(document => convert(document, warn));
  }
  // The create tool accepts a nonempty string and imports a blank line as an empty body.
  for (const document of documents) {
    if (/^[ \t\r\n]*$/.test(document.markdown)) document.markdown = "\n";
  }
  if (new Set(documents.map(document => document.sourceId)).size !== documents.length) invalid("The export includes duplicate document IDs.");
  if (documents.reduce((sum, document) => sum + document.markdown.length, 0) > MAX_INPUT_CHARS * 2) {
    invalid("Converted Markdown exceeds the total output limit.");
  }
  return { documents, warnings: [...warnings, ...(omitted ? ["Additional conversion warnings were omitted."] : [])] };
}
