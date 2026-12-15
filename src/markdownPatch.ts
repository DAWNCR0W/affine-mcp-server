import { createHash } from "node:crypto";
import * as Y from "yjs";
import { parseMarkdownToOperations } from "./markdown/parse.js";
import { renderBlocksToMarkdown } from "./markdown/render.js";
import { normalizeLinkedPageReferenceDeltas, richTextValueToDeltas } from "./markdown/richText.js";
import { hasUnsafeMarkdownLinkScheme } from "./markdown/safety.js";
import type { MarkdownOperation, TextDelta } from "./markdown/types.js";
import { ToolFailure } from "./util/mcp.js";
import { wholeGraphemeSlice } from "./util/unicode.js";

export type MarkdownBlockEdit = { blockId: string; markdown: string };
export type MarkdownSection = { headingBlockId: string; markdown: string };
type PatchRequest = { edits: MarkdownBlockEdit[] } | { section: MarkdownSection };
export const MAX_PATCH_BLOCKS = 40;
export const MAX_PATCH_CHARS = 60_000;
const MAX_DIFF_CHARS = 800;
const SIMPLE_ATTRIBUTES = new Set(["bold", "italic", "strike", "code"]);

type BlockState = {
  id: string;
  flavour: string;
  type: string | null;
  checked: boolean | null;
  language: string | null;
  deltas: TextDelta[];
};

type NativeTarget = {
  block: Y.Map<unknown>;
  parent: Y.Map<unknown>;
};

export type MarkdownPatchChange = {
  blockId: string;
  kind: string;
  before: string;
  after: string;
  changed: boolean;
  hash: string;
};
type PlannedWrite = { block: Y.Map<unknown>; state: BlockState; textChanged: boolean };
export type MarkdownPatchPlan = { changes: MarkdownPatchChange[]; writes: PlannedWrite[]; warnings: string[] };

function childIds(block: Y.Map<unknown>): string[] {
  const children = block.get("sys:children");
  if (!(children instanceof Y.Array)) return [];
  return children.toArray().flat().filter((child): child is string => typeof child === "string");
}

function patchTargets(doc: Y.Doc): Map<string, NativeTarget> {
  const blocks = doc.getMap("blocks");
  const roots = [...blocks.values()].filter((block): block is Y.Map<unknown> =>
    block instanceof Y.Map && block.get("sys:flavour") === "affine:page",
  );
  if (roots.length !== 1) throw new ToolFailure("Patching requires one native document page.", "invalid_patch");

  // Count references from all native blocks, even those the patch tool never
  // edits. A second owner makes the target and its subtree unsafe to change.
  const referenceCounts = new Map<string, number>();
  for (const block of blocks.values()) {
    if (!(block instanceof Y.Map)) continue;
    const children = block.get("sys:children");
    const references = Array.isArray(children) ? children.flat() : childIds(block);
    for (const id of references) {
      if (typeof id === "string") referenceCounts.set(id, (referenceCounts.get(id) ?? 0) + 1);
    }
  }

  const visited = new Set<unknown>();
  const targets = new Map<string, NativeTarget>();
  // Only page notes and nested lists have supported patch semantics. Database
  // rows, callouts, and canvas text have other structures to update atomically.
  const stack: Array<{ parent: Y.Map<unknown>; edge: "notes" | "content" }> = [
    { parent: roots[0]!, edge: "notes" },
  ];
  while (stack.length > 0) {
    const { parent, edge } = stack.pop()!;
    if (visited.has(parent)) continue;
    visited.add(parent);
    for (const id of childIds(parent)) {
      if (referenceCounts.get(id) !== 1) continue;
      const block = blocks.get(id);
      if (!(block instanceof Y.Map)) continue;
      const flavour = block.get("sys:flavour");
      if (edge === "notes") {
        if (flavour === "affine:note") stack.push({ parent: block, edge: "content" });
      } else {
        targets.set(id, { block, parent });
        if (flavour === "affine:list") stack.push({ parent: block, edge: "content" });
      }
    }
  }
  return targets;
}

function storedType(block: Y.Map<unknown>): string | null {
  const type = block.get("prop:type");
  if (typeof type === "string") return type;
  return block.get("sys:flavour") === "affine:paragraph" ? "text" : null;
}

function headingLevel(block: Y.Map<unknown> | undefined): number | null {
  if (block?.get("sys:flavour") !== "affine:paragraph") return null;
  const type = storedType(block);
  return type && /^h[1-6]$/.test(type) ? Number(type[1]) : null;
}

function isSupportedTextBlock(block: Y.Map<unknown>): boolean {
  const flavour = block.get("sys:flavour");
  const type = storedType(block);
  if (flavour === "affine:paragraph") return type === "text" || type === "quote" || headingLevel(block) !== null;
  if (flavour === "affine:list") return type === "bulleted" || type === "numbered" || type === "todo";
  return flavour === "affine:code";
}

