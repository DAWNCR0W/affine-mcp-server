import type {
  MarkdownRenderResult,
  MarkdownRenderableBlock,
  TextDelta,
  TextDeltaAttributes,
} from "./types.js";
import {
  countDollarSigns,
  escapeMarkdownHtmlCommentValue,
  escapeMarkdownPlainText,
  escapeMarkdownTableCell,
  renderFencedCodeBlock,
  renderMarkdownImage,
  renderMarkdownLink,
  renderMarkdownLinkWithSafeLabel,
} from "./safety.js";
import { blobSourceIdToUrl } from "../urlSafety.js";
import { isInlineEmbedDelta } from "./richText.js";
import { findUnescaped, renderDisplayMath, renderInlineMath } from "./math.js";

type RenderState = {
  blocksById: Map<string, MarkdownRenderableBlock>;
  warnings: string[];
  warningSet: Set<string>;
  unsupportedCount: number;
  unsupportedInlineAttributeCount: number;
  inlineLossSet: Set<string>;
  visited: Set<string>;
};

type Container = "callout" | "quote" | "list";
type RenderChild = [id: string, indent: number, container?: Container];
type RenderChunk = {
  lines: Array<string | RenderChunk>;
  isList: boolean;
  quote?: boolean;
  omitBlank?: boolean;
};

function addWarning(state: RenderState, warning: string): void {
  if (!state.warningSet.has(warning)) {
    state.warningSet.add(warning);
    state.warnings.push(warning);
  }
}

type SupportedInlineAttributes = {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: string | null;
  linkedPage: string | null;
  latex: string | null;
};

type RenderInlineOptions = {
  trim?: boolean;
  tableCell?: boolean;
};

type RenderRunOptions = RenderInlineOptions & {
  escapeDollars: boolean;
  /** First character rendered after this run, which decides inline math delimiters. */
  nextChar?: string;
};

const BOOLEAN_INLINE_ATTRIBUTES = new Set(["bold", "italic", "strike", "code"]);

function recordInlineLoss(
  state: RenderState,
  context: string,
  attribute: string,
  reason: string,
): void {
  const key = `${context}\u0000${attribute}\u0000${reason}`;
  if (state.inlineLossSet.has(key)) {
    return;
  }
  state.inlineLossSet.add(key);
  state.unsupportedCount += 1;
  state.unsupportedInlineAttributeCount += 1;
  addWarning(
    state,
    `${context} used inline attribute '${attribute}' that Markdown export could not preserve (${reason}); text was retained without that attribute.`,
  );
}

function recordMathRespacing(state: RenderState, context: string): void {
  const warning = `${context} has math with '<' or ']' that Markdown export followed with a space so renderers without math support cannot read it as HTML or a link; TeX renders it the same, but re-importing stores the spaced LaTeX.`;
  if (!state.warningSet.has(warning)) {
    state.unsupportedCount += 1;
    addWarning(state, warning);
  }
}

function supportedInlineAttributes(
  attributes: TextDeltaAttributes | undefined,
  context: string,
  state: RenderState,
): SupportedInlineAttributes {
  const supported: SupportedInlineAttributes = {
    bold: false,
    italic: false,
    strike: false,
    code: false,
    link: null,
    linkedPage: null,
    latex: null,
  };
  if (!attributes) {
    return supported;
  }

  for (const [name, value] of Object.entries(attributes)) {
    if (BOOLEAN_INLINE_ATTRIBUTES.has(name)) {
      if (typeof value === "boolean") {
        supported[name as "bold" | "italic" | "strike" | "code"] = value;
      } else {
        recordInlineLoss(state, context, name, "expected a boolean value");
      }
      continue;
    }
    if (name === "link") {
      if (typeof value === "string" && value.length > 0) {
        supported.link = value;
      } else {
        recordInlineLoss(state, context, name, "expected a non-empty string URL");
      }
      continue;
    }
    if (name === "reference") {
      const reference = value as { type?: unknown; pageId?: unknown } | null;
      if (
        reference !== null &&
        typeof reference === "object" &&
        reference.type === "LinkedPage" &&
        typeof reference.pageId === "string" &&
        reference.pageId.length > 0
      ) {
        supported.linkedPage = reference.pageId;
      } else {
        recordInlineLoss(state, context, name, "expected a LinkedPage reference with a page id");
      }
      continue;
    }
    if (name === "latex") {
      if (typeof value === "string") {
        supported.latex = value;
      } else {
        recordInlineLoss(state, context, name, "expected a LaTeX string");
      }
      continue;
    }
    recordInlineLoss(state, context, name, "unsupported attribute name");
  }

  return supported;
}