function canonicalDeltas(deltas: TextDelta[]): TextDelta[] {
  let normalized: TextDelta[];
  try {
    normalized = normalizeLinkedPageReferenceDeltas(deltas);
  } catch {
    throw new ToolFailure("This rich text uses a malformed native page reference.", "unsupported_patch");
  }
  const result: TextDelta[] = [];
  for (const { insert, attributes } of normalized) {
    if (!insert) continue;
    const ordered = attributes ? Object.fromEntries(Object.entries(attributes).sort(([left], [right]) => left.localeCompare(right))) : {};
    for (const [key, value] of Object.entries(ordered)) {
      if (SIMPLE_ATTRIBUTES.has(key) && value === true) continue;
      if (key === "link" && typeof value === "string" && value && !hasUnsafeMarkdownLinkScheme(value)) continue;
      if (key === "latex" && typeof value === "string") continue;
      if (key === "reference" && value && typeof value === "object" &&
          Object.keys(value).length === 2 && "type" in value && value.type === "LinkedPage" &&
          "pageId" in value && typeof value.pageId === "string") {
        ordered[key] = { type: "LinkedPage", pageId: value.pageId };
        continue;
      }
      throw new ToolFailure("This rich text uses an attribute that cannot be safely preserved in a Markdown patch.", "unsupported_patch");
    }
    const last = result.at(-1);
    const attrs = Object.keys(ordered).length ? ordered : undefined;
    if (last && JSON.stringify(last.attributes) === JSON.stringify(attrs)) last.insert += insert;
    else result.push(attrs ? { insert, attributes: attrs } : { insert });
  }
  return result;
}

function readBlockState(id: string, block: Y.Map<unknown>): BlockState {
  const flavour = String(block.get("sys:flavour"));
  if (!isSupportedTextBlock(block)) {
    throw new ToolFailure(`Block '${id}' is not a supported native Markdown text block.`, "unsupported_patch");
  }
  const raw = block.get("prop:text");
  if (raw !== undefined && typeof raw !== "string" &&
      (!(raw instanceof Y.Text) || raw.toDelta().some((delta: { insert: unknown }) => typeof delta.insert !== "string"))) {
    throw new ToolFailure(`Block '${id}' uses a rich-text storage format that cannot be patched safely.`, "unsupported_patch");
  }
  const type = storedType(block);
  const language = block.get("prop:language");
  return {
    id,
    flavour,
    type,
    checked: flavour === "affine:list" && type === "todo" ? block.get("prop:checked") === true : null,
    language: flavour === "affine:code" && typeof language === "string" && language !== "" ? language : null,
    deltas: canonicalDeltas(richTextValueToDeltas(raw) ?? []),
  };
}

function stateHash(state: BlockState): string {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

function parsePatch(markdown: string): MarkdownOperation[] {
  const { operations, warnings, lossy } = parseMarkdownToOperations(markdown, { preserveStandaloneLinks: true });
  if (lossy) throw new ToolFailure(`Markdown patch would lose content. ${warnings.join(" ")}`, "unsupported_patch");
  return operations;
}

function nextBlockState(state: BlockState, operation: MarkdownOperation): BlockState {
  const matches = (state.flavour === "affine:paragraph" && (
    (operation.type === "paragraph" && state.type === "text") ||
    (operation.type === "quote" && state.type === "quote") ||
    (operation.type === "heading" && state.type === `h${operation.level}`)
  )) ||
    (state.flavour === "affine:list" && operation.type === "list" && state.type === operation.style && !operation.children?.length) ||
    (state.flavour === "affine:code" && operation.type === "code" && state.language === (operation.language ?? null));
  if (!matches || !("text" in operation)) {
    throw new ToolFailure(`Block '${state.id}' requires replacement Markdown of the same block kind, level or language, without extra child blocks.`, "unsupported_patch");
  }
  const deltas = "deltas" in operation && operation.deltas
    ? operation.deltas
    : [{ insert: operation.text }];
  return {
    ...state,
    checked: operation.type === "list" && operation.style === "todo" ? operation.checked === true : state.checked,
    deltas: canonicalDeltas(deltas),
  };
}

function markdownPreview(state: BlockState) {
  const rendered = renderBlocksToMarkdown({
    rootBlockIds: [state.id],
    blocksById: new Map([[state.id, {
      id: state.id, flavour: state.flavour, type: state.type, checked: state.checked, language: state.language,
      text: state.deltas.map(delta => delta.insert).join(""), textDeltas: state.deltas,
      parentId: null, childIds: [], url: null, sourceId: null, caption: null, tableData: null,
    }]]),
  }).markdown;
  const truncated = rendered.length > MAX_DIFF_CHARS;
  const text = truncated ? wholeGraphemeSlice(rendered, 0, MAX_DIFF_CHARS - 1) + "…" : rendered;
  return { text, truncated };
}

function sectionEdits(section: MarkdownSection, targets: Map<string, NativeTarget>): { id: string; operation: MarkdownOperation }[] {
  const target = targets.get(section.headingBlockId);
  const level = headingLevel(target?.block);
  if (!target || level === null || target.parent.get("sys:flavour") !== "affine:note") {
    throw new ToolFailure("Select a heading block directly under a document note.", "invalid_patch");
  }
  const siblings = childIds(target.parent);
  const sectionIds: string[] = [];
  for (const id of siblings.slice(siblings.indexOf(section.headingBlockId) + 1)) {
    const sibling = targets.get(id);
    if (!sibling) throw new ToolFailure("The section has ambiguous or missing native blocks.", "unsupported_patch");
    const siblingLevel = headingLevel(sibling.block);
    if (siblingLevel !== null && siblingLevel <= level) break;
    if (isSupportedTextBlock(sibling.block)) sectionIds.push(id);
  }
  const operations = parsePatch(section.markdown);
  if (sectionIds.length < 1 || sectionIds.length > MAX_PATCH_BLOCKS || operations.length !== sectionIds.length) {
    throw new ToolFailure(`Provide one Markdown block for each editable section block (${sectionIds.length}, maximum ${MAX_PATCH_BLOCKS}). Native media, tables, and other unsupported blocks stay in place.`, "unsupported_patch");
  }
  return sectionIds.map((id, index) => ({ id, operation: operations[index]! }));
}

export function planMarkdownPatch(doc: Y.Doc, request: PatchRequest): MarkdownPatchPlan {
  const targets = patchTargets(doc);
  const changes: MarkdownPatchChange[] = [];
  const writes: PlannedWrite[] = [];
  const warnings: string[] = [];
  let shortened = false;
  const seen = new Set<string>();
  if ("edits" in request && request.edits.reduce((length, edit) => length + edit.markdown.length, 0) > MAX_PATCH_CHARS) {
    throw new ToolFailure(`Markdown patch text exceeds ${MAX_PATCH_CHARS} characters.`, "invalid_patch");
  }
  const edits = "section" in request ? sectionEdits(request.section, targets) : request.edits.map(edit => {
    const operations = parsePatch(edit.markdown);
    if (operations.length !== 1) throw new ToolFailure(`Block '${edit.blockId}' requires exactly one Markdown block.`, "invalid_patch");
    return { id: edit.blockId, operation: operations[0]! };
  });
  for (const { id, operation } of edits) {
    if (seen.has(id)) throw new ToolFailure(`Duplicate patch block '${id}'.`, "invalid_patch");
    seen.add(id);
    const target = targets.get(id);
    if (!target) throw new ToolFailure(`Block '${id}' is not reachable in a supported part of this document.`, "invalid_patch");
    const previous = readBlockState(id, target.block);
    const next = nextBlockState(previous, operation);
    const hash = stateHash(next);
    const changed = stateHash(previous) !== hash;
    const before = markdownPreview(previous);
    const after = markdownPreview(next);
    shortened ||= before.truncated || after.truncated;
    changes.push({ blockId: id, kind: previous.type ?? previous.flavour, before: before.text, after: after.text, changed, hash });
    if (changed) writes.push({
      block: target.block,
      state: next,
      textChanged: JSON.stringify(previous.deltas) !== JSON.stringify(next.deltas),
    });
  }
  if (shortened) {
    warnings.push("Some Markdown previews were shortened. Hashes cover the complete selected block content.");
  }
  return { changes, writes, warnings };
}

export function writeMarkdownPatch(doc: Y.Doc, plan: MarkdownPatchPlan): void {
  doc.transact(() => {
    for (const { block, state, textChanged } of plan.writes) {
      if (textChanged) {
        const stored = block.get("prop:text");
        const value = stored instanceof Y.Text ? stored : new Y.Text();
        if (stored instanceof Y.Text) value.delete(0, value.length);
        let offset = 0;
        for (const delta of state.deltas) {
          value.insert(offset, delta.insert, delta.attributes ?? {});
          offset += delta.insert.length;
        }
        if (stored !== value) block.set("prop:text", value);
      }
      if (state.checked !== null && block.get("prop:checked") !== state.checked) {
        block.set("prop:checked", state.checked);
      }
    }
  });
}

export function verifyMarkdownBlocks(doc: Y.Doc, checks: { blockId: string; hash: string }[]) {
  const targets = patchTargets(doc);
  return checks.map(check => {
    const block = targets.get(check.blockId)?.block;
    let hash: string | null = null;
    if (block) {
      try {
        hash = stateHash(readBlockState(check.blockId, block));
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
      }
    }
    return { blockId: check.blockId, hash, matches: hash === check.hash };
  });
}