function trimTextDeltas(deltas: TextDelta[]): TextDelta[] {
  let start = 0, end = deltas.length;
  while (start < end && !isInlineEmbedDelta(deltas[start]) && !deltas[start].insert.trim()) start++;
  while (end > start && !isInlineEmbedDelta(deltas[end - 1]) && !deltas[end - 1].insert.trim()) end--;
  if (start === end) return [];

  // Keep the input immutable. Only the outer runs can need different text.
  const trimmed = deltas.slice(start, end);
  const last = trimmed.length - 1;
  if (!isInlineEmbedDelta(trimmed[0])) {
    trimmed[0] = { ...trimmed[0], insert: trimmed[0].insert.trimStart() };
  }
  if (!isInlineEmbedDelta(trimmed[last])) {
    trimmed[last] = { ...trimmed[last], insert: trimmed[last].insert.trimEnd() };
  }
  return trimmed;
}

function inlineCodeFence(text: string): string {
  let longestRun = 0;
  for (const match of text.matchAll(/`+/g)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  const fence = "`".repeat(longestRun + 1);
  const hasBoundarySpaces = /^\s/.test(text) && /\s$/.test(text) && /\S/.test(text);
  const needsPadding = text.startsWith("`") || text.endsWith("`") || hasBoundarySpaces;
  return `${fence}${needsPadding ? ` ${text} ` : text}${fence}`;
}

function sameSupportedInlineAttributes(
  left: SupportedInlineAttributes,
  right: SupportedInlineAttributes,
): boolean {
  return left.bold === right.bold &&
    left.italic === right.italic &&
    left.strike === right.strike &&
    left.code === right.code &&
    left.link === right.link &&
    left.linkedPage === right.linkedPage &&
    left.latex === right.latex;
}

function applyInlineFormatting(
  rendered: string,
  attributes: SupportedInlineAttributes,
  context: string,
  state: RenderState,
): string {
  let output = rendered;
  if (attributes.bold) output = `**${output}**`;
  if (attributes.italic) output = `*${output}*`;
  if (attributes.strike) output = `~~${output}~~`;
  if (attributes.link) {
    const link = renderMarkdownLinkWithSafeLabel(output, attributes.link);
    if (link === null) {
      recordInlineLoss(state, context, "link", "unsafe URL scheme");
    } else {
      output = link;
    }
  }
  return output;
}

function renderTextDelta(
  insert: string,
  attributes: SupportedInlineAttributes,
  context: string,
  state: RenderState,
  options: RenderRunOptions,
): string {
  if (insert.length === 0) {
    return "";
  }

  if (attributes.linkedPage !== null) {
    const destination = `LinkedPage:${attributes.linkedPage}`;
    const label = escapeMarkdownPlainText(attributes.linkedPage, { escapeDollars: options.escapeDollars });
    const link = renderMarkdownLinkWithSafeLabel(label, destination);
    if (link === null) {
      recordInlineLoss(state, context, "reference", "unsafe URL scheme");
      return "";
    }
    const markerCount = /^[ \u200B]+$/.test(insert)
      ? insert.length
      : 1;
    return link.repeat(markerCount);
  }

  let text = insert;
  if (attributes.latex !== null) {
    const math = renderInlineMath(attributes.latex, options.nextChar);
    if (math !== null) {
      if (math.respaced) {
        recordMathRespacing(state, context);
      }
      // Each inline formula is one embed character; Yjs can coalesce identical neighbours.
      const markerCount = /^[ \u200B]+$/.test(insert)
        ? insert.length
        : 1;
      const delimited = options.tableCell ? math.markdown.replace(/\|/g, "\\|") : math.markdown;
      return applyInlineFormatting(delimited.repeat(markerCount), attributes, context, state);
    }
    recordInlineLoss(state, context, "latex", "the formula cannot be delimited as inline math");
    text = attributes.latex.trim();
    if (text.length === 0) {
      return "";
    }
  }

  const renderAsCode = attributes.code && !/[\r\n\u2028\u2029]/.test(text);
  if (attributes.code && !renderAsCode) {
    recordInlineLoss(
      state,
      context,
      "code",
      "line breaks are unsafe in inline code",
    );
  }
  const hasFormatting =
    attributes.bold ||
    attributes.italic ||
    attributes.strike ||
    renderAsCode ||
    attributes.link !== null;

  let leading = "";
  let trailing = "";
  let content = text;
  if (hasFormatting && !renderAsCode) {
    leading = content.match(/^ */)?.[0] ?? "";
    trailing = content.match(/ *$/)?.[0] ?? "";
    content = content.slice(leading.length, content.length - trailing.length);
    if (!content) {
      return text;
    }
  }

  const escapeOptions = { escapeDollars: options.escapeDollars };
  // The table parser removes the pipe escape before parsing inline code.
  const rendered = renderAsCode
    ? inlineCodeFence(options.tableCell ? content.replace(/\|/g, "\\|") : content)
    : options.tableCell
      ? escapeMarkdownTableCell(content, escapeOptions)
      : escapeMarkdownPlainText(content, escapeOptions);
  return `${leading}${applyInlineFormatting(rendered, attributes, context, state)}${trailing}`;
}

function renderTextDeltas(
  deltas: TextDelta[],
  context: string,
  state: RenderState,
  options: RenderInlineOptions = {},
): string {
  const renderable = options.trim === false ? deltas : trimTextDeltas(deltas);
  const runs: Array<{ insert: string; attributes: SupportedInlineAttributes }> = [];
  for (const delta of renderable) {
    const attributes = supportedInlineAttributes(delta.attributes, context, state);
    const previous = runs[runs.length - 1];
    if (previous && sameSupportedInlineAttributes(previous.attributes, attributes)) {
      previous.insert += delta.insert;
    } else {
      runs.push({ insert: delta.insert, attributes });
    }
  }

  // Math scanning can pair dollars across code and link syntax, so count those dollars too.
  const dollarCount = runs.reduce((count, run) => {
    if (run.attributes.linkedPage !== null) {
      // The page ID appears in both the label and destination.
      return count + 2 * countDollarSigns(run.attributes.linkedPage);
    }
    return count + (run.attributes.latex !== null ? 2 : countDollarSigns(run.insert)) +
      countDollarSigns(run.attributes.link ?? "");
  }, 0);
  const runOptions: RenderRunOptions = { ...options, escapeDollars: dollarCount >= 2 };
  const outputs = runs.map(run => renderTextDelta(run.insert, run.attributes, context, state, runOptions));

  // A digit right after `$x$` stops the `$` from closing, so re-delimit that math.
  let nextChar = "";
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    if (runs[index].attributes.latex !== null && /\d/.test(nextChar)) {
      outputs[index] = renderTextDelta(runs[index].insert, runs[index].attributes, context, state, {
        ...runOptions,
        nextChar,
      });
    }
    nextChar = outputs[index].charAt(0) || nextChar;
  }
  return outputs.join("");
}

function formatQuote(text: string): string[] {
  const lines = text.split("\n");
  return lines.map(line => `> ${line}`);
}

function renderTable(
  tableData: string[][],
  tableCellDeltas: TextDelta[][][] | null | undefined,
  blockId: string,
  state: RenderState,
): string[] {
  if (tableData.length === 0) {
    return ["| |", "| --- |"];
  }

  const columns = tableData.reduce((max, row) => Math.max(max, row.length), 0);
  if (columns === 0) {
    return ["| |", "| --- |"];
  }

  const normalized = tableData.map(row => {
    const copy = [...row];
    while (copy.length < columns) {
      copy.push("");
    }
    return copy;
  });

  const renderCell = (value: string, rowIndex: number, columnIndex: number): string => {
    const deltas = tableCellDeltas?.[rowIndex]?.[columnIndex];
    return deltas && deltas.length > 0
      ? renderTextDeltas(
        deltas,
        `Table block '${blockId}' cell ${rowIndex + 1}:${columnIndex + 1}`,
        state,
        { trim: false, tableCell: true },
      )
      : escapeMarkdownTableCell(value);
  };

  const header = normalized[0].map((cell, columnIndex) => renderCell(cell, 0, columnIndex));
  const separator = new Array(columns).fill("---");
  const body = normalized
    .slice(1)
    .map((row, rowIndex) =>
      `| ${row.map((cell, columnIndex) => renderCell(cell ?? "", rowIndex + 1, columnIndex)).join(" | ")} |`
    );

  return [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...body,
  ];
}

function childList(block: MarkdownRenderableBlock): string[] {
  return Array.isArray(block.childIds) ? block.childIds : [];
}

function* renderBlock(
  blockId: string,
  listIndent: number,
  state: RenderState,
  container?: Container,
): Generator<RenderChild, RenderChunk, RenderChunk> {
  if (state.visited.has(blockId)) {
    return { lines: [], isList: false };
  }
  state.visited.add(blockId);

  const block = state.blocksById.get(blockId);
  if (!block) {
    state.unsupportedCount += 1;
    addWarning(state, `Missing block '${blockId}' while exporting markdown.`);
    return { lines: [], isList: false };
  }

  const rawText = (block.text ?? "").trim();
  const text = block.textDeltas && block.textDeltas.length > 0
    ? renderTextDeltas(block.textDeltas, `Block '${blockId}'`, state)
    : escapeMarkdownPlainText(rawText);
  const flavour = block.flavour ?? "";
  const type = block.type ?? "";
  const children = childList(block);

  switch (flavour) {
    case "affine:paragraph": {
      let lines: RenderChunk["lines"] = [];

      if (/^h[1-6]$/.test(type)) {
        const level = Number(type.slice(1));
        lines = [`${"#".repeat(level)} ${text}`.trimEnd()];
      } else if (type === "quote") {
        lines = formatQuote(text);
      } else {
        if (container !== "callout" && text.split(/\r\n|\r|\n/).some(line =>
          /^ {0,3}\$\$/.test(line) &&
          findUnescaped(line, "$$", line.indexOf("$$") + 2) === line.trimEnd().length - 2)) {
          state.unsupportedCount += 1;
          addWarning(state, `Block '${blockId}' has inline math on a line that Markdown re-import reads as a display math block.`);
        }
        lines = [text];
      }

      const childContainer = container === "callout" || type !== "quote" ? container : "quote";
      for (const childId of children) {
        const child = yield [childId, listIndent, childContainer];
        if (child.lines.length > 0) {
          lines.push(child);
        }
      }

      return { lines: lines.filter(line => line !== ""), isList: false, omitBlank: true };
    }

    case "affine:list": {
      const indent = " ".repeat(Math.max(0, listIndent));
      const style = type === "numbered" ? "numbered" : type === "todo" ? "todo" : "bulleted";
      const marker =
        style === "numbered"
          ? "1."
          : style === "todo"
            ? block.checked
              ? "- [x]"
              : "- [ ]"
            : "-";
      // CommonMark content starts after "1. " for ordered lists and "- "
      // for bullet/task lists. Accumulate columns, not a fixed two per level.
      const contentIndent = listIndent + (style === "numbered" ? 3 : 2);
      const [firstLine, ...continuationLines] = text.split(/\r\n|\r|\n/);
      const lines: RenderChunk["lines"] = [
        `${indent}${marker}${firstLine ? ` ${firstLine}` : ""}`,
        ...continuationLines.map(line => `${" ".repeat(contentIndent)}${line}`),
      ];

      for (const childId of children) {
        const child = state.blocksById.get(childId);
        const nextIndent = child?.flavour === "affine:list" ? contentIndent : listIndent;
        const rendered = yield [childId, nextIndent, container === "callout" ? container : "list"];
        if (rendered.lines.length > 0) {
          lines.push(rendered);
        }
      }

      return { lines, isList: true };
    }

    case "affine:code": {
      return {
        lines: renderFencedCodeBlock(block.text ?? "", block.language),
        isList: false,
      };
    }

    case "affine:divider":
      return { lines: ["---"], isList: false };

    case "affine:latex": {
      const latex = (block.latex ?? "").trim();
      if (!latex) {
        state.unsupportedCount += 1;
        addWarning(state, `LaTeX block '${blockId}' was empty and was skipped.`);
        return { lines: [], isList: false };
      }
      const math = renderDisplayMath(latex);
      if (math === null) {
        state.unsupportedCount += 1;
        addWarning(state, `LaTeX block '${blockId}' has a line ending in '$$' and was exported as a latex code block.`);
        return { lines: renderFencedCodeBlock(latex, "latex"), isList: false };
      }
      if (math.respaced) {
        recordMathRespacing(state, `LaTeX block '${blockId}'`);
      }
      if (container) {
        state.unsupportedCount += 1;
        const consequence = container === "quote"
          ? "moves it to the document root."
          : container === "list"
            ? "cannot preserve it as a nested display math block."
            : "converts it to inline math.";
        addWarning(state, `LaTeX block '${blockId}' is inside a ${container} and Markdown re-import ${consequence}`);
      }
      return { lines: math.markdown, isList: false };
    }

    case "affine:bookmark":
    case "affine:embed-youtube":
    case "affine:embed-github":
    case "affine:embed-figma":
    case "affine:embed-loom":
    case "affine:embed-iframe": {
      const url = (block.url ?? "").trim();
      if (!url) {
        state.unsupportedCount += 1;
        addWarning(state, `Bookmark/embed block '${blockId}' had no URL and was skipped.`);
        return { lines: [], isList: false };
      }
      const label = (block.caption ?? "").trim() || rawText || url;
      const markdownLink = renderMarkdownLink(label, url);
      if (markdownLink === null) {
        state.unsupportedCount += 1;
        addWarning(state, `Bookmark/embed block '${blockId}' used an unsafe URL scheme and was exported as plain text.`);
        return { lines: [escapeMarkdownPlainText(label)], isList: false };
      }
      return { lines: [markdownLink], isList: false };
    }

    case "affine:image": {
      const source = block.sourceId ?? "";
      if (!source.trim()) {
        state.unsupportedCount += 1;
        addWarning(state, `Image block '${blockId}' had no sourceId and was skipped.`);
        return { lines: [], isList: false };
      }
      const alt = block.caption ?? "";
      let sourceUrl: string;
      try {
        sourceUrl = blobSourceIdToUrl(source);
      } catch {
        state.unsupportedCount += 1;
        addWarning(state, `Image block '${blockId}' had an invalid sourceId and was skipped.`);
        return { lines: [], isList: false };
      }
      const markdownImage = renderMarkdownImage(alt, sourceUrl);
      if (markdownImage === null) {
        state.unsupportedCount += 1;
        addWarning(state, `Image block '${blockId}' had an unsafe source URL and was skipped.`);
        return { lines: [], isList: false };
      }
      // The exported reference alone cannot restore the native image in a new document.
      state.unsupportedCount += 1;
      if (container) {
        addWarning(state, `Image block '${blockId}' is inside a ${container} and cannot be restored as a native image through Markdown.`);
      } else {
        addWarning(state, "Markdown exports image references without embedding their files. Re-import can restore native images from the current document or a template source in the same workspace. Fresh imports use bookmarks.");
      }
      return { lines: [markdownImage], isList: false };
    }

    case "affine:attachment": {
      const source = block.sourceId ?? "";
      if (!source.trim()) {
        state.unsupportedCount += 1;
        addWarning(state, `Attachment block '${blockId}' had no sourceId and was skipped.`);
        return { lines: [], isList: false };
      }
      let sourceUrl: string;
      try {
        sourceUrl = blobSourceIdToUrl(source);
      } catch {
        state.unsupportedCount += 1;
        addWarning(state, `Attachment block '${blockId}' had an invalid sourceId and was skipped.`);
        return { lines: [], isList: false };
      }
      const label = (block.name ?? "").trim() || (block.caption ?? "").trim() || "attachment";
      const markdownLink = renderMarkdownLink(label, sourceUrl);
      if (markdownLink === null) {
        state.unsupportedCount += 1;
        addWarning(state, `Attachment block '${blockId}' had an unsafe source URL and was skipped.`);
        return { lines: [], isList: false };
      }
      state.unsupportedCount += 1;
      addWarning(state, `Attachment block '${blockId}' was exported as a link. Markdown re-import cannot restore the attachment block or its metadata.`);
      return { lines: [markdownLink], isList: false };
    }

    case "affine:table": {
      if (!block.tableData || block.tableData.length === 0) {
        state.unsupportedCount += 1;
        addWarning(state, `Table block '${blockId}' had no readable cell data.`);
        return { lines: ["| |", "| --- |"], isList: false };
      }
      return {
        lines: renderTable(block.tableData, block.tableCellDeltas, blockId, state),
        isList: false,
      };
    }

    case "affine:callout":
    case "affine:note":
    case "affine:page":
    case "affine:surface": {
      const quote = flavour === "affine:callout";
      const lines: RenderChunk["lines"] = [];
      for (const childId of children) {
        const child = yield [childId, listIndent, quote ? "callout" : container];
        if (child.lines.length === 0) continue;
        if (lines.length > 0 && !child.isList) lines.push("");
        lines.push(child);
      }
      if (quote) {
        if (!lines.length && text) lines.push(text);
        lines.unshift("[!NOTE]");
      }
      return { lines, isList: false, quote };
    }

    default: {
      state.unsupportedCount += 1;
      addWarning(state, `Unsupported AFFiNE block flavour '${flavour || "unknown"}' was exported as a comment placeholder.`);
      const safeFlavour = escapeMarkdownHtmlCommentValue(flavour || "unknown");
      const safeBlockId = escapeMarkdownHtmlCommentValue(blockId);
      return {
        lines: [`<!-- unsupported: flavour=${safeFlavour} blockId=${safeBlockId} -->`],
        isList: false,
      };
    }
  }
}

// Resume a parent only after its child has been rendered. This preserves
// traversal and warning order without consuming one JS stack frame per block.
function renderTree(root: string, state: RenderState): RenderChunk {
  const stack = [renderBlock(root, 0, state)];
  let result: RenderChunk = { lines: [], isList: false };
  while (stack.length) {
    const next = stack[stack.length - 1]!.next(result);
    if (next.done) {
      result = next.value;
      stack.pop();
    } else {
      const [id, indent, container] = next.value;
      stack.push(renderBlock(id, indent, state, container));
    }
  }
  return result;
}

// Flatten each line once. Copying all descendant lines into every ancestor
// grows quadratically, and spreading a wide subtree can exceed the argument limit.
function appendLines(root: RenderChunk, output: string[]) {
  const pending = [{ chunk: root, index: 0, prefix: "", omitBlank: false }];
  while (pending.length) {
    const frame = pending[pending.length - 1]!;
    if (frame.index === 0) {
      if (frame.chunk.quote) {
        frame.prefix += "> ";
        frame.omitBlank = false;
      }
      if (frame.chunk.omitBlank) frame.omitBlank = true;
    }
    if (frame.index >= frame.chunk.lines.length) {
      pending.pop();
      continue;
    }
    const line = frame.chunk.lines[frame.index++]!;
    if (typeof line !== "string") {
      pending.push({ chunk: line, index: 0, prefix: frame.prefix, omitBlank: frame.omitBlank });
    } else if (line) {
      output.push(frame.prefix + line);
    } else if (!frame.omitBlank) {
      output.push(frame.prefix.slice(0, -1));
    }
  }
}

export function renderBlocksToMarkdown(input: {
  rootBlockIds: string[];
  blocksById: Map<string, MarkdownRenderableBlock>;
}): MarkdownRenderResult {
  const state: RenderState = {
    blocksById: input.blocksById,
    warnings: [],
    warningSet: new Set<string>(),
    unsupportedCount: 0,
    unsupportedInlineAttributeCount: 0,
    inlineLossSet: new Set<string>(),
    visited: new Set<string>(),
  };

  const lines: string[] = [];
  let previousList = false;
  for (const rootId of input.rootBlockIds) {
    const chunk = renderTree(rootId, state);
    if (!chunk.lines.length) continue;
    if (lines.length && !(previousList && chunk.isList)) lines.push("");
    appendLines(chunk, lines);
    previousList = chunk.isList;
  }

  return {
    markdown: lines.join("\n").trimEnd(),
    warnings: state.warnings,
    lossy: state.unsupportedCount > 0,
    stats: {
      blockCount: state.visited.size,
      unsupportedCount: state.unsupportedCount,
      unsupportedInlineAttributeCount: state.unsupportedInlineAttributeCount,
    },
  };
}
