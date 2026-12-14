import {
  WRITE_RESPONSE_TOOLS, writeResponse, validateReadSelection, selectReadBlocks, readBlockView,
  selectMarkdown, displayCell, hasReferences, matchesDatabaseFilter, compareValue,
  type ReadOptions, type MarkdownReadOptions, type DatabaseWhere, type DatabaseSort,
} from "../util/responseViews.js";
import { applyReadableDocumentUpdate, captureDocUpdate, type DocUpdateCapture } from "../util/docUpdate.js";
import { isDeepStrictEqual } from "node:util";

import { registerDiagramTools } from "./diagrams.js";
import { deleteNativeMindmap, registerMindmapTools } from "./mindmap.js";
import { normalizeBlobKey } from "./blobStorage.js";
import { z } from "zod/v3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import { GraphQLClient } from "../graphqlClient.js";
import { receipt, text, toolError, ToolFailure } from "../util/mcp.js";
import { markWriteNotApplied } from "../util/writeOutcome.js";
import {
  type DocumentMoveOutcome,
  type DocumentCreationErrorInput,
  DocumentCreationError,
  executeSafeDocumentMove,
  handleMarkdownOperationFailure,
  isDocumentCreationError,
  toDocumentCreationResult,
  toDocumentMoveResult,
} from "../util/mutationSafety.js";
import {
  blobSourceIdToUrl,
  isSafeBlobSourceIdInput,
  isSafeIframeUrlInput,
  isSafeUrlInput,
  normalizeUrlBearingBlockFields,
} from "../urlSafety.js";
import {
  BoundedOffset,
  BoundedPageSize,
  BoundedSearchLimit,
  BoundedTreeDepth,
  requireMatchingConfirmation,
} from "../util/inputSchemas.js";
import { secureAffineId, secureRandomInt31 } from "../util/random.js";
import { currentDocumentRevision, staleDocumentRevision } from "../toolCoordination.js";
import { documentMutationRevision, documentRevision, isDocumentRegistered, matchesLegacyDocumentRevision } from "../util/documentRevision.js";
import { activeDocumentMutation } from "../util/documentMutation.js";
import { unicodeLiteralPattern } from "../workspaceSearch.js";
import { ensureDocumentCreator, fetchCurrentUserId, readDocumentCreator } from "../util/docCreator.js";
import {
  assertSyncWritable,
  wsUrlFromGraphQLEndpoint,
  connectWorkspaceSocket,
  isTransientWorkspaceMetadataError,
  joinWorkspace,
  loadDoc,
  pushDocUpdate,
  pushPageDocUpdate,
  usesWorkspaceLifecycle,
  listWorkspaceLifecycleDocs,
  deleteDoc as wsDeleteDoc,
  type WorkspaceSocket,
} from "../ws.js";
import {
  createLifecycleDocument,
  deleteLifecycleDocument,
  setLifecycleDocumentTrashState,
  snapshotContainsInitialDocumentUpdate,
} from "../lifecycle.js";
import * as Y from "yjs";
import { parseMarkdownToOperations } from "../markdown/parse.js";
import { renderBlocksToMarkdown } from "../markdown/render.js";
import { implicitDatabaseViewColumnWidth, registerDatabaseMutationTools } from "./databaseMutation.js";
import { addBatch, compactSurfaceElement, isValidSurfaceIndex, type BatchItem } from "./surfaceBatch.js";
import { registerDatabaseSyncTools, type DatabaseCsvExportInput, type DatabaseSyncInput } from "./databaseSync.js";
import { formatDatabaseCsv, MAX_DATABASE_SYNC_COLUMNS, MAX_DATABASE_SYNC_ROWS, parseDatabaseCsv, unescapeDatabaseCsvText } from "../databaseSyncCsv.js";
import { normalizeDatabaseNumericKey, normalizeDatabaseSyncValue } from "../databaseSyncValues.js";
import { applyBlockTextEdit, type BlockTextEdit } from "./editBlockText.js";
import {
  AFFINE_LINKED_PAGE_REFERENCE_NODE,
  normalizeLinkedPageReferenceDeltas,
  richTextValueToDeltas,
  richTextValueToString,
} from "../markdown/richText.js";
import { buildMarkdownFrontmatter } from "../markdown/safety.js";
import { registerTableMutationTools, writableTableLayout, MAX_TABLE_ROWS, MAX_TABLE_COLUMNS, MAX_TABLE_CELLS } from "./tableMutation.js";
import type { MarkdownOperation, MarkdownRenderableBlock, TextDelta } from "../markdown/types.js";
import { addOrganizeLinkToFolder, generateFractionalIndexingKeyBetween } from "./organize.js";
import { ALL_TOOLS } from "../toolSurface.js";
import {
  type Bound,
  DEFAULT_NOTE_XYWH,
  DEFAULT_STACK_GAP_HORIZONTAL,
  DEFAULT_STACK_GAP_VERTICAL,
  SIDE_TO_NORMALIZED_POSITION,
  encloseBounds,
  estimateConnectorLabelXYWH,
  estimateNoteHeightForMarkdown,
  formatXywhString,
  parseXywhString,
  pickConnectorSides,
  pickFurthestInDirection,
  resolveImageUpdateGeometry,
  resolvePageImageSize,
  resolveSurfaceImageSize,
  sortByFractionalIndex,
  stackRelativeTo,
} from "../edgeless/layout.js";

export type DocumentMoveToolContext = {
  workspaceId: string;
  docId: string;
  toParentDocId: string;
  fromParentDocId: string | null;
};

type ListDocsVariables = {
  workspaceId: string;
  first?: number;
  offset?: number;
  after?: string;
};

type ListDocsResponse = {
  workspace: any;
};

export type WorkspaceListDocMetadata = {
  id: string;
  title: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  tags: string[];
  inTrash: boolean;
};

function normalizeWorkspacePageTimestamp(value: unknown): number | null {
  return typeof value === "number" && Math.abs(value) <= 8_640_000_000_000_000
    ? value
    : null;
}

export type WorkspaceListDocsConnection = {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  edges: Array<{ cursor: string; node: Record<string, unknown> }>;
};

const MAX_WORKSPACE_LIST_DOCS_PAGE_SIZE = 200;
const DEFAULT_WORKSPACE_LIST_DOCS_PAGE_SIZE = 50;
const MAX_WORKSPACE_LIST_DOCS_OFFSET = 1_000_000;
const MAX_WORKSPACE_TREE_NODES = 10_000;
const WORKSPACE_LIST_DOCS_CURSOR_PREFIX = "affine-mcp:list-docs:v1:";
const WORKSPACE_LIST_DOCS_PERMISSION_DENIED_MESSAGE =
  /(?:^|:\s*)You do not have permission to access Space \S+\.?(?:\s|$)/i;

const LIST_DOCS_QUERY = `query ListDocs($workspaceId: String!, $first: Int, $offset: Int, $after: String){ workspace(id:$workspaceId){ docs(pagination:{first:$first, offset:$offset, after:$after}){ totalCount pageInfo{ hasNextPage endCursor } edges{ cursor node{ id workspaceId title summary public defaultRole createdAt updatedAt } } } } }`;
const LIST_DOCS_WITHOUT_PUBLIC_QUERY = `query ListDocsWithoutPublic($workspaceId: String!, $first: Int, $offset: Int, $after: String){ workspace(id:$workspaceId){ docs(pagination:{first:$first, offset:$offset, after:$after}){ totalCount pageInfo{ hasNextPage endCursor } edges{ cursor node{ id workspaceId title summary defaultRole createdAt updatedAt } } } } }`;

/** True only for a workspace/space authorization denial, not a generic GraphQL failure. */
export function isWorkspaceListDocsPermissionDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return WORKSPACE_LIST_DOCS_PERMISSION_DENIED_MESSAGE.test(message);
}

function workspaceListDocsCursor(workspaceId: string, index: number): string {
  return Buffer.from(`${WORKSPACE_LIST_DOCS_CURSOR_PREFIX}${workspaceId}:${index}`, "utf8").toString("base64url");
}

function workspaceListDocsCursorIndex(workspaceId: string, cursor: string): number | null {
  if (cursor.length > 2048) return null;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const prefix = `${WORKSPACE_LIST_DOCS_CURSOR_PREFIX}${workspaceId}:`;
    if (!decoded.startsWith(prefix)) return null;
    const index = Number(decoded.slice(prefix.length));
    return Number.isSafeInteger(index) && index >= 0 ? index : null;
  } catch {
    return null;
  }
}

function boundedWorkspaceListDocsNumber(value: number | undefined, fallback: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(0, Math.trunc(value as number)), maximum);
}

/** Build a bounded Relay-like connection from already-authorized workspace metadata. */
export function buildWorkspaceListDocsFallbackConnection(
  workspaceId: string,
  pages: WorkspaceListDocMetadata[],
  variables: Pick<ListDocsVariables, "first" | "offset" | "after">,
  excludedDocIds?: ReadonlySet<string>,
): WorkspaceListDocsConnection {
  const visiblePages = excludedDocIds?.size
    ? pages.filter((page) => !excludedDocIds.has(page.id))
    : pages;
  const first = Math.max(1, boundedWorkspaceListDocsNumber(
    variables.first,
    DEFAULT_WORKSPACE_LIST_DOCS_PAGE_SIZE,
    MAX_WORKSPACE_LIST_DOCS_PAGE_SIZE,
  ));
  const offset = boundedWorkspaceListDocsNumber(variables.offset, 0, MAX_WORKSPACE_LIST_DOCS_OFFSET);
  const afterIndex = variables.after === undefined
    ? null
    : workspaceListDocsCursorIndex(workspaceId, variables.after);
  if (variables.after !== undefined && afterIndex === null) {
    throw new Error("Invalid list_docs cursor: use pageInfo.endCursor from the same workspace.");
  }
  const start = afterIndex === null ? offset : Math.max(offset, afterIndex + 1);
  const page = visiblePages.slice(start, start + first);
  const edges = page.map((entry, pageIndex) => {
    const index = start + pageIndex;
    const createdAt = normalizeWorkspacePageTimestamp(entry.createdAt);
    const updatedAt = normalizeWorkspacePageTimestamp(entry.updatedAt);
    return {
      cursor: workspaceListDocsCursor(workspaceId, index),
      node: {
        id: entry.id,
        workspaceId,
        title: entry.title,
        summary: null,
        public: null,
        defaultRole: null,
        createdAt: createdAt && createdAt > 0 ? new Date(createdAt).toISOString() : null,
        updatedAt: updatedAt && updatedAt > 0 ? new Date(updatedAt).toISOString() : null,
        tags: [...entry.tags],
        inTrash: entry.inTrash,
      },
    };
  });
  return {
    totalCount: visiblePages.length,
    pageInfo: {
      hasNextPage: start + page.length < visiblePages.length,
      endCursor: edges.length > 0 ? edges[edges.length - 1].cursor : null,
    },
    edges,
  };
}

/** Filter acknowledged deletions without discarding the backend page cursor. */
export function filterWorkspaceListDocsConnection(
  connection: WorkspaceListDocsConnection,
  excludedDocIds: ReadonlySet<string>,
): WorkspaceListDocsConnection {
  const rawEdges = connection.edges;
  const edges = excludedDocIds.size === 0
    ? rawEdges
    : rawEdges.filter((edge) => {
        const nodeId = edge?.node?.id;
        return typeof nodeId !== "string" || !excludedDocIds.has(nodeId);
      });
  return {
    ...connection,
    edges,
    pageInfo: {
      ...connection.pageInfo,
      endCursor: connection.pageInfo.endCursor ?? rawEdges.at(-1)?.cursor ?? null,
    },
  };
}

export async function requestListDocsWithPublicFallback(
  gql: Pick<GraphQLClient, "request">,
  variables: ListDocsVariables,
): Promise<ListDocsResponse | null> {
  try {
    return await gql.request<ListDocsResponse>(LIST_DOCS_QUERY, variables);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("Cannot return null for non-nullable field DocType.public")) {
      throw error;
    }
  }

  const data = await gql.request<ListDocsResponse | null>(LIST_DOCS_WITHOUT_PUBLIC_QUERY, variables);
  const docs = data?.workspace?.docs;
  if (!docs) {
    return data;
  }

  const edges = Array.isArray(docs.edges)
    ? docs.edges.map((edge: any) => edge?.node
      ? { ...edge, node: { ...edge.node, public: null } }
      : edge)
    : docs.edges;
  const warnings = Array.isArray(docs.warnings) ? [...docs.warnings] : [];
  warnings.push("AFFiNE document visibility metadata was unavailable; affected public values are null.");

  return {
    ...data,
    workspace: {
      ...data.workspace,
      docs: {
        ...docs,
        edges,
        warnings,
      },
    },
  };
}

/** Convert a move outcome into a truthful MCP success or failure response. */
export function documentMoveToolResult(
  context: DocumentMoveToolContext,
  outcome: DocumentMoveOutcome,
) {
  const { ok, error, code, retryable, ...outcomeData } = toDocumentMoveResult(outcome);
  if (!ok) {
    return toolError(error, {
      code,
      retryable,
      data: {
        kind: "doc.move",
        ...context,
        ...outcomeData,
      },
    });
  }

  return receipt("doc.move", {
    ...context,
    ...outcomeData,
  });
}

/** Keep the generated document id and recovery state in every creation error. */
export function documentCreationToolResult(error: unknown, kind: string) {
  if (!isDocumentCreationError(error)) {
    return null;
  }
  const result = toDocumentCreationResult(error);
  const { ok, error: message, code, retryable, ...failureData } = result;
  return toolError(message, {
    code,
    retryable,
    data: { kind, ...failureData },
  });
}

/** Preserve an id when a post-skeleton materialization step cannot be confirmed. */
function documentCreationMaterializationError(
  context: Pick<DocumentCreationErrorInput, "workspaceId" | "docId" | "title">,
  cause: unknown,
): DocumentCreationError {
  return new DocumentCreationError({
    ...context,
    stage: "content",
    contentPersisted: null,
    metadataPersisted: true,
    cause,
  });
}

function collectDatabaseRowBlockIds(blocks: Y.Map<any>): Set<string> {
  const databaseRowIds = new Set<string>();
  for (const [, raw] of blocks) {
    if (!(raw instanceof Y.Map)) continue;
    if (raw.get("sys:flavour") !== "affine:database") continue;
    const rows = raw.get("sys:children");
    if (rows instanceof Y.Array) {
      rows.forEach((entry: unknown) => {
        if (typeof entry === "string") databaseRowIds.add(entry);
        else if (Array.isArray(entry)) {
          for (const child of entry) if (typeof child === "string") databaseRowIds.add(child);
        }
      });
    }
  }

  return databaseRowIds;
}

function embeddedLinkedDocumentId(block: Y.Map<any>): string | undefined {
  const flavour = block.get("sys:flavour");
  if (flavour !== "affine:embed-linked-doc" && flavour !== "affine:embed-synced-doc") {
    return undefined;
  }

  const pageId = block.get("prop:pageId");
  return typeof pageId === "string" && pageId ? pageId : undefined;
}

export function collectLinkedChildIds(blocks: Y.Map<any>): string[] {
  const databaseRowIds = collectDatabaseRowBlockIds(blocks);
  const ids: string[] = [];
  for (const [blockId, raw] of blocks) {
    if (!(raw instanceof Y.Map)) continue;
    const embeddedId = embeddedLinkedDocumentId(raw);
    if (embeddedId) ids.push(embeddedId);
    if (databaseRowIds.has(String(blockId))) continue;
    const propText = raw.get("prop:text");
    const deltas = propText instanceof Y.Text ? propText.toDelta() : richTextValueToDeltas(propText);
    for (const delta of deltas ?? []) {
      const reference = delta.attributes?.reference;
      if (reference?.type === "LinkedPage" && typeof reference.pageId === "string" && reference.pageId) {
        ids.push(reference.pageId);
      }
    }
  }
  return ids;
}

/** Unlink only matching references, leaving nearby text and database cell links intact. */
export function removeInlineLinkedDocumentReferences(blocks: Y.Map<any>, docId: string): number {
  const databaseRowIds = collectDatabaseRowBlockIds(blocks);
  let removed = 0;
  for (const [blockId, raw] of blocks) {
    if (!(raw instanceof Y.Map) || databaseRowIds.has(blockId)) continue;
    const text = raw.get("prop:text");
    if (!(text instanceof Y.Text)) {
      const entries = Array.isArray(text) ? text : [text];
      let changed = false;
      const retained = entries.flatMap((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [entry];
        const delta = richTextValueToDeltas(entry)?.[0];
        if (!delta?.attributes) return [entry];
        const reference = delta.attributes.reference as { type?: unknown; pageId?: unknown } | undefined;
        if (reference?.type !== "LinkedPage" || reference.pageId !== docId) return [entry];
        removed += 1;
        changed = true;
        if (/^[ \u200b]+$/.test(delta.insert)) return [];
        const { reference: _, ...attributes } = delta.attributes;
        return [{ ...(entry as Record<string, unknown>), attributes }];
      });
      if (changed) raw.set("prop:text", Array.isArray(text) ? retained : retained[0] ?? "");
      continue;
    }

    // Work backwards so removing a placeholder cannot shift a remaining delta.
    let offset = text.length;
    for (const delta of text.toDelta().reverse()) {
      const insert = delta.insert;
      const length = typeof insert === "string" ? insert.length : 1;
      offset -= length;
      const reference = delta.attributes?.reference;
      if (reference?.type !== "LinkedPage" || reference.pageId !== docId) continue;

      // A native reference is stored as a space, or a zero-width space in
      // older documents. Strip only the reference format from visible text.
      if (typeof insert === "string" && /^[ \u200b]+$/.test(insert)) {
        text.delete(offset, length);
      } else {
        text.format(offset, length, { reference: null });
      }
      removed += 1;
    }
  }
  return removed;
}

function pruneDeletedCanvasOwnership(blocks: Y.Map<any>, deletedIds: string[]): void {
  if (deletedIds.length === 0) return;
  const idSet = new Set(deletedIds);
  for (const [, value] of blocks) {
    if (!(value instanceof Y.Map)) continue;
    const flavour = value.get("sys:flavour");
    if (flavour === "affine:surface") pruneFromSurfaceGroupChildren(value, idSet);
    if (flavour !== "affine:frame") continue;
    const owned = value.get("prop:childElementIds");
    if (!(owned instanceof Y.Map)) continue;
    for (const id of idSet) {
      if (owned.has(id)) owned.delete(id);
    }
  }
}

function pruneFromSurfaceGroupChildren(surface: Y.Map<any>, deletedIds: ReadonlySet<string>): void {
  const wrapper = surface.get("prop:elements");
  const elements = wrapper instanceof Y.Map ? wrapper.get("value") : undefined;
  if (!(elements instanceof Y.Map)) return;

  for (const element of elements.values()) {
    if (!(element instanceof Y.Map) || element.get("type") !== "group") continue;
    const children = element.get("children");
    if (!(children instanceof Y.Map)) continue;
    for (const id of deletedIds) {
      if (children.has(id)) children.delete(id);
    }
  }
}

function removeDeletedBlockReferences(blocks: Y.Map<any>, deletedIds: ReadonlySet<string>): void {
  for (const block of blocks.values()) {
    const children = block instanceof Y.Map ? block.get("sys:children") : undefined;
    if (!(children instanceof Y.Array)) continue;
    const entries = children.toArray();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (typeof entry === "string" && deletedIds.has(entry)) {
        children.delete(index, 1);
      } else if (Array.isArray(entry)) {
        const remaining = entry.filter(child => typeof child !== "string" || !deletedIds.has(child));
        if (remaining.length === entry.length) continue;
        children.delete(index, 1);
        if (remaining.length > 0) children.insert(index, [remaining]);
      }
    }
  }
}

function pruneBoundSurfaceConnectors(surfaceElements: Y.Map<any>, deletedIds: ReadonlySet<string>): string[] {
  const pruned: string[] = [];
  for (const [id, element] of surfaceElements) {
    if (!(element instanceof Y.Map) || element.get("type") !== "connector") continue;
    const endpoints = [element.get("source"), element.get("target")];
    const isBoundToDeletedId = endpoints.some(endpoint => {
      const targetId = endpoint instanceof Y.Map ? endpoint.get("id") : endpoint?.id;
      return typeof targetId === "string" && deletedIds.has(targetId);
    });
    if (isBoundToDeletedId) pruned.push(id);
  }
  for (const id of pruned) surfaceElements.delete(id);
  return pruned;
}

/** Remove every duplicate embed block that links to the requested document. */
export function removeEmbeddedLinkedDocumentBlocks(
  blocks: Y.Map<any>,
  docId: string,
  protectAttachments?: (blockIds: Iterable<string>) => (() => void) | undefined,
): number {
  const matchingBlockIds = new Set<string>();
  for (const [id, raw] of blocks) {
    if (!(raw instanceof Y.Map)) continue;
    if (embeddedLinkedDocumentId(raw) === docId) {
      matchingBlockIds.add(String(id));
    }
  }

  if (matchingBlockIds.size === 0) return 0;

  const verifyAttachments = protectAttachments?.(matchingBlockIds);
  for (const blockId of matchingBlockIds) {
    blocks.delete(blockId);
  }
  removeDeletedBlockReferences(blocks, matchingBlockIds);
  pruneDeletedCanvasOwnership(blocks, [...matchingBlockIds]);
  verifyAttachments?.();
  return matchingBlockIds.size;
}

export function parentLinkWarningOrThrow(error: unknown, warning: string): string {
  if (error instanceof ToolFailure && error.code === "workspace_page_updated_date_failed") {
    throw error;
  }
  return warning;
}

const WorkspaceId = z.string().min(1, "workspaceId required").describe("AFFiNE workspace id. Omit only when AFFINE_WORKSPACE_ID is configured.");
const DocId = z.string().min(1, "docId required").describe("AFFiNE document id.");
const TextDeltaInput = z.object({
  insert: z.string().describe('Text to insert. For a LinkedPage reference, use one ASCII space per reference (insert: " ").'),
  attributes: z.record(z.unknown()).optional().describe('Inline attributes. For a LinkedPage reference, use { reference: { type: "LinkedPage", pageId: "<docId>" } }; AFFiNE resolves the page label from pageId.'),
});
const RichTextInput = z.union([z.string(), z.array(TextDeltaInput)]);
const MarkdownContent = z.string().min(1, "markdown required").describe('Markdown content to import, append, replace, or export-roundtrip. Inline page references use [label](LinkedPage:<docId>) and import as native AFFiNE reference nodes.');
const TagName = z.string().trim().min(1, "tag required").describe("Workspace tag name.");
const TagIdOrName = z.string().trim().min(1, "tag required").describe("Workspace tag id or tag name.");
const PageSize = BoundedPageSize.describe("Maximum number of items to return from the AFFiNE pagination connection (1-200).");
const PageOffset = BoundedOffset.describe("Zero-based offset used by AFFiNE pagination (maximum 1,000,000). Do not combine with after unless the AFFiNE API requires it.");
const APPEND_BLOCK_CANONICAL_TYPE_VALUES = [
  "paragraph",
  "heading",
  "quote",
  "list",
  "code",
  "divider",
  "callout",
  "latex",
  "table",
  "bookmark",
  "image",
  "attachment",
  "embed_youtube",
  "embed_github",
  "embed_figma",
  "embed_loom",
  "embed_html",
  "embed_linked_doc",
  "embed_synced_doc",
  "embed_iframe",
  "database",
  "data_view",
  "surface_ref",
  "frame",
  "edgeless_text",
  "note",
] as const;
type AppendBlockCanonicalType = typeof APPEND_BLOCK_CANONICAL_TYPE_VALUES[number];

const APPEND_BLOCK_LEGACY_ALIAS_MAP = {
  heading1: "heading",
  heading2: "heading",
  heading3: "heading",
  bulleted_list: "list",
  numbered_list: "list",
  todo: "list",
} as const;
type AppendBlockLegacyType = keyof typeof APPEND_BLOCK_LEGACY_ALIAS_MAP;

const APPEND_BLOCK_LIST_STYLE_VALUES = ["bulleted", "numbered", "todo"] as const;
type AppendBlockListStyle = typeof APPEND_BLOCK_LIST_STYLE_VALUES[number];
const AppendBlockListStyle = z.enum(APPEND_BLOCK_LIST_STYLE_VALUES);
const CALLOUT_COLOR_VALUES = ["grey", "blue", "green", "magenta", "orange", "purple", "red", "teal", "yellow"] as const;
type CalloutColor = typeof CALLOUT_COLOR_VALUES[number];
const CALLOUT_EMOJI = new RegExp("^(?:\\p{RGI_Emoji}|\\p{Extended_Pictographic})$", "v");
const CalloutAppearanceSchema = {
  calloutIcon: z.string().trim().min(1).max(64).refine(icon => CALLOUT_EMOJI.test(icon), "Expected a single emoji.")
    .optional().describe("Single emoji icon for a callout. Omit to keep the default on creation or preserve the current icon on update."),
  calloutColor: z.enum(CALLOUT_COLOR_VALUES).optional().describe("Background color for a callout. Omit to keep the default grey on creation or preserve the current color on update."),
};
const BLOCK_EDIT_TYPE_VALUES = ["paragraph", "heading", "quote", "list", "code", "callout"] as const;
type BlockEditType = typeof BLOCK_EDIT_TYPE_VALUES[number];
const BlockEditType = z.enum(BLOCK_EDIT_TYPE_VALUES);
const BlockEditSchema = {
  blockId: z.string().min(1).describe("Block id to update."),
  text: RichTextInput.optional().describe('Replacement block text, or first child paragraph text for a callout. Delta arrays preserve inline attributes. For LinkedPage references, set insert to one ASCII space and pass the pageId in reference attributes; visible labels are resolved by AFFiNE. Omit to preserve the current text.'),
  checked: z.boolean().optional().describe("Todo checked state. Only valid for a list whose resulting style is todo."),
  type: BlockEditType.optional().describe("Resulting logical block type."),
  style: AppendBlockListStyle.optional().describe("Resulting list style. Only valid for list blocks."),
  level: z.number().int().min(1).max(6).optional().describe("Heading level. Only valid when the resulting type is heading."),
  language: z.string().optional().describe("Code language. Only valid for code blocks. Omit to preserve the current language."),
  preview: z.boolean().optional().describe("Code block preview state (for example, show an html code block in Preview). Only valid for code blocks. Omit to preserve the current state."),
  ...CalloutAppearanceSchema,
};
type BlockEditInput = z.infer<z.ZodObject<typeof BlockEditSchema>>;
const APPEND_BLOCK_BOOKMARK_STYLE_VALUES = [
  "vertical",
  "horizontal",
  "list",
  "cube",
  "citation",
] as const;
type AppendBlockBookmarkStyle = typeof APPEND_BLOCK_BOOKMARK_STYLE_VALUES[number];
const AppendBlockBookmarkStyle = z.enum(APPEND_BLOCK_BOOKMARK_STYLE_VALUES);
const APPEND_BLOCK_DATA_VIEW_MODE_VALUES = ["table", "kanban"] as const;
type AppendBlockDataViewMode = typeof APPEND_BLOCK_DATA_VIEW_MODE_VALUES[number];
const AppendBlockDataViewMode = z.enum(APPEND_BLOCK_DATA_VIEW_MODE_VALUES);
const DATABASE_INTENT_VALUES = ["task_board", "issue_tracker", "table"] as const;
type DatabaseIntent = typeof DATABASE_INTENT_VALUES[number];
const DatabaseIntent = z.enum(DATABASE_INTENT_VALUES);
type DatabaseIntentSeedRow = Record<string, unknown>;
type DatabaseIntentColumnSpec = {
  name: string;
  type: "rich-text" | "select" | "multi-select" | "number" | "checkbox" | "link" | "date" | "attachment";
  options?: string[];
  width?: number;
};
type DatabaseIntentPreset = {
  title: string;
  viewName: string;
  statusOptions: string[];
  extraColumns: DatabaseIntentColumnSpec[];
  starterRows: DatabaseIntentSeedRow[];
};
const DATABASE_COLUMN_TYPE_VALUES = ["title", "rich-text", "select", "multi-select", "number", "checkbox", "link", "date", "attachment"] as const;

const MARKDOWN_IMPORT_KNOWN_LOSSES = [
  "Markdown reuses native image references found in the current document or a template source in the same workspace. Other image URLs become bookmarks where possible, or plain text.",
  "Display math inside lists or quotes is imported as inline math.",
  "HTML blocks are imported as plain paragraph text.",
  "Blank lines delimit Markdown blocks and do not create spacer paragraph blocks.",
  "CommonMark parsing normalizes Markdown syntax and surrounding whitespace, including leading whitespace in list-item content.",
] as const;
const MARKDOWN_IMPORT_IS_LOSSY = MARKDOWN_IMPORT_KNOWN_LOSSES.length > 0;

const MARKDOWN_EXPORT_SUPPORTED_FLAVOURS = new Set<string>([
  "affine:paragraph",
  "affine:list",
  "affine:code",
  "affine:divider",
  "affine:bookmark",
  "affine:embed-youtube",
  "affine:embed-github",
  "affine:embed-figma",
  "affine:embed-loom",
  "affine:embed-iframe",
  "affine:image",
  "affine:attachment",
  "affine:table",
  "affine:callout",
  "affine:latex",
  "affine:note",
  "affine:page",
  "affine:surface",
]);

const KNOWN_BLOCK_FLAVOURS = new Set<string>([
  "affine:page",
  "affine:surface",
  "affine:paragraph",
  "affine:list",
  "affine:code",
  "affine:divider",
  "affine:callout",
  "affine:latex",
  "affine:table",
  "affine:bookmark",
  "affine:image",
  "affine:attachment",
  "affine:embed-youtube",
  "affine:embed-github",
  "affine:embed-figma",
  "affine:embed-loom",
  "affine:embed-html",
  "affine:embed-linked-doc",
  "affine:embed-synced-doc",
  "affine:embed-iframe",
  "affine:database",
  "affine:surface-ref",
  "affine:frame",
  "affine:edgeless-text",
  "affine:note",
]);

type AppendPlacement = {
  parentId?: string;
  afterBlockId?: string;
  beforeBlockId?: string;
  index?: number;
};

type AppendBlockInput = {
  workspaceId?: string;
  docId: string;
  type: string;
  text?: string | TextDelta[];
  url?: string;
  pageId?: string;
  iframeUrl?: string;
  html?: string;
  design?: string;
  reference?: string;
  refFlavour?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  background?: string;
  sourceId?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  embed?: boolean;
  rows?: number;
  columns?: number;
  latex?: string;
  checked?: boolean;
  language?: string;
  preview?: boolean;
  calloutIcon?: string;
  calloutColor?: CalloutColor;
  caption?: string;
  level?: number;
  style?: AppendBlockListStyle;
  bookmarkStyle?: AppendBlockBookmarkStyle;
  viewMode?: AppendBlockDataViewMode;
  strict?: boolean;
  placement?: AppendPlacement;
  tableData?: string[][];
  tableCellDeltas?: TextDelta[][][];
  markdown?: string;
  childElementIds?: string[];
  stackAfter?: {
    blockId: string | string[];
    direction?: "down" | "up" | "right" | "left";
    gap?: number;
  };
  padding?: number;
};

type UpdateTableCellInput = {
  workspaceId?: string;
  docId: string;
  blockId: string;
  row: number;
  column: number;
  text: string | TextDelta[];
};

type UpdateTableColumnWidthsInput = {
  workspaceId?: string;
  docId: string;
  blockId: string;
  widths: Array<number | null>;
};

export const TABLE_COLUMN_MIN_WIDTH = 60;
export const TABLE_COLUMN_MAX_WIDTH = 4096;
type TableStorage = "nested" | "flat";

/** Narrow unknown JSON values to plain records without matching Yjs shared types. */
function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Sum explicit table widths, or return null while any column uses automatic sizing. */
export function totalTableColumnWidth(
  widths: Array<number | null>,
): number | null {
  return widths.every(width => width !== null)
    ? widths.reduce((sum, width) => sum + (width ?? 0), 0)
    : null;
}

/** Read a native table width without changing its nested, object, or flat storage shape. */
export function readTableColumnWidth(
  block: Y.Map<any>,
  columnId: string,
  storage?: TableStorage,
): number | null {
  const columns = block.get("prop:columns");
  if (storage !== "flat" && columns instanceof Y.Map) {
    const column = columns.get(columnId);
    const width = column instanceof Y.Map
      ? column.get("width")
      : column && typeof column === "object"
        ? (column as Record<string, unknown>).width
        : undefined;
    return typeof width === "number" && Number.isFinite(width) ? width : null;
  }

  if (storage !== "flat" && isPlainObjectRecord(columns)) {
    const column = columns[columnId];
    const width = isPlainObjectRecord(column)
      ? column.width
      : undefined;
    return typeof width === "number" && Number.isFinite(width) ? width : null;
  }

  const width = block.get(`prop:columns.${columnId}.width`);
  return typeof width === "number" && Number.isFinite(width) ? width : null;
}

/** Write a native table width while preserving the column container's storage shape. */
export function writeTableColumnWidth(
  block: Y.Map<any>,
  columnId: string,
  width: number | null,
  storage?: TableStorage,
): void {
  const columns = block.get("prop:columns");
  if (storage !== "flat" && columns instanceof Y.Map) {
    const column = columns.get(columnId);
    if (column instanceof Y.Map) {
      if (width === null) column.delete("width");
      else column.set("width", width);
      return;
    }
    if (column && typeof column === "object") {
      const next = { ...(column as Record<string, unknown>) };
      if (width === null) delete next.width;
      else next.width = width;
      columns.set(columnId, next);
      return;
    }
    throw new Error(`Table column '${columnId}' has an unsupported storage shape.`);
  }

  if (storage !== "flat" && isPlainObjectRecord(columns)) {
    const currentColumns = columns;
    const column = currentColumns[columnId];
    if (!isPlainObjectRecord(column)) {
      throw new Error(`Table column '${columnId}' has an unsupported storage shape.`);
    }
    const nextColumn = { ...column };
    if (width === null) delete nextColumn.width;
    else nextColumn.width = width;
    block.set("prop:columns", {
      ...currentColumns,
      [columnId]: nextColumn,
    });
    return;
  }

  const key = `prop:columns.${columnId}.width`;
  if (width === null) block.delete(key);
  else block.set(key, width);
}

type NormalizedAppendBlockInput = {
  workspaceId?: string;
  docId: string;
  type: AppendBlockCanonicalType;
  strict: boolean;
  placement?: AppendPlacement;
  text: string;
  url: string;
  pageId: string;
  iframeUrl: string;
  html: string;
  design: string;
  reference: string;
  refFlavour: string;
  x: number;
  y: number;
  width: number;
  height: number;
  // string = palette token or raw CSS color; { light, dark } = theme-adaptive hex pair.
  background: string | { light?: string; dark?: string };
  sourceId: string;
  name: string;
  mimeType: string;
  size: number;
  embed: boolean;
  rows: number;
  columns: number;
  latex: string;
  headingLevel: 1 | 2 | 3 | 4 | 5 | 6;
  listStyle: AppendBlockListStyle;
  bookmarkStyle: AppendBlockBookmarkStyle;
  dataViewMode: AppendBlockDataViewMode;
  checked: boolean;
  language: string;
  preview?: boolean;
  calloutIcon?: string;
  calloutColor?: CalloutColor;
  caption?: string;
  legacyType?: AppendBlockLegacyType;
  tableData?: string[][];
  deltas?: TextDelta[];
  tableCellDeltas?: TextDelta[][][];
  childElementIds?: string[];
  stackAfter?: {
    blockId: string | string[];
    direction?: "down" | "up" | "right" | "left";
    gap?: number;
  };
  padding?: number;
  xProvided?: boolean;
  yProvided?: boolean;
  heightProvided?: boolean;
  widthProvided?: boolean;
  markdown?: string;
  // Resolved by resolveEdgelessLayoutHints from `childElementIds`; carries
  // both the ids to write and the ones that didn't resolve for the receipt.
  _frameOwnedIds?: string[];
  _frameMissing?: string[];
};

type CreateDocInput = {
  workspaceId?: string;
  title?: string;
  content?: string;
  parentDocId?: string;
  folderId?: string;
};

type SemanticPageType = "meeting_notes" | "project_hub" | "spec_page" | "wiki_page";

type SemanticSectionInput = {
  title: string;
  paragraphs?: string[];
  bullets?: string[];
  callouts?: string[];
};

type SemanticPageInput = {
  workspaceId?: string;
  title?: string;
  pageType?: SemanticPageType;
  parentDocId?: string;
  sections?: SemanticSectionInput[];
};

type AppendSemanticSectionInput = {
  workspaceId?: string;
  docId: string;
  sectionTitle: string;
  afterSectionTitle?: string;
  paragraphs?: string[];
  bullets?: string[];
  callouts?: string[];
};

type SemanticBlockDraft = Omit<AppendBlockInput, "workspaceId" | "docId">;

type CreateDocResult = {
  workspaceId: string;
  docId: string;
  title: string;
  parentDocId: string | null;
  linkedToParent: boolean;
  warnings: string[];
};

function blockVersion(flavour: string): number {
  switch (flavour) {
    case "affine:page":
      return 2;
    case "affine:surface":
      return 5;
    default:
      return 1;
  }
}

export async function deleteDocFromWorkspace(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
) {
  if (docId === workspaceId) {
    throw new Error("delete_doc cannot delete the workspace metadata document; use delete_workspace instead.");
  }
  if (usesWorkspaceLifecycle(socket)) return deleteLifecycleDocument(socket, workspaceId, docId);
  assertSyncWritable(socket);

  const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof workspaceSnapshot.missing !== "string") {
    throw new Error(`Workspace metadata document ${workspaceId} was not found.`);
  }

  const workspaceDoc = new Y.Doc();
  Y.applyUpdate(workspaceDoc, Buffer.from(workspaceSnapshot.missing, "base64"));
  if (workspaceDoc.store.pendingStructs || workspaceDoc.store.pendingDs) {
    throw new Error(`Workspace metadata document ${workspaceId} has an incomplete snapshot.`);
  }
  const pages = workspaceDoc.getMap("meta").get("pages");
  if (!validPageInventory(pages)) {
    throw new Error(`Workspace metadata document ${workspaceId} has an invalid pages list.`);
  }
  const metadataIndexes: number[] = [];
  pages.forEach((page, index) => {
    if (page instanceof Y.Map && page.get("id") === docId) {
      metadataIndexes.push(index);
    }
  });

  const contentSnapshot = await loadDoc(socket, workspaceId, docId);
  const metadataExisted = metadataIndexes.length > 0;
  const contentExisted = typeof contentSnapshot.missing === "string";
  if (!contentExisted && contentSnapshot.notFound !== true) {
    throw new ToolFailure(
      `Document ${docId} did not return content or an explicit DOC_NOT_FOUND response. No deletion was attempted.`,
      "doc_content_state_unconfirmed",
      "Check AFFiNE connectivity and read the document before requesting deletion again.",
    );
  }

  if (!metadataExisted && !contentExisted) {
    return receipt("doc.delete", {
      status: "already_absent",
      workspaceId,
      docId,
      deleted: false,
      alreadyAbsent: true,
      metadataExisted: false,
      metadataRemoved: false,
      contentExisted: false,
      contentDeleted: false,
      contentDeleteAcknowledged: false,
      contentAbsenceVerified: true,
    });
  }

  let metadataRemoved = false;
  if (metadataExisted && pages) {
    const pendingUpdate = captureDocUpdate(workspaceDoc);
    workspaceDoc.transact(() => {
      for (let index = metadataIndexes.length - 1; index >= 0; index -= 1) {
        pages.delete(metadataIndexes[index], 1);
      }
    });
    const workspaceDelta = pendingUpdate.finish();
    try {
      await pushDocUpdate(socket, workspaceId, workspaceId, Buffer.from(workspaceDelta).toString("base64"));
      await verifyWorkspacePageRemoved(socket, workspaceId, docId);
      metadataRemoved = true;
    } catch (error) {
      const metadataUnconfirmed = error instanceof ToolFailure &&
        ["doc_metadata_delete_unconfirmed", "write_ack_uncertain"].includes(error.code);
      return toolError(error, {
        code: "doc_metadata_delete_failed",
        data: {
          kind: "doc.delete",
          status: "failed",
          workspaceId,
          docId,
          deleted: false,
          alreadyAbsent: false,
          metadataExisted: true,
          ...(!metadataUnconfirmed ? { metadataRemoved: false } : {}),
          contentExisted,
          contentDeleted: false,
          contentDeleteAcknowledged: false,
          contentAbsenceVerified: !contentExisted,
        },
      });
    }
  }

  if (!contentExisted) {
    return receipt("doc.delete", {
      status: "deleted",
      workspaceId,
      docId,
      deleted: true,
      alreadyAbsent: false,
      metadataExisted,
      metadataRemoved,
      contentExisted: false,
      contentDeleted: false,
      contentDeleteAcknowledged: false,
      contentAbsenceVerified: true,
    });
  }

  try {
    const deletion = await wsDeleteDoc(socket, workspaceId, docId);
    return receipt("doc.delete", {
      status: deletion.verifiedAbsent ? "deleted" : "partial",
      workspaceId,
      docId,
      deleted: deletion.verifiedAbsent,
      alreadyAbsent: false,
      metadataExisted,
      metadataRemoved,
      contentExisted: true,
      contentDeleted: deletion.verifiedAbsent,
      contentDeleteAcknowledged: deletion.acknowledged,
      contentAbsenceVerified: deletion.verifiedAbsent,
      ...(!deletion.verifiedAbsent ? {
        warnings: ["AFFiNE acknowledged the deletion request, but content absence could not be verified. The document may remain readable and continue syncing to clients."],
      } : {}),
    });
  } catch (error) {
    return toolError(error, {
      code: "doc_content_delete_failed",
      data: {
        kind: "doc.delete",
        status: metadataRemoved ? "partial" : "failed",
        workspaceId,
        docId,
        deleted: false,
        alreadyAbsent: false,
        metadataExisted,
        metadataRemoved,
        contentExisted: true,
        contentDeleted: false,
        contentDeleteAcknowledged: false,
        contentAbsenceVerified: false,
      },
    });
  }
}

function workspacePageIsTrashed(page: Y.Map<any>): boolean {
  const inTrash = page.get("inTrash");
  const trash = page.get("trash");
  const trashDate = page.get("trashDate");
  return typeof inTrash === "boolean"
    ? inTrash
    : typeof trash === "boolean"
      ? trash
      : typeof trashDate === "number" && trashDate > 0;
}

function workspacePageHasCanonicalTrashState(page: Y.Map<any>, inTrash: boolean): boolean {
  if (page.has("inTrash") || page.get("trash") !== inTrash) return false;
  const trashDate = page.get("trashDate");
  return inTrash
    ? typeof trashDate === "number" && trashDate > 0
    : !page.has("trashDate");
}

export function isRetryableTrashStateError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/\b(?:unauthenticated|unauthorized|forbidden|permission denied|access denied)\b/i.test(message)) {
    return false;
  }
  return /\b(?:socket|timeout|disconnected|sync failed)\b|space:(?:load-doc|push-doc-update)|trash state could not be verified|disappeared from workspace metadata/i.test(
    message,
  );
}

// Treat an explicit empty list as authoritative. A damaged or incomplete
// inventory cannot establish absence for a destructive write or orphan scan.
function validPageInventory(value: unknown, requireUnique = false): value is Y.Array<Y.Map<unknown>> {
  if (!(value instanceof Y.Array)) return false;
  const ids = new Set<string>();
  for (const entry of value) {
    const id = entry instanceof Y.Map ? entry.get("id") : undefined;
    if (typeof id !== "string" || !id.trim() || (requireUnique && ids.has(id))) return false;
    if (requireUnique) ids.add(id);
  }
  return true;
}

function workspacePageById(workspaceDoc: Y.Doc, docId: string): Y.Map<any> | null {
  const pages = workspaceDoc.getMap("meta").get("pages");
  if (!(pages instanceof Y.Array)) return null;
  let match: Y.Map<any> | null = null;
  pages.forEach((page: unknown) => {
    if (!match && page instanceof Y.Map && page.get("id") === docId) {
      match = page;
    }
  });
  return match;
}

async function loadWorkspaceMetadataDoc(socket: WorkspaceSocket, workspaceId: string): Promise<Y.Doc> {
  const snapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof snapshot.missing !== "string") {
    throw new Error(`Workspace metadata document ${workspaceId} was not found.`);
  }
  const workspaceDoc = new Y.Doc();
  Y.applyUpdate(workspaceDoc, Buffer.from(snapshot.missing, "base64"));
  return workspaceDoc;
}

const TRASH_READBACK_ATTEMPTS = 10;
const TRASH_READBACK_DELAY_MS = 200;
const DELETE_METADATA_READBACK_ATTEMPTS = 3;

async function verifyWorkspacePageRemoved(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
): Promise<void> {
  const unconfirmed = () => new ToolFailure(
    `The workspace metadata removal for document ${docId} could not be verified.`,
    "doc_metadata_delete_unconfirmed",
    "Check workspace metadata and document content in AFFiNE before requesting deletion again.",
  );
  for (let attempt = 0; attempt < DELETE_METADATA_READBACK_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, TRASH_READBACK_DELAY_MS));
    let root: Y.Doc;
    try {
      root = await loadWorkspaceMetadataDoc(socket, workspaceId);
    } catch (error) {
      if (attempt + 1 < DELETE_METADATA_READBACK_ATTEMPTS && isTransientWorkspaceMetadataError(error)) continue;
      throw unconfirmed();
    }
    try {
      const pages = root.getMap("meta").get("pages");
      if (root.store.pendingStructs || root.store.pendingDs || !validPageInventory(pages)) throw unconfirmed();
      if (!workspacePageById(root, docId)) return;
    } finally {
      root.destroy();
    }
  }
  // A stale replica can still list the page after the acknowledged write.
  throw unconfirmed();
}

async function waitForWorkspacePageTrashState(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  expectedInTrash: boolean,
): Promise<Y.Map<any>> {
  for (let attempt = 0; attempt < TRASH_READBACK_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise(resolve => setTimeout(resolve, TRASH_READBACK_DELAY_MS));
    }
    const workspaceDoc = await loadWorkspaceMetadataDoc(socket, workspaceId);
    const page = workspacePageById(workspaceDoc, docId);
    if (page && workspacePageHasCanonicalTrashState(page, expectedInTrash)) {
      return page;
    }
  }
  throw new Error(`Document ${docId} trash state could not be verified after update.`);
}

/**
 * Apply AFFiNE's native recoverable document trash metadata and verify it by
 * reloading the workspace metadata document. This never deletes doc content.
 */
export async function setDocTrashState(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  inTrash: boolean,
) {
  if (docId === workspaceId) {
    throw new Error("The workspace metadata document cannot be moved to trash.");
  }
  if (usesWorkspaceLifecycle(socket)) return setLifecycleDocumentTrashState(socket, workspaceId, docId, inTrash);

  const workspaceDoc = await loadWorkspaceMetadataDoc(socket, workspaceId);
  const page = workspacePageById(workspaceDoc, docId);
  if (!page) {
    throw new Error(`Document ${docId} is not present in workspace ${workspaceId}.`);
  }

  const title = typeof page.get("title") === "string" ? page.get("title") : null;
  const previouslyInTrash = workspacePageIsTrashed(page);
  const existingTrashDate = page.get("trashDate");
  const hasCanonicalTrashDate = typeof existingTrashDate === "number" && existingTrashDate > 0;
  const changed = inTrash
    ? !previouslyInTrash || page.get("trash") !== true || page.has("inTrash") || !hasCanonicalTrashDate
    : previouslyInTrash || page.has("inTrash") || page.get("trash") === true || page.has("trashDate");

  if (changed) {
    const pendingUpdate = captureDocUpdate(workspaceDoc);
    workspaceDoc.transact(() => {
      page.delete("inTrash");
      page.set("trash", inTrash);
      if (inTrash) {
        page.set("trashDate", hasCanonicalTrashDate ? existingTrashDate : Date.now());
      } else {
        page.delete("trashDate");
      }
    });
    const delta = pendingUpdate.finish();
    await pushDocUpdate(socket, workspaceId, workspaceId, Buffer.from(delta).toString("base64"));
  }

  const verifiedPage = changed
    ? await waitForWorkspacePageTrashState(socket, workspaceId, docId, inTrash)
    : workspacePageById(workspaceDoc, docId);
  if (!verifiedPage) {
    throw new Error(`Document ${docId} disappeared from workspace metadata during trash update.`);
  }
  const verifiedInTrash = workspacePageIsTrashed(verifiedPage);
  if (verifiedInTrash !== inTrash) {
    throw new Error(`Document ${docId} trash state could not be verified after update.`);
  }
  const verifiedTrashDate = verifiedPage.get("trashDate");

  return receipt(inTrash ? "doc.trash" : "doc.restore", {
    status: inTrash
      ? changed ? "trashed" : "already_trashed"
      : changed ? "restored" : "already_active",
    workspaceId,
    docId,
    title,
    changed,
    previouslyInTrash,
    inTrash: verifiedInTrash,
    trashDate: typeof verifiedTrashDate === "number" && verifiedTrashDate > 0
      ? verifiedTrashDate
      : null,
    readBackVerified: true,
  });
}

type AcknowledgedDeletedDocTrackerOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

export function createAcknowledgedDeletedDocTracker({
  ttlMs = 10 * 60_000,
  maxEntries = 10_000,
  now = Date.now,
}: AcknowledgedDeletedDocTrackerOptions = {}) {
  const entries = new Map<string, Map<string, number>>();

  const forget = (workspaceId: string, docId: string) => {
    const workspaceEntries = entries.get(workspaceId);
    workspaceEntries?.delete(docId);
    if (workspaceEntries?.size === 0) {
      entries.delete(workspaceId);
    }
  };

  const prune = (currentTime: number) => {
    const retained: Array<{ workspaceId: string; docId: string; acknowledgedAt: number }> = [];
    for (const [workspaceId, workspaceEntries] of entries) {
      for (const [docId, acknowledgedAt] of workspaceEntries) {
        if (currentTime - acknowledgedAt >= ttlMs) {
          workspaceEntries.delete(docId);
        } else {
          retained.push({ workspaceId, docId, acknowledgedAt });
        }
      }
      if (workspaceEntries.size === 0) {
        entries.delete(workspaceId);
      }
    }

    const overflow = retained.length - maxEntries;
    if (overflow > 0) {
      retained.sort((left, right) => left.acknowledgedAt - right.acknowledgedAt);
      for (const entry of retained.slice(0, overflow)) {
        forget(entry.workspaceId, entry.docId);
      }
    }
  };

  return {
    remember(workspaceId: string, docId: string) {
      const currentTime = now();
      prune(currentTime);
      const workspaceEntries = entries.get(workspaceId) || new Map<string, number>();
      workspaceEntries.set(docId, currentTime);
      entries.set(workspaceId, workspaceEntries);
      prune(currentTime);
    },
    forget,
    idsFor(workspaceId: string): Set<string> {
      prune(now());
      return new Set(entries.get(workspaceId)?.keys() || []);
    },
  };
}

type DocumentCreationTransport = {
  connectWorkspaceSocket?: typeof connectWorkspaceSocket;
  joinWorkspace?: typeof joinWorkspace;
  loadDoc?: typeof loadDoc;
  pushDocUpdate?: typeof pushDocUpdate;
};

type DocumentToolSurface = {
  profile: string;
  enabledTools: readonly string[];
};

type DocumentToolDefaults = {
  workspaceId?: string;
  toolSurface?: DocumentToolSurface;
};

function affineBaseUrl(endpoint: string, configuredBaseUrl?: string): string {
  const explicitBaseUrl = configuredBaseUrl?.trim() || process.env.AFFINE_BASE_URL?.trim();
  return (explicitBaseUrl || new URL(endpoint).origin).replace(/\/+$/, "");
}

function requireWorkspaceRootSnapshot(workspaceId: string, snapshot: { missing?: string }): string {
  if (typeof snapshot.missing !== "string") {
    throw new ToolFailure(
      `Workspace root document is unavailable for workspace ${workspaceId}.`,
      "workspace_root_unavailable",
    );
  }
  return snapshot.missing;
}

/** Detect inline-link syntax in one pass without retrying unmatched openers. */
function hasInlineMarkdownLink(content: string): boolean {
  const labelOpeners: number[] = [];
  let destinationStart = -1;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char === "\n" || char === "\r") {
      labelOpeners.length = 0;
      destinationStart = -1;
      continue;
    }
    // Consume escape pairs once; odd backslash runs escape the next delimiter.
    if (char === "\\") {
      if (content[index + 1] !== "\n" && content[index + 1] !== "\r") index += 1;
      continue;
    }
    if (destinationStart >= 0) {
      if (char === ")") {
        if (index > destinationStart) return true;
        destinationStart = -1;
      }
      continue;
    }
    if (char === "[") {
      labelOpeners.push(index);
    } else if (char === "]") {
      const labelStart = labelOpeners.pop();
      if (labelStart !== undefined && index > labelStart + 1 && content[index + 1] === "(") {
        destinationStart = index + 2;
        index += 1;
      }
    }
  }
  return false;
}

/** Detect adjacent table headers and delimiter rows in linear time. */
function hasMarkdownTable(content: string): boolean {
  const lines = content.split(/\r\n?|\n/);
  const indentedCode = /^(?: {4}| {0,3}\t)/;
  for (let index = 1; index < lines.length; index += 1) {
    const header = lines[index - 1];
    const delimiter = lines[index];
    if (!header.includes("|") || indentedCode.test(header) || indentedCode.test(delimiter)) continue;
    const alignments = delimiter.trim().split("|");
    if (alignments[0] === "") alignments.shift();
    if (alignments[alignments.length - 1] === "") alignments.pop();
    if (!alignments.length || !alignments.every(cell => /^:?-+:?$/.test(cell.trim()))) continue;
    // Match markdown-it's escaped pipe handling without parsing inline content.
    const columns = header.trim().split(/(?<!\\)\|/);
    if (columns[0] === "") columns.shift();
    if (columns[columns.length - 1] === "") columns.pop();
    if (columns.length === alignments.length) return true;
  }
  return false;
}

/** Warn about structured Markdown while preserving create_doc's plain-text behavior. */
export function createDocContentWarnings(content: string | undefined): string[] {
  if (!content) return [];
  const blockMarkdown = /^[ \t]{0,3}(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+|>[ \t]+|`{3,}|~{3,})/m;
  if (!blockMarkdown.test(content) && !hasInlineMarkdownLink(content) && !hasMarkdownTable(content)) return [];
  return [
    "create_doc stores content as one plain paragraph; structured Markdown was detected. Use create_doc_from_markdown to preserve headings, lists, links, and code blocks.",
  ];
}

/** Register document tools with shared creation transport and folder-placement behavior. */
export function registerDocTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: DocumentToolDefaults,
  documentCreationTransport: DocumentCreationTransport = {},
) {
  registerMindmapTools(server, gql, defaults, { getSurfaceElementsValueMap, buildSurfaceElementData, writeSurfaceElement, nextSurfaceElementIndex });
  registerDiagramTools(server, gql, defaults, { getSurfaceElementsValueMap, addSurfaceElementTo });
  const acknowledgedDeletedDocs = createAcknowledgedDeletedDocTracker();
  const connectForDocumentCreation = documentCreationTransport.connectWorkspaceSocket ?? connectWorkspaceSocket;
  const joinForDocumentCreation = documentCreationTransport.joinWorkspace ?? joinWorkspace;
  const loadForDocumentCreation = documentCreationTransport.loadDoc ?? loadDoc;
  const pushForDocumentCreation = documentCreationTransport.pushDocUpdate ?? pushDocUpdate;
  const creatorTransport = {
    loadDoc: loadForDocumentCreation,
    pushDocUpdate: pushForDocumentCreation,
  };

  // helpers
  const generateId = secureAffineId;

  async function getCookieAndEndpoint() {
    return await gql.getConnectionAuth();
  }

  const SELECT_COLORS = [
    "var(--affine-tag-blue)", "var(--affine-tag-green)", "var(--affine-tag-red)",
    "var(--affine-tag-orange)", "var(--affine-tag-purple)", "var(--affine-tag-yellow)",
    "var(--affine-tag-teal)", "var(--affine-tag-pink)", "var(--affine-tag-gray)",
  ];

  function makeText(content: string | TextDelta[]): Y.Text {
    const yText = new Y.Text();
    if (typeof content === "string") {
      if (content.length > 0) {
        yText.insert(0, content);
      }
      return yText;
    }
    let offset = 0;
    for (const delta of normalizeLinkedPageReferenceDeltas(content)) {
      if (!delta.insert) {
        continue;
      }
      yText.insert(offset, delta.insert, delta.attributes ? { ...delta.attributes } : {});
      offset += delta.insert.length;
    }
    return yText;
  }

  function makeTableCellText(content: string | TextDelta[], isHeader: boolean): Y.Text {
    const yText = new Y.Text();
    if (typeof content === "string") {
      if (content.length > 0) {
        yText.insert(0, content, isHeader ? { bold: true } : {});
      }
      return yText;
    }

    let offset = 0;
    for (const delta of normalizeLinkedPageReferenceDeltas(content)) {
      if (!delta.insert) continue;
      const attributes = isHeader
        ? { ...(delta.attributes ?? {}), bold: true }
        : (delta.attributes ? { ...delta.attributes } : {});
      yText.insert(offset, delta.insert, attributes);
      offset += delta.insert.length;
    }
    return yText;
  }

  function canonicalDeltas(content: string | TextDelta[], isHeader = false): TextDelta[] {
    const doc = new Y.Doc();
    const value = isHeader ? makeTableCellText(content, true) : makeText(content);
    doc.getMap("root").set("text", value);
    return richTextValueToDeltas(value) ?? [];
  }

  function canonicalTextDeltas(content: TextDelta[]): TextDelta[] {
    return canonicalDeltas(content);
  }

  /**
   * Build a Y.Text containing a LinkedPage reference delta with AFFiNE's native sentinel.
   * This is the mechanism AFFiNE uses to associate a database row with a
   * linked doc that opens in "center peek" when the row title is clicked.
   */
  function makeLinkedDocText(docId: string): Y.Text {
    const delta: TextDelta[] = [
      { insert: AFFINE_LINKED_PAGE_REFERENCE_NODE, attributes: { reference: { type: "LinkedPage", pageId: docId } } },
    ];
    return makeText(delta);
  }

  /**
   * Extract inline LinkedPage reference IDs from native text or normalized
   * legacy deltas. AFFiNE stores the page ID in the sentinel delta's attributes.
   */
  function extractLinkedPageRefs(propText: unknown, legacyDeltas: TextDelta[] = []): string[] {
    const delta = propText instanceof Y.Text ? propText.toDelta() : legacyDeltas;
    const refs: string[] = [];
    for (const d of delta) {
      const reference = d.attributes?.reference;
      if (reference?.type === "LinkedPage" && typeof reference.pageId === "string" && reference.pageId.length > 0) {
        refs.push(reference.pageId);
      }
    }
    return refs;
  }

  /**
   * Extract a linked-doc page ID from a database row block's prop:text,
   * if it contains a LinkedPage reference delta. Returns null otherwise.
   */
  function readLinkedDocId(rowBlock: Y.Map<any>): string | null {
    return extractLinkedPageRefs(rowBlock.get("prop:text"))[0] ?? null;
  }

  function asText(value: unknown): string {
    if (value instanceof Y.Text) return value.toString();
    if (typeof value === "string") return value;
    return "";
  }

  function asBlockText(value: unknown): string {
    return value instanceof Y.Text || typeof value === "string"
      ? asText(value)
      : richTextValueToString(value);
  }

  function childIdsFrom(value: unknown): string[] {
    if (!(value instanceof Y.Array)) return [];
    const childIds: string[] = [];
    value.forEach((entry: unknown) => {
      if (typeof entry === "string") {
        childIds.push(entry);
        return;
      }
      if (Array.isArray(entry)) {
        for (const child of entry) {
          if (typeof child === "string") {
            childIds.push(child);
          }
        }
      }
    });
    return childIds;
  }

  /** Walk blocks in page order, using the same fallback roots as read_doc. */
  function* orderedBlocks(blocks: Y.Map<any>) {
    const root = findBlockIdByFlavour(blocks, "affine:page") ?? findBlockIdByFlavour(blocks, "affine:note");
    const visited = new Set<string>();
    for (const id of root ? [root, ...blocks.keys()] : blocks.keys()) {
      const pending = [id];
      while (pending.length > 0) {
        const blockId = pending.pop()!;
        if (visited.has(blockId)) continue;
        visited.add(blockId);
        const block = blocks.get(blockId);
        if (!(block instanceof Y.Map)) continue;
        yield { id: blockId, block };
        const children = childIdsFrom(block.get("sys:children"));
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
      }
    }
  }

  function blockSnippet(text: string, matchIndex: number, matchLength: number): string {
    const maxLength = 160;
    if (text.length <= maxLength) return text;
    const context = Math.max(0, Math.floor((maxLength - matchLength) / 2));
    const start = Math.max(0, Math.min(matchIndex - context, text.length - maxLength));
    const end = start + maxLength;
    // Avoid returning half of a UTF-16 surrogate pair at either boundary.
    const first = text.charCodeAt(start);
    const last = text.charCodeAt(end - 1);
    return text.slice(
      start + Number(first >= 0xdc00 && first <= 0xdfff),
      end - Number(last >= 0xd800 && last <= 0xdbff),
    );
  }

  function linkedPageTextOffset(value: unknown, pageId: string): number {
    const deltas = value instanceof Y.Text ? value.toDelta() : richTextValueToDeltas(value);
    if (!deltas) return -1;
    let offset = 0;
    for (const { insert, attributes } of deltas) {
      if (attributes?.reference?.type === "LinkedPage" && attributes.reference.pageId === pageId) return offset;
      if (typeof insert === "string") offset += insert.length;
    }
    return -1;
  }

  function normalizeTag(rawTag: string): string {
    const normalized = rawTag.trim();
    if (!normalized) {
      throw new Error("tag is required");
    }
    return normalized;
  }

  type WorkspaceTagOption = {
    id: string;
    value: string;
    color: string;
    createDate: number | null;
    updateDate: number | null;
  };

  const TAG_OPTION_COLORS = [
    "var(--affine-tag-blue)", "var(--affine-tag-green)", "var(--affine-tag-red)",
    "var(--affine-tag-orange)", "var(--affine-tag-purple)", "var(--affine-tag-yellow)",
    "var(--affine-tag-teal)", "var(--affine-tag-pink)", "var(--affine-tag-gray)",
  ];

  function getStringArray(value: unknown): string[] {
    if (!(value instanceof Y.Array)) {
      return [];
    }
    const values: string[] = [];
    value.forEach((entry: unknown) => {
      if (typeof entry === "string") {
        values.push(entry);
      }
    });
    return values;
  }

  function getTagArray(target: Y.Map<any>, key: string = "tags"): Y.Array<string> | null {
    const value = target.get(key);
    if (!(value instanceof Y.Array)) {
      return null;
    }
    return value as Y.Array<string>;
  }

  function getExistingRootMap(doc: Y.Doc, key: string): Y.Map<any> | null {
    const value = doc.share.get(key);
    return value instanceof Y.Map ? value : null;
  }

  function getDocumentTagValues(doc: Y.Doc, workspaceTags?: readonly string[]): string[] {
    if (workspaceTags !== undefined) {
      return [...workspaceTags];
    }
    const legacyMeta = getExistingRootMap(doc, "meta");
    return getStringArray(legacyMeta ? getTagArray(legacyMeta) : null);
  }

  function ensureTagArray(target: Y.Map<any>, key: string = "tags"): Y.Array<string> {
    const existing = getTagArray(target, key);
    if (existing) {
      return existing;
    }
    if (target.get(key) != null) throw new ToolFailure("The stored document tags have an invalid format.", "tag_storage_invalid");
    const next = new Y.Array<string>();
    target.set(key, next);
    return next;
  }

  function getYMap(target: Y.Map<any>, key: string): Y.Map<any> | null {
    const value = target.get(key);
    if (!(value instanceof Y.Map)) {
      return null;
    }
    return value;
  }

  function ensureYMap(target: Y.Map<any>, key: string): Y.Map<any> {
    const current = getYMap(target, key);
    if (current) {
      return current;
    }
    if (target.get(key) != null) throw new ToolFailure("The stored workspace tag registry has an invalid format.", "tag_storage_invalid");
    const next = new Y.Map<any>();
    target.set(key, next);
    return next;
  }

  function getWorkspaceTagOptionsArray(meta: Y.Map<any>): Y.Array<any> | null {
    const properties = getYMap(meta, "properties");
    if (!properties) {
      return null;
    }
    const tags = getYMap(properties, "tags");
    if (!tags) {
      return null;
    }
    const options = tags.get("options");
    if (!(options instanceof Y.Array)) {
      return null;
    }
    return options;
  }

  function ensureWorkspaceTagOptionsArray(meta: Y.Map<any>): Y.Array<any> {
    const properties = ensureYMap(meta, "properties");
    const tags = ensureYMap(properties, "tags");
    const existing = tags.get("options");
    if (existing instanceof Y.Array) {
      return existing;
    }
    if (existing != null) throw new ToolFailure("The stored workspace tag options have an invalid format.", "tag_storage_invalid");
    const next = new Y.Array<any>();
    tags.set("options", next);
    return next;
  }

  function asNumberOrNull(value: unknown): number | null {
    return typeof value === "number" ? value : null;
  }

  function parseWorkspaceTagOption(raw: unknown): WorkspaceTagOption | null {
    let id: unknown;
    let value: unknown;
    let color: unknown;
    let createDate: unknown;
    let updateDate: unknown;

    if (raw instanceof Y.Map) {
      id = raw.get("id");
      value = raw.get("value");
      color = raw.get("color");
      createDate = raw.get("createDate");
      updateDate = raw.get("updateDate");
    } else if (raw && typeof raw === "object") {
      id = (raw as any).id;
      value = (raw as any).value;
      color = (raw as any).color;
      createDate = (raw as any).createDate;
      updateDate = (raw as any).updateDate;
    } else {
      return null;
    }

    if (typeof id !== "string" || id.trim().length === 0) {
      return null;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      return null;
    }

    return {
      id,
      value,
      color: typeof color === "string" && color.trim().length > 0 ? color : TAG_OPTION_COLORS[0],
      createDate: asNumberOrNull(createDate),
      updateDate: asNumberOrNull(updateDate),
    };
  }

  function getWorkspaceTagOptions(meta: Y.Map<any>): WorkspaceTagOption[] {
    const options = getWorkspaceTagOptionsArray(meta);
    if (!options) {
      return [];
    }
    const parsed: WorkspaceTagOption[] = [];
    options.forEach((raw: unknown) => {
      const option = parseWorkspaceTagOption(raw);
      if (option) {
        parsed.push(option);
      }
    });
    return parsed;
  }

  function getWorkspaceTagOptionMaps(meta: Y.Map<any>): {
    options: WorkspaceTagOption[];
    byId: Map<string, WorkspaceTagOption>;
    byValueLower: Map<string, WorkspaceTagOption>;
  } {
    const options = getWorkspaceTagOptions(meta);
    const byId = new Map<string, WorkspaceTagOption>();
    const byValueLower = new Map<string, WorkspaceTagOption>();
    for (const option of options) {
      if (!byId.has(option.id)) {
        byId.set(option.id, option);
      }
      const key = option.value.toLocaleLowerCase();
      if (!byValueLower.has(key)) {
        byValueLower.set(key, option);
      }
    }
    return { options, byId, byValueLower };
  }

  function resolveTagLabels(tagEntries: string[], byId: Map<string, WorkspaceTagOption>): string[] {
    const deduped = new Set<string>();
    const resolved: string[] = [];
    for (const entry of tagEntries) {
      const raw = entry.trim();
      if (!raw) {
        continue;
      }
      const option = byId.get(raw);
      const label = (option ? option.value : raw).trim();
      if (!label) {
        continue;
      }
      const dedupeKey = label.toLocaleLowerCase();
      if (deduped.has(dedupeKey)) {
        continue;
      }
      deduped.add(dedupeKey);
      resolved.push(label);
    }
    return resolved;
  }

  function ensureWorkspaceTagOption(meta: Y.Map<any>, tag: string): {
    option: WorkspaceTagOption;
    created: boolean;
  } {
    const normalizedTag = normalizeTag(tag);
    const maps = getWorkspaceTagOptionMaps(meta);
    const existing = maps.byValueLower.get(normalizedTag.toLocaleLowerCase());
    if (existing) {
      return { option: existing, created: false };
    }

    const optionsArray = ensureWorkspaceTagOptionsArray(meta);
    const color = TAG_OPTION_COLORS[maps.options.length % TAG_OPTION_COLORS.length];
    const now = Date.now();
    const option: WorkspaceTagOption = {
      id: generateId(),
      value: normalizedTag,
      color,
      createDate: now,
      updateDate: now,
    };

    const optionMap = new Y.Map<any>();
    optionMap.set("id", option.id);
    optionMap.set("value", option.value);
    optionMap.set("color", option.color);
    optionMap.set("createDate", now);
    optionMap.set("updateDate", now);
    optionsArray.push([optionMap]);

    return { option, created: true };
  }

  /**
   * Resolve the single tag option targeted for deletion. Matches a tag id
   * first (ids are unique), then falls back to a case-insensitive name match.
   * Throws when no tag matches, or when a name is shared by several tags so the
   * caller can re-run with a specific id rather than deleting the wrong one.
   */
  function findTagOptionForDeletion(options: WorkspaceTagOption[], tag: string): {
    option: WorkspaceTagOption;
    matchedBy: "id" | "value";
  } {
    const normalized = normalizeTag(tag);
    const byIdMatch = options.find(option => option.id === normalized);
    if (byIdMatch) {
      return { option: byIdMatch, matchedBy: "id" };
    }

    const lower = normalized.toLocaleLowerCase();
    const valueMatches = options.filter((option) => option.value.toLocaleLowerCase() === lower);
    if (valueMatches.length === 0) {
      throw new Error(`Tag "${normalized}" was not found in workspace tag options.`);
    }
    if (valueMatches.length > 1) {
      const candidates = valueMatches.map((option) => `${option.id} ("${option.value}")`).join(", ");
      throw new Error(
        `Tag name "${normalized}" is ambiguous; ${valueMatches.length} tags share this name. ` +
          `Re-run delete_tag with a specific tag id: ${candidates}`
      );
    }
    return { option: valueMatches[0], matchedBy: "value" };
  }

  function collectMatchingTagIndexes(
    tags: Y.Array<string>,
    requestedTag: string,
    option: WorkspaceTagOption | null,
    ignoreCase: boolean
  ): number[] {
    const normalizedRequested = ignoreCase ? requestedTag.toLocaleLowerCase() : requestedTag;
    const normalizedOptionId = option
      ? (ignoreCase ? option.id.toLocaleLowerCase() : option.id)
      : null;
    const normalizedOptionValue = option
      ? (ignoreCase ? option.value.toLocaleLowerCase() : option.value)
      : null;

    const indexes: number[] = [];
    tags.forEach((entry: unknown, index: number) => {
      if (typeof entry !== "string") {
        return;
      }
      const current = ignoreCase ? entry.toLocaleLowerCase() : entry;
      if (
        current === normalizedRequested ||
        (normalizedOptionId && current === normalizedOptionId) ||
        (normalizedOptionValue && current === normalizedOptionValue)
      ) {
        indexes.push(index);
      }
    });
    return indexes;
  }

  function deleteArrayIndexes(arr: Y.Array<any>, indexes: number[]): boolean {
    if (indexes.length === 0) {
      return false;
    }
    const sorted = [...indexes].sort((a, b) => b - a);
    for (const index of sorted) {
      arr.delete(index, 1);
    }
    return true;
  }

  function syncTagArrayToOption(
    tags: Y.Array<string>,
    requestedTag: string,
    option: WorkspaceTagOption,
    optionsById: ReadonlyMap<string, WorkspaceTagOption>,
  ): {
    existed: boolean;
    changed: boolean;
  } {
    const optionId = option.id.toLocaleLowerCase();
    const optionValue = option.value.toLocaleLowerCase();
    const requested = requestedTag.toLocaleLowerCase();

    let existed = false;
    let hasCanonicalId = false;
    const removeIndexes: number[] = [];

    tags.forEach((entry: unknown, index: number) => {
      if (typeof entry !== "string") {
        return;
      }
      // A stored ID that names a different option takes priority over alias matching.
      if (entry !== option.id && optionsById.has(entry)) return;
      const current = entry.toLocaleLowerCase();
      const matched = current === optionId || current === optionValue || current === requested;
      if (!matched) {
        return;
      }
      existed = true;
      if (entry === option.id) {
        if (hasCanonicalId) {
          removeIndexes.push(index);
        } else {
          hasCanonicalId = true;
        }
        return;
      }
      removeIndexes.push(index);
    });

    let changed = deleteArrayIndexes(tags, removeIndexes);
    if (!hasCanonicalId) {
      tags.push([option.id]);
      changed = true;
    }
    return { existed, changed };
  }

  function hasTag(tagValues: string[], tag: string, ignoreCase: boolean): boolean {
    const normalizedTag = ignoreCase ? tag.toLocaleLowerCase() : tag;
    return tagValues.some((entry) => (ignoreCase ? entry.toLocaleLowerCase() : entry) === normalizedTag);
  }

  function readNativePageTags(page: Y.Map<unknown>): Y.Array<string> | null {
    if (!page.has("tags")) return null;
    const tags = page.get("tags");
    if (!(tags instanceof Y.Array) || tags.toArray().some(entry => typeof entry !== "string")) {
      throw new ToolFailure("The stored document tags have an invalid format.", "tag_storage_invalid");
    }
    return tags;
  }

  function readTagDeletionInventory(meta: Y.Map<any>) {
    const optionsArray = getWorkspaceTagOptionsArray(meta);
    const pagesArray = meta.get("pages");
    if (!optionsArray || !(pagesArray instanceof Y.Array)) {
      throw new ToolFailure("The stored workspace tag options or pages have an invalid format.", "tag_storage_invalid");
    }
    const options = optionsArray.toArray().map(raw => {
      const option = parseWorkspaceTagOption(raw);
      if (!option) throw new ToolFailure("A stored workspace tag option has an invalid format.", "tag_storage_invalid");
      return option;
    });
    const pages = pagesArray.toArray().map((raw: unknown) => {
      const id = raw instanceof Y.Map ? raw.get("id") : null;
      if (!(raw instanceof Y.Map) || typeof id !== "string" || !id.trim()) {
        throw new ToolFailure("A stored workspace page has an invalid format.", "tag_storage_invalid");
      }
      return { id, tags: readNativePageTags(raw) };
    });
    return { optionsArray, options, pages };
  }

  /** Only authoritative native arrays can prove that a tag and its references are absent. */
  function confirmsDeletedTag(meta: Y.Map<any>, tagId: string): boolean {
    const { options, pages } = readTagDeletionInventory(meta);
    return options.every(option => option.id !== tagId)
      && pages.every(page => !getStringArray(page.tags).includes(tagId));
  }

  function decodeTagMutationRoot(snapshot: string): Y.Doc {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        throw new ToolFailure("The workspace tag snapshot is incomplete.", "tag_storage_invalid");
      }
      return doc;
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  type WorkspacePageEntry = {
    index: number;
    id: string;
    title: string | null;
    createDate: number | null;
    updatedDate: number | null;
    inTrash: boolean;
    entry: Y.Map<any>;
    tagsArray: Y.Array<string> | null;
  };

  function getWorkspacePageEntries(meta: Y.Map<any>): WorkspacePageEntry[] {
    const pages = meta.get("pages");
    if (!(pages instanceof Y.Array)) {
      return [];
    }

    const entries: WorkspacePageEntry[] = [];
    pages.forEach((value: unknown, index: number) => {
      if (!(value instanceof Y.Map)) {
        return;
      }
      const id = value.get("id");
      if (typeof id !== "string" || id.length === 0) {
        return;
      }
      const title = value.get("title");
      const inTrashRaw = value.get("inTrash");
      const trashRaw = value.get("trash");
      const trashDate = value.get("trashDate");
      const inTrash =
        typeof inTrashRaw === "boolean" ? inTrashRaw
        : typeof trashRaw === "boolean" ? trashRaw
        : (typeof trashDate === "number" && trashDate > 0);
      entries.push({
        index,
        id,
        title: typeof title === "string" ? title : null,
        createDate: normalizeWorkspacePageTimestamp(value.get("createDate")),
        updatedDate: normalizeWorkspacePageTimestamp(value.get("updatedDate")),
        inTrash,
        entry: value,
        tagsArray: getTagArray(value),
      });
    });
    return entries;
  }

  function setSysFields(block: Y.Map<any>, blockId: string, flavour: string): void {
    block.set("sys:id", blockId);
    block.set("sys:flavour", flavour);
    block.set("sys:version", blockVersion(flavour));
  }

  function findBlockIdByFlavour(blocks: Y.Map<any>, flavour: string): string | null {
    for (const [, value] of blocks) {
      const block = value as Y.Map<any>;
      if (block?.get && block.get("sys:flavour") === flavour) {
        return String(block.get("sys:id"));
      }
    }
    return null;
  }

  function ensureNoteBlock(blocks: Y.Map<any>): string {
    const pageId = findBlockIdByFlavour(blocks, "affine:page");
    if (!pageId) {
      throw new Error("Document has no page block; unable to insert content.");
    }

    const page = findBlockById(blocks, pageId);
    if (!page) throw new Error("Document page block was not found.");
    // BlockSuite defines the main note as the first page-visible child note.
    // The deprecated hidden flag stores the same distinction on older notes.
    const pageChildren = ensureChildrenArray(page);
    const existingNoteId = childIdsFrom(pageChildren).find(id => {
      const note = findBlockById(blocks, id);
      const displayMode = note?.get("prop:displayMode");
      return note?.get("sys:flavour") === "affine:note" &&
        displayMode !== "edgeless" && (displayMode != null || note.get("prop:hidden") !== true);
    });
    if (existingNoteId) return existingNoteId;

    // Mirror BlockSuite's createDefaultDoc shape so the editor doesn't re-seed
    // its own default note alongside ours.
    const noteId = generateId();
    const note = new Y.Map<any>();
    setSysFields(note, noteId, "affine:note");
    note.set("sys:parent", null);
    const noteChildren = new Y.Array<string>();
    note.set("sys:children", noteChildren);
    note.set("prop:xywh", DEFAULT_NOTE_XYWH);
    note.set("prop:index", nextCanvasBlockIndex(blocks));
    note.set("prop:hidden", false);
    note.set("prop:displayMode", "both");
    note.set("prop:background", buildDefaultNoteBackground());
    blocks.set(noteId, note);

    const paragraphId = generateId();
    const paragraph = new Y.Map<any>();
    setSysFields(paragraph, paragraphId, "affine:paragraph");
    paragraph.set("sys:parent", null);
    paragraph.set("sys:children", new Y.Array<string>());
    paragraph.set("prop:type", "text");
    paragraph.set("prop:text", makeText(""));
    blocks.set(paragraphId, paragraph);
    noteChildren.push([paragraphId]);

    pageChildren.push([noteId]);
    return noteId;
  }

  function buildDefaultNoteBackground(): Y.Map<any> {
    const map = new Y.Map<any>();
    map.set("light", "#ffffff");
    map.set("dark", "#252525");
    return map;
  }

  function ensureSurfaceBlock(blocks: Y.Map<any>): string {
    const existingSurfaceId = findBlockIdByFlavour(blocks, "affine:surface");
    if (existingSurfaceId) {
      return existingSurfaceId;
    }

    const pageId = findBlockIdByFlavour(blocks, "affine:page");
    if (!pageId) {
      throw new Error("Document has no page block; unable to create/find surface.");
    }

    const surfaceId = generateId();
    const surface = new Y.Map<any>();
    setSysFields(surface, surfaceId, "affine:surface");
    surface.set("sys:parent", null);
    surface.set("sys:children", new Y.Array<string>());
    const elements = new Y.Map<any>();
    elements.set("type", "$blocksuite:internal:native$");
    elements.set("value", new Y.Map<any>());
    surface.set("prop:elements", elements);
    blocks.set(surfaceId, surface);

    const page = blocks.get(pageId) as Y.Map<any>;
    ensureChildrenArray(page).push([surfaceId]);
    return surfaceId;
  }

  /**
   * Give a surface-parented image a rendered size.
   *
   * Explicit placement and `move_block` can reach the surface without the
   * geometry-based placement path; without a size AFFiNE renders an invisible
   * zero-size block.
   */
  function applySurfaceImageDefaultSize(
    block: Y.Map<any>,
    parentFlavour: unknown,
    preferStored = false,
  ): void {
    if (parentFlavour !== "affine:surface" || block.get("sys:flavour") !== "affine:image") return;
    const placed = parseXywhString(block.get("prop:xywh"));
    if (!placed) return;

    const next = resolveSurfaceImageSize({
      placed,
      storedWidth: Number(block.get("prop:width")),
      storedHeight: Number(block.get("prop:height")),
      preferStored,
    });

    if (next.width === placed.width && next.height === placed.height) return;
    block.set("prop:xywh", formatXywhString(next.x, next.y, next.width, next.height));
    block.set("prop:width", next.width);
    block.set("prop:height", next.height);
  }

  function normalizeBlockTypeInput(typeInput: string): {
    type: AppendBlockCanonicalType;
    legacyType?: AppendBlockLegacyType;
    headingLevelFromAlias?: 1 | 2 | 3;
    listStyleFromAlias?: AppendBlockListStyle;
  } {
    const key = typeInput.trim().toLowerCase();
    if ((APPEND_BLOCK_CANONICAL_TYPE_VALUES as readonly string[]).includes(key)) {
      return { type: key as AppendBlockCanonicalType };
    }

    if (Object.prototype.hasOwnProperty.call(APPEND_BLOCK_LEGACY_ALIAS_MAP, key)) {
      const legacyType = key as AppendBlockLegacyType;
      const type = APPEND_BLOCK_LEGACY_ALIAS_MAP[legacyType];
      const listStyleFromAlias =
        legacyType === "bulleted_list"
          ? "bulleted"
          : legacyType === "numbered_list"
            ? "numbered"
            : legacyType === "todo"
              ? "todo"
              : undefined;
      const headingLevelFromAlias =
        legacyType === "heading1"
          ? 1
          : legacyType === "heading2"
            ? 2
            : legacyType === "heading3"
              ? 3
              : undefined;
      return { type, legacyType, headingLevelFromAlias, listStyleFromAlias };
    }

    const supported = [
      ...APPEND_BLOCK_CANONICAL_TYPE_VALUES,
      ...Object.keys(APPEND_BLOCK_LEGACY_ALIAS_MAP),
    ].join(", ");
    throw new Error(`Unsupported append_block type '${typeInput}'. Supported types: ${supported}`);
  }

  function normalizePlacement(placement: AppendPlacement | undefined): AppendPlacement | undefined {
    if (!placement) return undefined;

    const normalized: AppendPlacement = {};
    if (placement.parentId?.trim()) normalized.parentId = placement.parentId.trim();
    if (placement.afterBlockId?.trim()) normalized.afterBlockId = placement.afterBlockId.trim();
    if (placement.beforeBlockId?.trim()) normalized.beforeBlockId = placement.beforeBlockId.trim();
    if (placement.index !== undefined) normalized.index = placement.index;

    const hasAfter = Boolean(normalized.afterBlockId);
    const hasBefore = Boolean(normalized.beforeBlockId);
    if (hasAfter && hasBefore) {
      throw new Error("placement.afterBlockId and placement.beforeBlockId are mutually exclusive.");
    }
    if (normalized.index !== undefined) {
      if (!Number.isInteger(normalized.index) || normalized.index < 0) {
        throw new Error("placement.index must be an integer greater than or equal to 0.");
      }
      if (hasAfter || hasBefore) {
        throw new Error("placement.index cannot be used with placement.afterBlockId/beforeBlockId.");
      }
    }

    if (!normalized.parentId && !normalized.afterBlockId && !normalized.beforeBlockId && normalized.index === undefined) {
      return undefined;
    }
    return normalized;
  }

  function validateNormalizedAppendBlockInput(normalized: NormalizedAppendBlockInput, raw: AppendBlockInput): void {
    if (normalized.type === "heading") {
      if (!Number.isInteger(normalized.headingLevel) || normalized.headingLevel < 1 || normalized.headingLevel > 6) {
        throw new Error("Heading level must be an integer from 1 to 6.");
      }
    } else if (raw.level !== undefined && normalized.strict) {
      throw new Error("The 'level' field can only be used with type='heading'.");
    }

    if (normalized.type === "list") {
      if (!(APPEND_BLOCK_LIST_STYLE_VALUES as readonly string[]).includes(normalized.listStyle)) {
        throw new Error(`Invalid list style '${normalized.listStyle}'.`);
      }
      if (normalized.listStyle !== "todo" && raw.checked !== undefined && normalized.strict) {
        throw new Error("The 'checked' field can only be used when list style is 'todo'.");
      }
    } else {
      if (raw.style !== undefined && normalized.strict) {
        throw new Error("The 'style' field can only be used with type='list'.");
      }
      if (raw.checked !== undefined && normalized.strict) {
        throw new Error("The 'checked' field can only be used with type='list' (style='todo').");
      }
    }

    if (normalized.type !== "code") {
      if (raw.language !== undefined && normalized.strict) {
        throw new Error("The 'language' field can only be used with type='code'.");
      }
      if (raw.preview !== undefined && normalized.strict) {
        throw new Error("The 'preview' field can only be used with type='code'.");
      }
      const allowsCaption =
        normalized.type === "bookmark" ||
        normalized.type === "image" ||
        normalized.type === "attachment" ||
        normalized.type === "surface_ref" ||
        normalized.type.startsWith("embed_");
      if (raw.caption !== undefined && !allowsCaption && normalized.strict) {
        throw new Error("The 'caption' field is not valid for this block type.");
      }
    } else if (normalized.language.length > 64) {
      throw new Error("Code language is too long (max 64 chars).");
    }

    if (normalized.type !== "callout" && normalized.strict &&
      (raw.calloutIcon !== undefined || raw.calloutColor !== undefined)) {
      throw new Error("The 'calloutIcon' and 'calloutColor' fields can only be used with type='callout'.");
    }

    if (normalized.type === "divider" && normalized.text.length > 0 && normalized.strict) {
      throw new Error("Divider blocks do not accept text.");
    }

    const requiresUrl = [
      "bookmark",
      "embed_youtube",
      "embed_github",
      "embed_figma",
      "embed_loom",
      "embed_iframe",
    ] as const;
    const urlAllowedTypes = [...requiresUrl] as readonly string[];
    if (urlAllowedTypes.includes(normalized.type)) {
      if (!normalized.url) {
        throw new Error(`${normalized.type} blocks require a non-empty url.`);
      }
    }

    if (normalized.type === "bookmark") {
      if (!(APPEND_BLOCK_BOOKMARK_STYLE_VALUES as readonly string[]).includes(normalized.bookmarkStyle)) {
        throw new Error(`Invalid bookmark style '${normalized.bookmarkStyle}'.`);
      }
    } else {
      if (raw.bookmarkStyle !== undefined && normalized.strict) {
        throw new Error("The 'bookmarkStyle' field can only be used with type='bookmark'.");
      }
      if (raw.url !== undefined && !urlAllowedTypes.includes(normalized.type) && normalized.strict) {
        throw new Error("The 'url' field is not valid for this block type.");
      }
    }

    if (normalized.type === "image" || normalized.type === "attachment") {
      if (!normalized.sourceId) {
        throw new Error(`${normalized.type} blocks require sourceId (use upload_blob first).`);
      }
      if (normalized.type === "attachment" && (!normalized.name || !normalized.mimeType)) {
        throw new Error("attachment blocks require valid name and mimeType.");
      }
    } else if (raw.sourceId !== undefined && normalized.strict) {
      throw new Error("The 'sourceId' field can only be used with type='image' or type='attachment'.");
    } else if (
      (raw.name !== undefined || raw.mimeType !== undefined || raw.embed !== undefined || raw.size !== undefined) &&
      normalized.strict
    ) {
      throw new Error("The 'name'/'mimeType'/'embed'/'size' fields are only valid for image/attachment blocks.");
    }

    if (normalized.type === "latex") {
      if (!normalized.latex && normalized.strict) {
        throw new Error("latex blocks require a non-empty 'latex' value in strict mode.");
      }
    } else if (raw.latex !== undefined && normalized.strict) {
      throw new Error("The 'latex' field can only be used with type='latex'.");
    }

    if (normalized.type === "embed_linked_doc" || normalized.type === "embed_synced_doc") {
      if (!normalized.pageId) {
        throw new Error(`${normalized.type} blocks require pageId.`);
      }
    } else if (raw.pageId !== undefined && normalized.strict) {
      throw new Error("The 'pageId' field can only be used with linked/synced doc embed types.");
    }

    if (normalized.type === "embed_html") {
      if (!normalized.html && !normalized.design && normalized.strict) {
        throw new Error("embed_html blocks require html or design.");
      }
    } else if ((raw.html !== undefined || raw.design !== undefined) && normalized.strict) {
      throw new Error("The 'html'/'design' fields can only be used with type='embed_html'.");
    }

    if (normalized.type === "embed_iframe") {
      if (raw.iframeUrl !== undefined && !normalized.iframeUrl && normalized.strict) {
        throw new Error("embed_iframe iframeUrl cannot be empty when provided.");
      }
    } else if (raw.iframeUrl !== undefined && normalized.strict) {
      throw new Error("The 'iframeUrl' field can only be used with type='embed_iframe'.");
    }

    if (normalized.type === "surface_ref") {
      if (!normalized.reference) {
        throw new Error("surface_ref blocks require 'reference' (target element/block id).");
      }
      if (!normalized.refFlavour) {
        throw new Error("surface_ref blocks require 'refFlavour' (for example affine:frame).");
      }
    } else if ((raw.reference !== undefined || raw.refFlavour !== undefined) && normalized.strict) {
      throw new Error("The 'reference'/'refFlavour' fields can only be used with type='surface_ref'.");
    }

    if (normalized.type === "frame" || normalized.type === "edgeless_text" || normalized.type === "note" || normalized.type === "image") {
      if (!Number.isInteger(normalized.width) || normalized.width < 1 || normalized.width > 10000) {
        throw new Error(`${normalized.type} width must be an integer between 1 and 10000.`);
      }
      if (!Number.isInteger(normalized.height) || normalized.height < 1 || normalized.height > 10000) {
        throw new Error(`${normalized.type} height must be an integer between 1 and 10000.`);
      }
    } else if ((raw.width !== undefined || raw.height !== undefined) && normalized.strict) {
      throw new Error("The 'width'/'height' fields are only valid for frame/edgeless_text/note/image.");
    }

    if (normalized.type !== "frame" && normalized.type !== "note" && raw.background !== undefined && normalized.strict) {
      throw new Error("The 'background' field is only valid for frame/note.");
    }

    if (normalized.type === "table") {
      if (!Number.isInteger(normalized.rows) || normalized.rows < 1 || normalized.rows > MAX_TABLE_ROWS) {
        throw new Error(`table rows must be an integer between 1 and ${MAX_TABLE_ROWS}.`);
      }
      if (!Number.isInteger(normalized.columns) || normalized.columns < 1 || normalized.columns > MAX_TABLE_COLUMNS) {
        throw new Error(`table columns must be an integer between 1 and ${MAX_TABLE_COLUMNS}.`);
      }
      if (normalized.rows * normalized.columns > MAX_TABLE_CELLS) {
        throw new Error(`Table creation supports at most ${MAX_TABLE_CELLS} cells.`);
      }
      if (normalized.tableData) {
        if (!Array.isArray(normalized.tableData) || normalized.tableData.length !== normalized.rows) {
          throw new Error("tableData row count must match table rows.");
        }
        for (const row of normalized.tableData) {
          if (!Array.isArray(row) || row.length !== normalized.columns) {
            throw new Error("tableData column count must match table columns.");
          }
        }
      }
      if (normalized.tableCellDeltas) {
        if (!Array.isArray(normalized.tableCellDeltas) || normalized.tableCellDeltas.length !== normalized.rows) {
          throw new Error("tableCellDeltas row count must match table rows.");
        }
        for (const row of normalized.tableCellDeltas) {
          if (!Array.isArray(row) || row.length !== normalized.columns) {
            throw new Error("tableCellDeltas column count must match table columns.");
          }
        }
      }
    } else if ((raw.rows !== undefined || raw.columns !== undefined) && normalized.strict) {
      throw new Error("The 'rows'/'columns' fields can only be used with type='table'.");
    } else if (raw.tableData !== undefined && normalized.strict) {
      throw new Error("The 'tableData' field can only be used with type='table'.");
    } else if (raw.tableCellDeltas !== undefined && normalized.strict) {
      throw new Error("The 'tableCellDeltas' field can only be used with type='table'.");
    }

    if (normalized.type !== "database" && normalized.type !== "data_view" && raw.viewMode !== undefined && normalized.strict) {
      throw new Error("The 'viewMode' field can only be used with type='database' or type='data_view'.");
    }
  }

  function normalizeAppendBlockInput(parsed: AppendBlockInput): NormalizedAppendBlockInput {
    const strict = parsed.strict !== false;
    const typeInfo = normalizeBlockTypeInput(parsed.type);
    const headingLevelCandidate = parsed.level ?? typeInfo.headingLevelFromAlias ?? 1;
    const headingLevelNumber = Number(headingLevelCandidate);
    const headingLevel = Math.max(1, Math.min(6, headingLevelNumber)) as 1 | 2 | 3 | 4 | 5 | 6;
    const listStyle = typeInfo.listStyleFromAlias ?? parsed.style ?? "bulleted";
    const bookmarkStyle = parsed.bookmarkStyle ?? "horizontal";
    const dataViewMode = parsed.viewMode ?? (typeInfo.type === "data_view" ? "kanban" : "table");
    const language = (parsed.language ?? "txt").trim().toLowerCase() || "txt";
    const placement = normalizePlacement(parsed.placement);
    const { url, iframeUrl, sourceId } = normalizeUrlBearingBlockFields({
      type: typeInfo.type,
      url: parsed.url,
      iframeUrl: parsed.iframeUrl,
      sourceId: parsed.sourceId,
    });
    const pageId = (parsed.pageId ?? "").trim();
    const html = parsed.html ?? "";
    const design = parsed.design ?? "";
    const reference = (parsed.reference ?? "").trim();
    const refFlavour = (parsed.refFlavour ?? "").trim();
    const x = Number.isFinite(parsed.x) ? Math.floor(parsed.x as number) : 0;
    const y = Number.isFinite(parsed.y) ? Math.floor(parsed.y as number) : 0;
    const widthProvided = Number.isFinite(parsed.width);
    const heightProvided = Number.isFinite(parsed.height);
    const width = widthProvided ? Math.max(1, Math.floor(parsed.width as number)) : 100;
    let height = heightProvided ? Math.max(1, Math.floor(parsed.height as number)) : 100;
    // Pre-inflate the stored height so stackAfter'd siblings don't overlap the
    // note before the editor's ResizeObserver corrects it on first render.
    if (typeInfo.type === "note" && !heightProvided && typeof parsed.markdown === "string" && parsed.markdown.length > 0) {
      height = Math.max(height, estimateNoteHeightForMarkdown(parsed.markdown, widthProvided ? width : 400));
    }
    const background: string | { light?: string; dark?: string } =
      typeof parsed.background === "string"
        ? (parsed.background.trim() || "transparent")
        : (parsed.background && typeof parsed.background === "object" ? parsed.background : "transparent");
    const name = (parsed.name ?? "attachment").trim() || "attachment";
    const mimeType = (parsed.mimeType ?? "application/octet-stream").trim() || "application/octet-stream";
    const size = Number.isFinite(parsed.size) ? Math.max(0, Math.floor(parsed.size as number)) : 0;
    const rows = Number.isInteger(parsed.rows) ? (parsed.rows as number) : 3;
    const columns = Number.isInteger(parsed.columns) ? (parsed.columns as number) : 3;
    const latex = (parsed.latex ?? "").trim();
    const tableData = Array.isArray(parsed.tableData) ? parsed.tableData : undefined;
    const tableCellDeltas = Array.isArray(parsed.tableCellDeltas) ? parsed.tableCellDeltas : undefined;
    const textDeltas = Array.isArray(parsed.text) ? parsed.text : undefined;
    const plainText = Array.isArray(parsed.text)
      ? parsed.text.map(delta => delta.insert).join("")
      : parsed.text ?? "";

    const normalized: NormalizedAppendBlockInput = {
      workspaceId: parsed.workspaceId,
      docId: parsed.docId,
      type: typeInfo.type,
      strict,
      placement,
      text: plainText,
      url,
      pageId,
      iframeUrl,
      html,
      design,
      reference,
      refFlavour,
      x,
      y,
      width,
      height,
      background,
      sourceId,
      name,
      mimeType,
      size,
      embed: Boolean(parsed.embed),
      rows,
      columns,
      latex,
      headingLevel,
      listStyle,
      bookmarkStyle,
      dataViewMode,
      checked: Boolean(parsed.checked),
      language,
      preview: parsed.preview,
      calloutIcon: parsed.calloutIcon,
      calloutColor: parsed.calloutColor,
      caption: parsed.caption,
      legacyType: typeInfo.legacyType,
      tableData,
      deltas: textDeltas,
      tableCellDeltas,
      childElementIds: Array.isArray(parsed.childElementIds) ? parsed.childElementIds : undefined,
      stackAfter: parsed.stackAfter,
      padding: Number.isFinite(parsed.padding) ? Math.max(0, Math.floor(parsed.padding as number)) : undefined,
      xProvided: Number.isFinite(parsed.x),
      yProvided: Number.isFinite(parsed.y),
      widthProvided,
      heightProvided,
      markdown: typeof parsed.markdown === "string" ? parsed.markdown : undefined,
    };

    validateNormalizedAppendBlockInput(normalized, parsed);
    return normalized;
  }

  function findBlockById(blocks: Y.Map<any>, blockId: string): Y.Map<any> | null {
    const value = blocks.get(blockId);
    if (value instanceof Y.Map) return value;
    return null;
  }

  function ensureChildrenArray(block: Y.Map<any>): Y.Array<any> {
    const current = block.get("sys:children");
    if (current instanceof Y.Array) return current;
    if (current != null && !(Array.isArray(current) && current.length === 0)) {
      throw new Error("Cannot insert into a block with malformed sys:children.");
    }
    const created = new Y.Array<any>();
    block.set("sys:children", created);
    return created;
  }

  function indexOfChild(children: Y.Array<any>, blockId: string): number {
    let index = -1;
    children.forEach((entry: unknown, i: number) => {
      if (index >= 0) return;
      if (typeof entry === "string") {
        if (entry === blockId) index = i;
        return;
      }
      if (Array.isArray(entry)) {
        for (const child of entry) {
          if (child === blockId) {
            index = i;
            return;
          }
        }
      }
    });
    return index;
  }

  function findParentIdByChild(blocks: Y.Map<any>, childId: string): string | null {
    for (const [id, value] of blocks) {
      if (!(value instanceof Y.Map)) {
        continue;
      }
      const childIds = childIdsFrom(value.get("sys:children"));
      if (childIds.includes(childId)) {
        return String(id);
      }
    }
    return null;
  }

  function resolveBlockParentId(blocks: Y.Map<any>, blockId: string): string | null {
    const block = findBlockById(blocks, blockId);
    if (!block) {
      return null;
    }
    const rawParentId = block.get("sys:parent");
    if (typeof rawParentId === "string" && rawParentId.trim().length > 0) {
      return rawParentId;
    }
    // AFFiNE UI commonly stores sys:parent as null and derives hierarchy from sys:children.
    return findParentIdByChild(blocks, blockId);
  }

  /** Resolve the parent block, child array and insert index for a placement. */
  function resolveInsertContext(
    blocks: Y.Map<any>,
    normalized: Pick<
      NormalizedAppendBlockInput,
      "placement" | "strict" | "type" | "xProvided" | "yProvided" | "widthProvided" | "heightProvided"
    >,
  ): {
    parentId: string;
    parentBlock: Y.Map<any>;
    children: Y.Array<any>;
    insertIndex: number;
  } {
    const placement = normalized.placement;
    let parentId: string | undefined;
    let referenceBlockId: string | undefined;
    let mode: "append" | "index" | "after" | "before" = "append";

    if (placement?.afterBlockId) {
      mode = "after";
      referenceBlockId = placement.afterBlockId;
      const referenceBlock = findBlockById(blocks, referenceBlockId);
      if (!referenceBlock) throw new Error(`placement.afterBlockId '${referenceBlockId}' was not found.`);
      const refParentId = resolveBlockParentId(blocks, referenceBlockId);
      if (!refParentId) {
        throw new Error(`Block '${referenceBlockId}' has no parent.`);
      }
      parentId = refParentId;
    } else if (placement?.beforeBlockId) {
      mode = "before";
      referenceBlockId = placement.beforeBlockId;
      const referenceBlock = findBlockById(blocks, referenceBlockId);
      if (!referenceBlock) throw new Error(`placement.beforeBlockId '${referenceBlockId}' was not found.`);
      const refParentId = resolveBlockParentId(blocks, referenceBlockId);
      if (!refParentId) {
        throw new Error(`Block '${referenceBlockId}' has no parent.`);
      }
      parentId = refParentId;
    } else if (placement?.parentId) {
      mode = placement.index !== undefined ? "index" : "append";
      parentId = placement.parentId;
    }

    if (!parentId) {
      if (normalized.type === "frame" || normalized.type === "edgeless_text") {
        parentId = ensureSurfaceBlock(blocks);
      } else if (normalized.type === "note") {
        parentId = findBlockIdByFlavour(blocks, "affine:page") || undefined;
        if (!parentId) {
          throw new Error("Document has no page block; unable to insert note.");
        }
      } else if (
        normalized.type === "image" &&
        (normalized.xProvided ||
          normalized.yProvided ||
          normalized.widthProvided ||
          normalized.heightProvided)
      ) {
        // A positioned image is an edgeless element; AFFiNE stores those as
        // children of the surface block, not inside a note.
        parentId = ensureSurfaceBlock(blocks);
      } else {
        parentId = ensureNoteBlock(blocks);
      }
    }
    const parentBlock = findBlockById(blocks, parentId);
    if (!parentBlock) {
      throw new Error(`Target parent block '${parentId}' was not found.`);
    }
    const parentFlavour = parentBlock.get("sys:flavour");
    if (parentFlavour === "affine:database" && !["paragraph", "heading", "quote"].includes(normalized.type)) {
      throw new Error("Database rows must be paragraph blocks. Use add_database_row to create a row with cells.");
    }
    if (normalized.strict) {
      if (parentFlavour === "affine:page" && normalized.type !== "note") {
        throw new Error(`Cannot append '${normalized.type}' directly under 'affine:page'.`);
      }
      if (
        parentFlavour === "affine:surface" &&
        normalized.type !== "frame" &&
        normalized.type !== "edgeless_text" &&
        normalized.type !== "image"
      ) {
        throw new Error(`Cannot append '${normalized.type}' directly under 'affine:surface'.`);
      }
      if (normalized.type === "note" && parentFlavour !== "affine:page") {
        throw new Error("note blocks must be appended under affine:page.");
      }
      if (
        (normalized.type === "frame" || normalized.type === "edgeless_text") &&
        parentFlavour !== "affine:surface"
      ) {
        throw new Error(`${normalized.type} blocks must be appended under affine:surface.`);
      }
    }

    const children = ensureChildrenArray(parentBlock);
    let insertIndex = children.length;
    if (mode === "after" || mode === "before") {
      const idx = indexOfChild(children, referenceBlockId as string);
      if (idx < 0) {
        throw new Error(`Reference block '${referenceBlockId}' is not a child of parent '${parentId}'.`);
      }
      insertIndex = mode === "after" ? idx + 1 : idx;
    } else if (mode === "index") {
      const requestedIndex = placement?.index ?? children.length;
      if (requestedIndex > children.length && normalized.strict) {
        throw new Error(`placement.index ${requestedIndex} is out of range (max ${children.length}).`);
      }
      insertIndex = Math.min(requestedIndex, children.length);
    }

    return { parentId, parentBlock, children, insertIndex };
  }

  function firstCalloutParagraph(blocks: Y.Map<any>, callout: Y.Map<any>) {
    for (const id of childIdsFrom(callout.get("sys:children"))) {
      const child = findBlockById(blocks, id);
      if (child?.get("sys:flavour") === "affine:paragraph") return { id, block: child };
    }
  }

  function createCalloutParagraph(text: string | TextDelta[]): { blockId: string; block: Y.Map<any> } {
    const blockId = generateId();
    const block = new Y.Map<any>();
    setSysFields(block, blockId, "affine:paragraph");
    block.set("sys:parent", null);
    block.set("sys:children", new Y.Array<string>());
    block.set("prop:type", "text");
    block.set("prop:text", makeText(text));
    return { blockId, block };
  }

  // AFFiNE v0.27.3 callout-model.ts defines IconData and backgroundColorName.
  // BlockSuite's flat-native-y/y-map-updater.ts stores icon members as dot keys.
  // Older MCP-created callouts can instead store the icon in one object.
  function readCalloutAppearance(block: Y.Map<any>): { calloutIcon: string | null; calloutColor: string | null } {
    const storedIcon: unknown = block.get("prop:icon");
    const legacy = storedIcon instanceof Y.Map ? storedIcon.toJSON() : storedIcon;
    const icon = block.has("prop:icon.type") || block.has("prop:icon.unicode")
      ? { type: block.get("prop:icon.type"), unicode: block.get("prop:icon.unicode") }
      : legacy;
    return {
      calloutIcon: isPlainObjectRecord(icon) && icon.type === "emoji" ? asStringOrNull(icon.unicode) : null,
      calloutColor: asStringOrNull(block.get("prop:backgroundColorName")),
    };
  }

  function writeCalloutIcon(block: Y.Map<any>, unicode: string): void {
    block.set("prop:icon.type", "emoji");
    block.set("prop:icon.unicode", unicode);
  }

  function blockSnapshot(blocks: Y.Map<any>, blockId: string, includeCalloutBody = false): Record<string, unknown> | null {
    const block = findBlockById(blocks, blockId);
    if (!block) return null;

    const rawFlavour = block.get("sys:flavour");
    const textBlock = includeCalloutBody && rawFlavour === "affine:callout"
      ? firstCalloutParagraph(blocks, block)?.block ?? block
      : block;
    const rawText = textBlock.get("prop:text");
    const rawType = block.get("prop:type");
    const rawChecked = block.get("prop:checked");
    const rawLanguage = block.get("prop:language");
    const rawPreview = block.get("prop:preview");
    const deltas = richTextValueToDeltas(rawText);
    return {
      id: blockId,
      parentId: resolveBlockParentId(blocks, blockId),
      flavour: typeof rawFlavour === "string" ? rawFlavour : null,
      type: typeof rawType === "string" ? rawType : null,
      text: deltas === null ? null : asBlockText(rawText),
      deltas: deltas ?? [],
      checked: typeof rawChecked === "boolean" ? rawChecked : null,
      language: typeof rawLanguage === "string" ? rawLanguage : null,
      preview: typeof rawPreview === "boolean" ? rawPreview : null,
      ...(rawFlavour === "affine:callout" ? readCalloutAppearance(block) : {}),
      childIds: childIdsFrom(block.get("sys:children")),
    };
  }

  function editableBlockType(block: Y.Map<any>): Exclude<BlockEditType, "callout"> | null {
    const flavour = block.get("sys:flavour");
    if (flavour === "affine:list") return "list";
    if (flavour === "affine:code") return "code";
    if (flavour !== "affine:paragraph") return null;

    const type = block.get("prop:type");
    if (type === "quote") return "quote";
    if (typeof type === "string" && /^h[1-6]$/.test(type)) return "heading";
    return "paragraph";
  }

  function createDatabaseViewColumn(columnId: string, width: number = 200, hide: boolean = false): Y.Map<any> {
    const column = new Y.Map<any>();
    column.set("id", columnId);
    column.set("width", width);
    column.set("hide", hide);
    return column;
  }

  function replaceSelectColumnOptions(column: Y.Map<any>, options: string[]): void {
    let data = column.get("data");
    if (!(data instanceof Y.Map)) {
      data = new Y.Map<any>();
      column.set("data", data);
    }

    let rawOptions = data.get("options");
    if (!(rawOptions instanceof Y.Array)) {
      rawOptions = new Y.Array<any>();
      data.set("options", rawOptions);
    } else if (rawOptions.length > 0) {
      rawOptions.delete(0, rawOptions.length);
    }

    options.forEach((value, index) => {
      const option = new Y.Map<any>();
      option.set("id", generateId());
      option.set("value", value);
      option.set("color", SELECT_COLORS[index % SELECT_COLORS.length]);
      rawOptions.push([option]);
    });
  }

  /**
   * Default property data for a new database column, mirroring BlockSuite's
   * `propertyData.default()` per property type. AFFiNE's cell renderers read
   * `column.data` without a fallback (number reads `data.decimal`/`data.format`,
   * select/multi-select read `data.options`), so a column without `data`
   * renders blank cells even though the cell values are stored correctly.
   * See blocksuite/affine/data-view/src/property-presets/number/define.ts and
   * select/define.ts, multi-select/define.ts.
   */
  function createDefaultDatabaseColumnData(type: string, options: string[] = []): Y.Map<any> {
    const data = new Y.Map<any>();
    if (type === "number") {
      data.set("decimal", 0);
      data.set("format", "number");
    } else if (type === "select" || type === "multi-select") {
      if (options.some(option => !option.trim()) || new Set(options).size !== options.length) {
        throw new Error("Select option labels must be nonblank and unique.");
      }
      const rawOptions = new Y.Array<any>();
      options.forEach((value, index) => {
        const option = new Y.Map<any>();
        option.set("id", generateId());
        option.set("value", value);
        option.set("color", SELECT_COLORS[index % SELECT_COLORS.length]);
        rawOptions.push([option]);
      });
      data.set("options", rawOptions);
    }
    return data;
  }

  function createDatabaseColumnDefinition(input: {
    id: string;
    name: string;
    type: string;
    width?: number;
    options?: string[];
  }): Y.Map<any> {
    const column = new Y.Map<any>();
    column.set("id", input.id);
    column.set("name", input.name);
    column.set("type", input.type);
    column.set("width", input.width ?? 200);
    column.set("data", createDefaultDatabaseColumnData(input.type, input.options));
    return column;
  }

  function addDatabaseColumnToBlock(dbBlock: Y.Map<any>, spec: DatabaseIntentColumnSpec): string {
    const columns = dbBlock.get("prop:columns");
    if (!(columns instanceof Y.Array)) {
      throw new Error("Database has no columns array");
    }

    const currentDefs = readColumnDefs(dbBlock);
    const existing = currentDefs.find(column => column.name === spec.name);
    if (existing) {
      if (existing.type !== spec.type) {
        throw new Error(`Column '${spec.name}' already exists with type '${existing.type}'`);
      }
      return existing.id;
    }

    const columnId = generateId();
    columns.push([createDatabaseColumnDefinition({
      id: columnId,
      name: spec.name,
      type: spec.type,
      width: spec.width,
      options: spec.options,
    })]);

    const views = dbBlock.get("prop:views");
    if (views instanceof Y.Array) {
      views.forEach((view: any) => {
        if (!(view instanceof Y.Map)) {
          return;
        }
        const viewColumns = view.get("columns");
        if (!(viewColumns instanceof Y.Array)) {
          return;
        }
        const viewColumn = new Y.Map<any>();
        viewColumn.set("id", columnId);
        viewColumn.set("hide", false);
        viewColumn.set("width", spec.width ?? 200);
        viewColumns.push([viewColumn]);
      });
    }

    return columnId;
  }

  function createPresetBackedDataViewBlock(
    blockId: string,
    titleText: string,
    viewMode: AppendBlockDataViewMode,
    blockType: string,
  ): { blockId: string; block: Y.Map<any>; flavour: string; blockType: string } {
    const block = new Y.Map<any>();
    setSysFields(block, blockId, "affine:database");
    block.set("sys:parent", null);
    block.set("sys:children", new Y.Array<string>());
    block.set("prop:title", makeText(titleText));
    block.set("prop:cells", new Y.Map<any>());
    block.set("prop:comments", undefined);

    const titleColumnId = generateId();
    const columns = new Y.Array<any>();
    columns.push([createDatabaseColumnDefinition({
      id: titleColumnId,
      name: "Title",
      type: "title",
      width: 320,
    })]);

    const viewColumns = new Y.Array<any>();
    viewColumns.push([createDatabaseViewColumn(titleColumnId, 320, false)]);
    const header = {
      titleColumn: titleColumnId,
      iconColumn: "type",
    };

    let groupBy: Record<string, string> | null = null;
    let groupProperties: unknown[] | null = null;

    if (viewMode === "kanban") {
      const statusColumnId = generateId();
      columns.push([createDatabaseColumnDefinition({
        id: statusColumnId,
        name: "Status",
        type: "select",
        options: ["Todo", "In Progress", "Done"],
      })]);
      viewColumns.push([createDatabaseViewColumn(statusColumnId, 200, false)]);
      groupBy = {
        columnId: statusColumnId,
        name: "select",
        type: "groupBy",
      };
      groupProperties = [];
    }

    const view = new Y.Map<any>();
    view.set("id", generateId());
    view.set("name", viewMode === "kanban" ? "Kanban View" : "Table View");
    view.set("mode", viewMode);
    view.set("columns", viewColumns);
    view.set("filter", { type: "group", op: "and", conditions: [] });
    if (groupBy) {
      view.set("groupBy", groupBy);
    } else {
      view.set("groupBy", null);
    }
    if (groupProperties) {
      view.set("groupProperties", groupProperties);
    }
    view.set("sort", null);
    view.set("header", header);

    const views = new Y.Array<any>();
    views.push([view]);

    block.set("prop:columns", columns);
    block.set("prop:views", views);

    return {
      blockId,
      block,
      flavour: "affine:database",
      blockType,
    };
  }

  /** Allocate a shared canvas layer key, keeping new frames behind their contents.
   * Mirrors AFFiNE v0.27.4 blocksuite/framework/std/src/gfx/layer.ts generateIndex.
   */
  function nextCanvasBlockIndex(blocks: Y.Map<any>, reverse = false): string {
    const surface = getSurfaceElementsValueMap(blocks, { create: false });
    const surfaceId = findBlockIdByFlavour(blocks, "affine:surface");
    const surfaceChildren = new Set(surfaceId
      ? childIdsFrom(findBlockById(blocks, surfaceId)?.get("sys:children"))
      : []);
    let boundary: string | null = null;
    const include = (index: unknown) => {
      if (typeof index !== "string" || !index) return;
      if (boundary === null || (reverse ? index < boundary : index > boundary)) boundary = index;
    };
    for (const [id, block] of blocks) {
      if (!(block instanceof Y.Map)) continue;
      if (block.get("sys:flavour") === "affine:note" || surfaceChildren.has(String(id))) {
        include(block.get("prop:index"));
      }
    }
    for (const element of surface?.value.values() ?? []) {
      if (element instanceof Y.Map) include(element.get("index"));
    }
    return reverse ? generateKeyBetween(null, boundary) : generateKeyBetween(boundary, null);
  }

  /** Append after existing frame presentation keys without changing their layer order.
   * Mirrors AFFiNE v0.27.4 blocksuite/affine/blocks/frame/src/frame-manager.ts.
   */
  function nextFramePresentationIndex(blocks: Y.Map<any>): string {
    let lastIndex: string | null = null;
    for (const block of blocks.values()) {
      if (!(block instanceof Y.Map) || block.get("sys:flavour") !== "affine:frame") continue;
      // AFFiNE materializes a missing key as an a0-prefixed default on load.
      // Append after those legacy frames without writing defaults into them.
      const stored = block.get("prop:presentationIndex");
      const index = typeof stored === "string" && stored ? stored : "a0";
      if (lastIndex === null || index > lastIndex) {
        lastIndex = index;
      }
    }
    return generateKeyBetween(lastIndex, null);
  }

  /** Create a BlockSuite block map for an append request. */
  function createBlock(normalized: NormalizedAppendBlockInput, blocks: Y.Map<any>, parentFlavour: unknown): {
    blockId: string;
    block: Y.Map<any>;
    flavour: string;
    blockType?: string;
    extraBlocks?: Array<{ blockId: string; block: Y.Map<any> }>;
  } {
    const blockId = generateId();
    const block = new Y.Map<any>();
    const content = normalized.text;
    const nextIndex = () => normalized.type === "note" || parentFlavour === "affine:surface"
      ? nextCanvasBlockIndex(blocks, normalized.type === "frame")
      : "a0";
    // Keep parity with AFFiNE UI-created docs: sys:parent stays null and hierarchy is represented by sys:children.

    switch (normalized.type) {
      case "paragraph":
      case "heading":
      case "quote": {
        setSysFields(block, blockId, "affine:paragraph");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        const blockType =
          normalized.type === "heading"
            ? (`h${normalized.headingLevel}` as const)
            : normalized.type === "quote"
              ? "quote"
              : "text";
        block.set("prop:type", blockType);
        block.set("prop:text", makeText(normalized.deltas ?? content));
        return { blockId, block, flavour: "affine:paragraph", blockType };
      }
      case "list": {
        setSysFields(block, blockId, "affine:list");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:type", normalized.listStyle);
        block.set("prop:checked", normalized.listStyle === "todo" ? normalized.checked : false);
        block.set("prop:text", makeText(normalized.deltas ?? content));
        return { blockId, block, flavour: "affine:list", blockType: normalized.listStyle };
      }
      case "code": {
        setSysFields(block, blockId, "affine:code");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:language", normalized.language);
        if (normalized.preview !== undefined) {
          block.set("prop:preview", normalized.preview);
        }
        if (normalized.caption) {
          block.set("prop:caption", normalized.caption);
        }
        block.set("prop:text", makeText(normalized.deltas ?? content));
        return { blockId, block, flavour: "affine:code" };
      }
      case "divider": {
        setSysFields(block, blockId, "affine:divider");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        return { blockId, block, flavour: "affine:divider" };
      }
      case "callout": {
        setSysFields(block, blockId, "affine:callout");
        block.set("sys:parent", null);
        const calloutChildren = new Y.Array<string>();
        const paragraph = createCalloutParagraph(normalized.deltas ?? content);
        calloutChildren.push([paragraph.blockId]);
        block.set("sys:children", calloutChildren);
        writeCalloutIcon(block, normalized.calloutIcon ?? "💡");
        block.set("prop:backgroundColorName", normalized.calloutColor ?? "grey");
        return {
          blockId,
          block,
          flavour: "affine:callout",
          extraBlocks: [paragraph],
        };
      }
      case "latex": {
        setSysFields(block, blockId, "affine:latex");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:xywh", "[0,0,16,16]");
        block.set("prop:index", nextIndex());
        block.set("prop:lockedBySelf", false);
        block.set("prop:scale", 1);
        block.set("prop:rotate", 0);
        block.set("prop:latex", normalized.latex);
        return { blockId, block, flavour: "affine:latex" };
      }
      case "table": {
        setSysFields(block, blockId, "affine:table");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());

        // AFFiNE reads table props as flat dot-notation keys on the block Y.Map:
        //   prop:rows.{rowId}.rowId, prop:rows.{rowId}.order
        //   prop:columns.{colId}.columnId, prop:columns.{colId}.order
        //   prop:cells.{rowId}:{colId}.text  (Y.Text, NOT a nested Y.Map)
        // Using nested Y.Maps (the old approach) causes cells to be invisible in the UI.
        const rowIds: string[] = [];
        const columnIds: string[] = [];
        const tableData = normalized.tableData ?? [];

        // Row/column `order` must be valid fractional-indexing keys. AFFiNE's
        // editor computes the next order with generateKeyBetween(prevOrder, ...)
        // when inserting a row/column; plain strings like "r0000" render but make
        // that call throw "invalid order key", so rows/columns cannot be added in
        // the UI. Use real keys (a0, a1, ...) so insertion works.
        const rowOrders = generateNKeysBetween(null, null, normalized.rows);
        const columnOrders = generateNKeysBetween(null, null, normalized.columns);

        for (let i = 0; i < normalized.rows; i++) {
          const rowId = generateId();
          block.set(`prop:rows.${rowId}.rowId`, rowId);
          block.set(`prop:rows.${rowId}.order`, rowOrders[i]);
          rowIds.push(rowId);
        }
        for (let i = 0; i < normalized.columns; i++) {
          const columnId = generateId();
          block.set(`prop:columns.${columnId}.columnId`, columnId);
          block.set(`prop:columns.${columnId}.order`, columnOrders[i]);
          columnIds.push(columnId);
        }
        for (let rowIndex = 0; rowIndex < rowIds.length; rowIndex += 1) {
          const rowId = rowIds[rowIndex];
          const isHeader = rowIndex === 0;
          for (let columnIndex = 0; columnIndex < columnIds.length; columnIndex += 1) {
            const columnId = columnIds[columnIndex];
            const cellText = tableData[rowIndex]?.[columnIndex] ?? "";
            const cellDeltas = normalized.tableCellDeltas?.[rowIndex]?.[columnIndex];
            const cellYText = makeTableCellText(
              cellDeltas ?? cellText,
              isHeader,
            );
            block.set(`prop:cells.${rowId}:${columnId}.text`, cellYText);
          }
        }

        block.set("prop:comments", undefined);
        block.set("prop:textAlign", undefined);
        return { blockId, block, flavour: "affine:table" };
      }
      case "bookmark": {
        setSysFields(block, blockId, "affine:bookmark");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:style", normalized.bookmarkStyle);
        block.set("prop:url", normalized.url);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:description", null);
        block.set("prop:icon", null);
        block.set("prop:image", null);
        block.set("prop:title", null);
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:index", nextIndex());
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:footnoteIdentifier", null);
        return { blockId, block, flavour: "affine:bookmark" };
      }
      case "image": {
        setSysFields(block, blockId, "affine:image");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:caption", normalized.caption ?? "");
        block.set("prop:sourceId", normalized.sourceId);
        const imagePlaced =
          normalized.xProvided ||
          normalized.yProvided ||
          normalized.widthProvided ||
          normalized.heightProvided;
        // Positioned images need a rendered size: fall back to the same 100x100
        // defaults used by prop:xywh so bounds and dimensions never disagree.
        const imageWidth = imagePlaced ? (normalized.widthProvided ? normalized.width : 100) : 0;
        const imageHeight = imagePlaced ? (normalized.heightProvided ? normalized.height : 100) : 0;
        block.set("prop:width", imageWidth);
        block.set("prop:height", imageHeight);
        block.set("prop:size", normalized.size || -1);
        block.set(
          "prop:xywh",
          imagePlaced
            ? formatXywhString(normalized.x, normalized.y, imageWidth, imageHeight)
            : "[0,0,0,0]",
        );
        block.set("prop:index", nextIndex());
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        return { blockId, block, flavour: "affine:image" };
      }
      case "attachment": {
        setSysFields(block, blockId, "affine:attachment");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:name", normalized.name);
        block.set("prop:size", normalized.size);
        block.set("prop:type", normalized.mimeType);
        block.set("prop:sourceId", normalized.sourceId);
        block.set("prop:caption", normalized.caption ?? undefined);
        block.set("prop:embed", normalized.embed);
        block.set("prop:style", "horizontalThin");
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:footnoteIdentifier", null);
        return { blockId, block, flavour: "affine:attachment" };
      }
      case "embed_youtube": {
        setSysFields(block, blockId, "affine:embed-youtube");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "video");
        block.set("prop:url", normalized.url);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:image", null);
        block.set("prop:title", null);
        block.set("prop:description", null);
        block.set("prop:creator", null);
        block.set("prop:creatorUrl", null);
        block.set("prop:creatorImage", null);
        block.set("prop:videoId", null);
        return { blockId, block, flavour: "affine:embed-youtube" };
      }
      case "embed_github": {
        setSysFields(block, blockId, "affine:embed-github");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "horizontal");
        block.set("prop:owner", "");
        block.set("prop:repo", "");
        block.set("prop:githubType", "issue");
        block.set("prop:githubId", "");
        block.set("prop:url", normalized.url);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:image", null);
        block.set("prop:status", null);
        block.set("prop:statusReason", null);
        block.set("prop:title", null);
        block.set("prop:description", null);
        block.set("prop:createdAt", null);
        block.set("prop:assignees", null);
        return { blockId, block, flavour: "affine:embed-github" };
      }
      case "embed_figma": {
        setSysFields(block, blockId, "affine:embed-figma");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "figma");
        block.set("prop:url", normalized.url);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:title", null);
        block.set("prop:description", null);
        return { blockId, block, flavour: "affine:embed-figma" };
      }
      case "embed_loom": {
        setSysFields(block, blockId, "affine:embed-loom");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "video");
        block.set("prop:url", normalized.url);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:image", null);
        block.set("prop:title", null);
        block.set("prop:description", null);
        block.set("prop:videoId", null);
        return { blockId, block, flavour: "affine:embed-loom" };
      }
      case "embed_html": {
        setSysFields(block, blockId, "affine:embed-html");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "html");
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:html", normalized.html || undefined);
        block.set("prop:design", normalized.design || undefined);
        return { blockId, block, flavour: "affine:embed-html" };
      }
      case "embed_linked_doc": {
        setSysFields(block, blockId, "affine:embed-linked-doc");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "horizontal");
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:pageId", normalized.pageId);
        block.set("prop:title", undefined);
        block.set("prop:description", undefined);
        block.set("prop:footnoteIdentifier", null);
        return { blockId, block, flavour: "affine:embed-linked-doc" };
      }
      case "embed_synced_doc": {
        setSysFields(block, blockId, "affine:embed-synced-doc");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,800,100]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:rotate", 0);
        block.set("prop:style", "syncedDoc");
        block.set("prop:caption", normalized.caption ?? undefined);
        block.set("prop:pageId", normalized.pageId);
        block.set("prop:scale", undefined);
        block.set("prop:preFoldHeight", undefined);
        block.set("prop:title", undefined);
        block.set("prop:description", undefined);
        return { blockId, block, flavour: "affine:embed-synced-doc" };
      }
      case "embed_iframe": {
        setSysFields(block, blockId, "affine:embed-iframe");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:index", nextIndex());
        block.set("prop:xywh", "[0,0,0,0]");
        block.set("prop:lockedBySelf", false);
        block.set("prop:scale", 1);
        block.set("prop:url", normalized.url);
        block.set("prop:iframeUrl", normalized.iframeUrl || normalized.url);
        block.set("prop:width", undefined);
        block.set("prop:height", undefined);
        block.set("prop:caption", normalized.caption ?? null);
        block.set("prop:title", null);
        block.set("prop:description", null);
        return { blockId, block, flavour: "affine:embed-iframe" };
      }
      case "database": {
        if (normalized.dataViewMode === "kanban") {
          return createPresetBackedDataViewBlock(blockId, normalized.text, "kanban", "database_kanban");
        }
        setSysFields(block, blockId, "affine:database");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        // Create a default table view so AFFiNE UI renders the database
        const defaultView = new Y.Map<any>();
        defaultView.set("id", generateId());
        defaultView.set("name", "Table View");
        defaultView.set("mode", "table");
        defaultView.set("columns", new Y.Array<any>());
        defaultView.set("filter", { type: "group", op: "and", conditions: [] });
        defaultView.set("groupBy", null);
        defaultView.set("sort", null);
        defaultView.set("header", { titleColumn: null, iconColumn: null });
        const views = new Y.Array<any>();
        views.push([defaultView]);
        block.set("prop:views", views);
        block.set("prop:title", makeText(content));
        block.set("prop:cells", new Y.Map<any>());
        block.set("prop:columns", new Y.Array<any>());
        block.set("prop:comments", undefined);
        return { blockId, block, flavour: "affine:database" };
      }
      case "data_view": {
        return createPresetBackedDataViewBlock(blockId, normalized.text, normalized.dataViewMode, `data_view_${normalized.dataViewMode}`);
      }
      case "surface_ref": {
        setSysFields(block, blockId, "affine:surface-ref");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:reference", normalized.reference);
        block.set("prop:caption", normalized.caption ?? "");
        block.set("prop:refFlavour", normalized.refFlavour);
        block.set("prop:comments", undefined);
        return { blockId, block, flavour: "affine:surface-ref" };
      }
      case "frame": {
        setSysFields(block, blockId, "affine:frame");
        block.set("sys:parent", null);
        block.set("sys:children", new Y.Array<string>());
        block.set("prop:title", makeText(content || "Frame"));
        // 'transparent' matches FrameBlockSchema; any other value renders as a
        // solid fill (the border is separate).
        block.set("prop:background", normalized.background ?? "transparent");
        block.set("prop:xywh", formatXywhString(normalized.x, normalized.y, normalized.width, normalized.height));
        block.set("prop:index", nextIndex());
        const childIds = new Y.Map<boolean>();
        for (const id of normalized._frameOwnedIds ?? []) childIds.set(id, true);
        block.set("prop:childElementIds", childIds);
        block.set("prop:presentationIndex", nextFramePresentationIndex(blocks));
        block.set("prop:lockedBySelf", false);
        return { blockId, block, flavour: "affine:frame" };
      }
      case "edgeless_text": {
        setSysFields(block, blockId, "affine:edgeless-text");
        block.set("sys:parent", null);
        const edgelessTextChildren = new Y.Array<string>();
        block.set("prop:xywh", formatXywhString(normalized.x, normalized.y, normalized.width, normalized.height));
        block.set("prop:index", nextIndex());
        block.set("prop:lockedBySelf", false);
        block.set("prop:scale", 1);
        block.set("prop:rotate", 0);
        block.set("prop:hasMaxWidth", false);
        block.set("prop:comments", undefined);
        // Theme-adaptive token so canvas text stays legible in dark mode.
        block.set("prop:color", "--affine-text-primary-color");
        block.set("prop:fontFamily", "Inter");
        block.set("prop:fontStyle", "normal");
        block.set("prop:fontWeight", "regular");
        block.set("prop:textAlign", "left");
        const edgelessTextExtraBlocks: Array<{ blockId: string; block: Y.Map<any> }> = [];
        if (content || normalized.deltas?.some(delta => delta.insert.length > 0)) {
          const paraId = generateId();
          const para = new Y.Map<any>();
          setSysFields(para, paraId, "affine:paragraph");
          para.set("sys:parent", null);
          para.set("sys:children", new Y.Array<string>());
          para.set("prop:type", "text");
          para.set("prop:text", makeText(normalized.deltas ?? content));
          edgelessTextChildren.push([paraId]);
          edgelessTextExtraBlocks.push({ blockId: paraId, block: para });
        }
        block.set("sys:children", edgelessTextChildren);
        return { blockId, block, flavour: "affine:edgeless-text", extraBlocks: edgelessTextExtraBlocks };
      }
      case "note": {
        setSysFields(block, blockId, "affine:note");
        block.set("sys:parent", null);
        const noteChildren = new Y.Array<string>();
        block.set("prop:xywh", formatXywhString(normalized.x, normalized.y, normalized.width, normalized.height));
        // BlockSuite reads the adaptive-bg case as a Y.Map; a plain JS object
        // would serialize to a JSON string and break theme switching.
        const bg = normalized.background;
        if (bg && typeof bg === "object" && !Array.isArray(bg) && ("light" in bg || "dark" in bg)) {
          const bgMap = new Y.Map<any>();
          if (typeof (bg as any).light === "string") bgMap.set("light", (bg as any).light);
          if (typeof (bg as any).dark === "string") bgMap.set("dark", (bg as any).dark);
          block.set("prop:background", bgMap);
        } else {
          block.set("prop:background", bg);
        }
        block.set("prop:index", nextIndex());
        block.set("prop:lockedBySelf", false);
        block.set("prop:hidden", false);
        block.set("prop:displayMode", "both");
        const edgeless = new Y.Map<any>();
        const style = new Y.Map<any>();
        style.set("borderRadius", 8);
        style.set("borderSize", 1);
        style.set("borderStyle", "solid");
        style.set("shadowType", "none");
        edgeless.set("style", style);
        block.set("prop:edgeless", edgeless);
        block.set("prop:comments", undefined);
        const noteExtraBlocks: Array<{ blockId: string; block: Y.Map<any> }> = [];
        if (content || normalized.deltas?.some(delta => delta.insert.length > 0)) {
          const paraId = generateId();
          const para = new Y.Map<any>();
          setSysFields(para, paraId, "affine:paragraph");
          para.set("sys:parent", null);
          para.set("sys:children", new Y.Array<string>());
          para.set("prop:type", "text");
          para.set("prop:text", makeText(normalized.deltas ?? content));
          noteChildren.push([paraId]);
          noteExtraBlocks.push({ blockId: paraId, block: para });
        }
        block.set("sys:children", noteChildren);
        return { blockId, block, flavour: "affine:note", extraBlocks: noteExtraBlocks };
      }
    }
  }

  function resolveBlockBoundAsBound(blocks: Y.Map<any>, blockId: string): Bound | null {
    const b = blocks.get(blockId);
    if (b instanceof Y.Map) {
      const xywh = parseXywhString(b.get("prop:xywh"));
      if (xywh) return { x: xywh.x, y: xywh.y, w: xywh.width, h: xywh.height };
    }
    return null;
  }

  function resolveEdgelessLayoutHints(
    blocks: Y.Map<any>,
    normalized: NormalizedAppendBlockInput
  ): void {
    const defaultPadding = normalized.padding ?? 40;
    let placed = false;

    if (normalized.stackAfter) {
      const idList = Array.isArray(normalized.stackAfter.blockId)
        ? normalized.stackAfter.blockId
        : [normalized.stackAfter.blockId];
      const direction = normalized.stackAfter.direction ?? "down";
      const missing: string[] = [];
      const bounds: Bound[] = [];
      for (const id of idList) {
        const b = resolveBlockBoundAsBound(blocks, id);
        if (!b) missing.push(id);
        else bounds.push(b);
      }
      const ref = pickFurthestInDirection(bounds, direction);
      if (!ref) {
        throw new Error(
          `stackAfter: no blockIds resolved to xywh. Missing: ${JSON.stringify(missing)}`
        );
      }
      // Gap precedence: explicit `gap` > explicit `padding` > direction default
      // (horizontal larger because notes are wide-short and tight sideways).
      const isHorizontal = direction === "left" || direction === "right";
      const directionDefaultGap = isHorizontal ? DEFAULT_STACK_GAP_HORIZONTAL : DEFAULT_STACK_GAP_VERTICAL;
      const gap = normalized.stackAfter.gap
        ?? (normalized.padding !== undefined ? normalized.padding : directionDefaultGap);
      // Center on the anchor group's orthogonal-axis union; caller x/y wins.
      const isVertical = direction === "down" || direction === "up";
      let preserveX: number | undefined;
      let preserveY: number | undefined;
      if (normalized.xProvided === true) {
        preserveX = normalized.x;
      } else if (isVertical) {
        const minX = bounds.reduce((m, b) => Math.min(m, b.x), Infinity);
        const maxX = bounds.reduce((m, b) => Math.max(m, b.x + b.w), -Infinity);
        preserveX = Math.round((minX + maxX) / 2 - normalized.width / 2);
      }
      if (normalized.yProvided === true) {
        preserveY = normalized.y;
      } else if (!isVertical) {
        const minY = bounds.reduce((m, b) => Math.min(m, b.y), Infinity);
        const maxY = bounds.reduce((m, b) => Math.max(m, b.y + b.h), -Infinity);
        preserveY = Math.round((minY + maxY) / 2 - normalized.height / 2);
      }
      const { x, y } = stackRelativeTo(
        ref,
        { w: normalized.width, h: normalized.height },
        { direction, gap, preserveX, preserveY }
      );
      normalized.x = x;
      normalized.y = y;
      placed = true;
    }

    // prop:childElementIds accepts both surface-element ids and block ids —
    // that's what the editor writes when you drag a note into a frame.
    if (normalized.type === "frame" && normalized.childElementIds && normalized.childElementIds.length > 0) {
      const surfaceCtx = getSurfaceElementsValueMap(blocks, { create: false });
      const surfaceValueMap = surfaceCtx?.value;
      const ownedIds: string[] = [];
      const missing: string[] = [];
      const kids: Bound[] = [];
      for (const id of normalized.childElementIds) {
        const resolved = resolveChildBound(surfaceValueMap, blocks, id);
        if (resolved.kind === "missing") {
          missing.push(id);
        } else {
          ownedIds.push(id);
          if (resolved.bound) kids.push(resolved.bound);
        }
      }
      if (ownedIds.length === 0) {
        throw new Error(
          `None of the ids in childElementIds were found: ${JSON.stringify(missing)}.`
        );
      }
      normalized._frameOwnedIds = ownedIds;
      normalized._frameMissing = missing;

      if (!normalized.widthProvided || !normalized.heightProvided || !normalized.xProvided || !normalized.yProvided) {
        const wrapped = encloseBounds(kids, { padding: defaultPadding, titleBand: 60 });
        if (wrapped) {
          if (!normalized.xProvided) normalized.x = wrapped.x;
          if (!normalized.yProvided) normalized.y = wrapped.y;
          if (!normalized.widthProvided) normalized.width = wrapped.w;
          if (!normalized.heightProvided) normalized.height = wrapped.h;
          placed = true;
        }
      }
    }

    // Auto-stack-below fallback: avoids dropping new edgeless blocks on top of
    // the seeded default note at [0,0,…] when the caller gave no placement.
    const isEdgelessBlock =
      normalized.type === "frame" ||
      normalized.type === "note" ||
      normalized.type === "edgeless_text";
    if (!placed && isEdgelessBlock && !normalized.yProvided) {
      const existing: Bound[] = [];
      for (const [, b] of blocks.entries()) {
        if (!(b instanceof Y.Map)) continue;
        const flavour = b.get("sys:flavour");
        if (
          flavour !== "affine:note" &&
          flavour !== "affine:frame" &&
          flavour !== "affine:edgeless-text"
        ) continue;
        const xywh = parseXywhString(b.get("prop:xywh"));
        if (!xywh) continue;
        existing.push({ x: xywh.x, y: xywh.y, w: xywh.width, h: xywh.height });
      }
      const ref = pickFurthestInDirection(existing, "down");
      if (ref) {
        const { x, y } = stackRelativeTo(
          ref,
          { w: normalized.width, h: normalized.height },
          {
            direction: "down",
            gap: defaultPadding,
            preserveX: normalized.xProvided === true ? normalized.x : undefined,
          }
        );
        normalized.x = x;
        normalized.y = y;
      }
    }
  }

  async function appendBlockInternal(
    parsed: AppendBlockInput,
    markdown?: string,
    { standalone = false } = {},
  ) {
    let socket: WorkspaceSocket | undefined;
    let doc: Y.Doc | undefined;
    let dispatchStarted = false;
    try {
      const normalized = normalizeAppendBlockInput(parsed);
      const workspaceId = normalized.workspaceId || defaults.workspaceId;
      if (!workspaceId) throw new Error("workspaceId is required");

      const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
      const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
      socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
      await joinWorkspace(socket, workspaceId);

      doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, normalized.docId);
      if (!snapshot.missing) {
        throw new Error(
          `Document ${normalized.docId} was not found in workspace ${workspaceId}.`,
        );
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));

      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      resolveEdgelessLayoutHints(blocks, normalized);
      const context = resolveInsertContext(blocks, normalized);
      const { blockId, block, flavour, blockType, extraBlocks } = createBlock(normalized, blocks, context.parentBlock.get("sys:flavour"));
      const databaseRows: Y.Map<any>[] = [];
      if (context.parentBlock.get("sys:flavour") === "affine:database" && flavour === "affine:paragraph") {
        databaseRows.push(block);
      }

      blocks.set(blockId, block);
      applySurfaceImageDefaultSize(block, context.parentBlock.get("sys:flavour"));
      if (Array.isArray(extraBlocks)) {
        for (const extra of extraBlocks) {
          blocks.set(extra.blockId, extra.block);
        }
      }
      if (context.insertIndex >= context.children.length) {
        context.children.push([blockId]);
      } else {
        context.children.insert(context.insertIndex, [blockId]);
      }

      const parsedMarkdown = markdown ? parseMarkdownWithSource(markdown, doc) : undefined;
      const applied = parsedMarkdown ? applyMarkdownOperationsToDoc(doc, {
        workspaceId,
        docId: normalized.docId,
        operations: parsedMarkdown.operations,
        strict: parsed.strict,
        placement: { parentId: blockId },
      }, databaseRows) : undefined;

      await setNewDatabaseRowCreators(databaseRows);

      const deltaBase64 = Buffer.from(pendingUpdate.finish()).toString("base64");
      dispatchStarted = true;
      await pushPageDocUpdate(socket, workspaceId, normalized.docId, deltaBase64);

      // Creating an empty table is supported, but nothing on the result said the
      // cells were empty, so a caller that meant to pass cell content had no
      // signal. Name the three ways to fill it rather than rejecting the call.
      const warnings: string[] = [];
      if (normalized.type === "table" && !normalized.tableData && !normalized.tableCellDeltas) {
        warnings.push(
          `Table ${blockId} was created with no cell content. Pass tableData or tableCellDeltas on append_block to fill it, or use update_table_cell to set cells afterwards.`,
        );
      }

      return {
        ...(applied && parsedMarkdown ? { markdown: {
          appendedCount: applied.appendedCount,
          skippedCount: applied.skippedCount,
          blockIds: applied.blockIds,
          warnings: parsedMarkdown.warnings,
        } } : {}),
        appended: true,
        blockId,
        flavour,
        blockType,
        normalizedType: normalized.type,
        legacyType: normalized.legacyType || null,
        ownedIds: normalized._frameOwnedIds,
        missing: normalized._frameMissing,
        ...(warnings.length ? { warnings } : {}),
      };
    } catch (error) {
      // Composite callers may already have written to another document.
      if (standalone && !dispatchStarted && error instanceof Error) markWriteNotApplied(error);
      throw error;
    } finally {
      doc?.destroy();
      socket?.disconnect();
    }
  }

  function mergeWarnings(...sources: string[][]): string[] {
    const deduped = new Set<string>();
    for (const source of sources) {
      for (const warning of source) {
        deduped.add(warning);
      }
    }
    return [...deduped];
  }

  function markdownOperationToAppendInput(
    operation: MarkdownOperation,
    docId: string,
    workspaceId?: string,
    strict: boolean = true,
    placement?: AppendPlacement
  ): AppendBlockInput {
    switch (operation.type) {
      case "heading":
        return {
          workspaceId,
          docId,
          type: "heading",
          text: operation.deltas ?? operation.text,
          level: operation.level,
          strict,
          placement,
        };
      case "paragraph":
        return {
          workspaceId,
          docId,
          type: "paragraph",
          text: operation.deltas ?? operation.text,
          strict,
          placement,
        };
      case "quote":
        return {
          workspaceId,
          docId,
          type: "quote",
          text: operation.deltas ?? operation.text,
          strict,
          placement,
        };
      case "callout":
        return {
          workspaceId,
          docId,
          type: "callout",
          text: operation.deltas ?? operation.text,
          strict,
          placement,
        };
      case "list":
        return {
          workspaceId,
          docId,
          type: "list",
          text: operation.deltas ?? operation.text,
          style: operation.style,
          checked: operation.checked,
          strict,
          placement,
        };
      case "code":
        return {
          workspaceId,
          docId,
          type: "code",
          text: operation.text,
          language: operation.language,
          strict,
          placement,
        };
      case "divider":
        return {
          workspaceId,
          docId,
          type: "divider",
          strict,
          placement,
        };
      case "table":
        return {
          workspaceId,
          docId,
          type: "table",
          rows: operation.rows,
          columns: operation.columns,
          tableData: operation.tableData,
          tableCellDeltas: operation.tableCellDeltas,
          strict,
          placement,
        };
      case "bookmark":
        return {
          workspaceId,
          docId,
          type: "bookmark",
          url: operation.url,
          caption: operation.caption,
          strict,
          placement,
        };
      case "image":
        return {
          workspaceId,
          docId,
          type: "image",
          sourceId: operation.sourceId,
          caption: operation.caption,
          strict,
          placement,
        };
      case "latex":
        return {
          workspaceId,
          docId,
          type: "latex",
          latex: operation.latex,
          strict,
          placement,
        };
      default: {
        const exhaustiveCheck: never = operation;
        throw new Error(`Unsupported markdown operation type: ${(exhaustiveCheck as any).type}`);
      }
    }
  }

  // AFFiNE derives ownership from sys:children. A stale sys:parent must never
  // cause a move or recursive deletion to unlink a second note's content.
  function blockMutationParent(
    blocks: Y.Map<any>, rootId: string, affected: ReadonlySet<string>, moving: boolean,
  ): string | null {
    for (const id of affected) {
      const block = findBlockById(blocks, id);
      if (!block) throw new Error(`Missing child block '${id}' in the selected subtree.`);
      const flavour = block.get("sys:flavour");
      if (flavour === "affine:page" || flavour === "affine:surface") {
        throw new Error(`Refusing to change a subtree containing the ${flavour.slice(7)} root.`);
      }
      const children = block.get("sys:children");
      if (children != null && !(children instanceof Y.Array) && !(Array.isArray(children) && !children.length)) {
        throw new Error(`Malformed sys:children for block '${id}'.`);
      }
    }
    let parentId: string | null = null;
    const owned = new Set<string>();
    for (const [id, block] of blocks) {
      if (!(block instanceof Y.Map)) continue;
      const children = block.get("sys:children");
      const ids = Array.isArray(children) ? children.flat() : childIdsFrom(children);
      for (const child of ids) {
        if (!affected.has(child)) continue;
        if (!(children instanceof Y.Array)) throw new Error(`Malformed sys:children for block '${id}'.`);
        if (affected.has(id)) {
          // A closed legacy cycle can be deleted as a unit, never moved.
          if (moving && (child === rootId || owned.has(child))) {
            throw new Error(`Cannot move a cyclic or multiply owned subtree at '${child}'.`);
          }
          owned.add(child);
        } else if (child !== rootId || parentId !== null) {
          throw new Error(`Block '${child}' is shared with another parent outside the selected subtree.`);
        } else {
          parentId = id;
        }
      }
    }
    return parentId;
  }

  function detachDatabaseRow(parent: Y.Map<any> | null, rowId: string) {
    if (parent?.get("sys:flavour") !== "affine:database") return;
    const cells = parent.get("prop:cells");
    if (cells == null) return;
    if (!(cells instanceof Y.Map)) throw new Error("Database has malformed row cells.");
    if (!cells.has(rowId)) return;
    const row = cells.get(rowId);
    if (!(row instanceof Y.Map) || row.size > 0) {
      throw new Error("Cannot detach a row with stored database cells. Use delete_database_row for intentional row removal.");
    }
    cells.delete(rowId);
  }

  function collectDescendantBlockIds(blocks: Y.Map<any>, startIds: string[]): string[] {
    const result: string[] = [];
    const visited = new Set<string>();
    const stack = [...startIds];

    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);
      result.push(current);
      const block = findBlockById(blocks, current);
      if (!block) {
        continue;
      }
      const children = childIdsFrom(block.get("sys:children"));
      for (const childId of children) {
        stack.push(childId);
      }
    }

    return result;
  }

  function asStringOrNull(value: unknown): string | null {
    if (typeof value === "string") {
      return value;
    }
    return null;
  }

  /** The get_blob reference for a stored sourceId, or null when it has no usable key. */
  function blobUriOrNull(sourceId: string | null): string | null {
    if (!sourceId?.trim()) return null;
    try {
      return blobSourceIdToUrl(sourceId);
    } catch {
      return null;
    }
  }

  function scanSourceImageBlobs(doc: Y.Doc): Map<string, string> {
    const blocks = doc.getMap("blocks") as Y.Map<any>;
    const rootId = findBlockIdByFlavour(blocks, "affine:page") ?? findBlockIdByFlavour(blocks, "affine:note");
    const pending = rootId ? [rootId] : [];
    const visited = new Set<string>();
    const images = new Map<string, string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const block = findBlockById(blocks, id);
      if (!block) continue;
      for (const childId of childIdsFrom(block.get("sys:children"))) pending.push(childId);
      if (block.get("sys:flavour") !== "affine:image") continue;
      const sourceId = asStringOrNull(block.get("prop:sourceId"));
      const uri = blobUriOrNull(sourceId);
      if (uri && sourceId) images.set(uri, sourceId);
    }
    return images;
  }

  function parseMarkdownWithSource(markdown: string, sourceDoc?: Y.Doc) {
    if (!sourceDoc) return parseMarkdownToOperations(markdown);
    let images: Map<string, string> | undefined;
    return parseMarkdownToOperations(markdown, { resolveSourceImage: url => {
      images ??= scanSourceImageBlobs(sourceDoc);
      return images.get(url);
    } });
  }

  /**
   * Blob handle and file metadata of an attachment block, as written by
   * append_block and by the AFFiNE editor. Upstream: BlockSuite
   * blocksuite/affine/model/src/blocks/attachment/attachment-model.ts
   * (name, size, type = MIME type, sourceId, caption, embed).
   */
  function readAttachmentFields(raw: Y.Map<any>) {
    const sourceId = asStringOrNull(raw.get("prop:sourceId"));
    const embed = raw.get("prop:embed");
    return {
      sourceId,
      blobUri: blobUriOrNull(sourceId),
      name: asStringOrNull(raw.get("prop:name")),
      size: asNumberOrNull(raw.get("prop:size")),
      mimeType: asStringOrNull(raw.get("prop:type")),
      caption: asStringOrNull(raw.get("prop:caption")),
      embed: typeof embed === "boolean" ? embed : null,
    };
  }

  function mapEntries(value: unknown): Array<[string, any]> {
    if (value instanceof Y.Map) {
      const entries: Array<[string, any]> = [];
      value.forEach((mapValue: unknown, key: string) => {
        entries.push([key, mapValue]);
      });
      return entries;
    }
    if (value && typeof value === "object") {
      return Object.entries(value as Record<string, any>);
    }
    return [];
  }

  function extractTableData(block: Y.Map<any>): {
    tableData: string[][];
    tableCellDeltas: TextDelta[][][];
    rowIds: string[];
    columnIds: string[];
    columnWidths: Array<number | null>;
    storage: TableStorage;
  } | null {
    const compareOrder = (left: string, right: string) => {
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    };
    const rowsValue = block.get("prop:rows");
    const columnsValue = block.get("prop:columns");
    const cellsValue = block.get("prop:cells");
    const mapField = (payload: unknown, field: string): unknown => {
      if (payload instanceof Y.Map) return payload.get(field);
      if (payload && typeof payload === "object") return (payload as any)[field];
      return undefined;
    };

    let rowEntries = mapEntries(rowsValue)
      .map(([rowId, payload]) => ({
        rowId,
        order:
          typeof mapField(payload, "order") === "string"
            ? mapField(payload, "order") as string
            : rowId,
      }))
      .sort((a, b) => compareOrder(a.order, b.order));

    let columnEntries = mapEntries(columnsValue)
      .map(([columnId, payload]) => ({
        columnId,
        order:
          typeof mapField(payload, "order") === "string"
            ? mapField(payload, "order") as string
            : columnId,
        width: readTableColumnWidth(block, columnId),
      }))
      .sort((a, b) => compareOrder(a.order, b.order));

    let cells = new Map<string, { text: string; deltas: TextDelta[] }>();
    let storage: TableStorage = "nested";

    if (rowEntries.length === 0 || columnEntries.length === 0) {
      // Fallback: AFFiNE self-hosted stores table props as flat dot-notation keys
      // directly on the block Y.Map instead of nested Y.Maps:
      //   prop:rows.{rowId}.order
      //   prop:columns.{colId}.order
      //   prop:cells.{rowId}:{colId}.text  (Y.Text)
      const flatRows = new Map<string, string>(); // rowId -> order
      const flatColumns = new Map<string, string>(); // colId -> order
      const flatCells = new Map<string, { text: string; deltas: TextDelta[] }>(); // rowId:colId -> content

      block.forEach((value: unknown, key: string) => {
        const rowMatch = key.match(/^prop:rows\.([^.]+)\.order$/);
        if (rowMatch) {
          flatRows.set(rowMatch[1], typeof value === "string" ? value : rowMatch[1]);
          return;
        }
        const colMatch = key.match(/^prop:columns\.([^.]+)\.order$/);
        if (colMatch) {
          flatColumns.set(colMatch[1], typeof value === "string" ? value : colMatch[1]);
          return;
        }
        const cellMatch = key.match(/^prop:cells\.([^.]+:[^.]+)\.text$/);
        if (cellMatch) {
          flatCells.set(cellMatch[1], {
            text: richTextValueToString(value),
            deltas: richTextValueToDeltas(value) ?? [],
          });
        }
      });

      if (flatRows.size > 0 && flatColumns.size > 0) {
        storage = "flat";
        rowEntries = Array.from(flatRows.entries())
          .map(([rowId, order]) => ({ rowId, order }))
          .sort((a, b) => compareOrder(a.order, b.order));
        columnEntries = Array.from(flatColumns.entries())
          .map(([columnId, order]) => ({
            columnId,
            order,
            width: readTableColumnWidth(block, columnId, storage),
          }))
          .sort((a, b) => compareOrder(a.order, b.order));
        cells = flatCells;
      }
    } else {
      for (const [cellKey, payload] of mapEntries(cellsValue)) {
        if (payload instanceof Y.Map) {
          const textValue = payload.get("text");
          cells.set(cellKey, {
            text: richTextValueToString(textValue),
            deltas: richTextValueToDeltas(textValue) ?? [],
          });
          continue;
        }
        if (payload instanceof Y.Text || typeof payload === "string") {
          cells.set(cellKey, {
            text: richTextValueToString(payload),
            deltas: richTextValueToDeltas(payload) ?? [],
          });
          continue;
        }
        if (payload && typeof payload === "object" && "text" in payload) {
          const textValue = (payload as any).text;
          cells.set(cellKey, {
            text: richTextValueToString(textValue),
            deltas: richTextValueToDeltas(textValue) ?? [],
          });
        }
      }
    }

    if (rowEntries.length === 0 || columnEntries.length === 0) {
      return null;
    }

    const tableData: string[][] = [];
    const tableCellDeltas: TextDelta[][][] = [];
    for (const { rowId } of rowEntries) {
      const row: string[] = [];
      const rowDeltas: TextDelta[][] = [];
      for (const { columnId } of columnEntries) {
        const cell = cells.get(`${rowId}:${columnId}`);
        row.push(cell?.text ?? "");
        rowDeltas.push(cell?.deltas ?? []);
      }
      tableData.push(row);
      tableCellDeltas.push(rowDeltas);
    }

    return {
      tableData,
      tableCellDeltas,
      rowIds: rowEntries.map(({ rowId }) => rowId),
      columnIds: columnEntries.map(({ columnId }) => columnId),
      columnWidths: columnEntries.map(({ width }) => width),
      storage,
    };
  }

  function writeTableCellText(
    block: Y.Map<any>,
    rowId: string,
    columnId: string,
    nextText: Y.Text,
    storage: TableStorage,
  ): void {
    if (storage === "flat") {
      block.set(`prop:cells.${rowId}:${columnId}.text`, nextText);
      return;
    }

    const currentCells = block.get("prop:cells");
    const cells: Y.Map<any> = currentCells instanceof Y.Map
      ? currentCells
      : new Y.Map(isPlainObjectRecord(currentCells) ? Object.entries(currentCells) : []);
    if (cells !== currentCells) block.set("prop:cells", cells);
    const cellKey = `${rowId}:${columnId}`;
    const existing = cells.get(cellKey);
    if (existing instanceof Y.Map) {
      existing.set("text", nextText);
    } else {
      const cell = new Y.Map(isPlainObjectRecord(existing) ? Object.entries(existing) : []);
      cell.set("text", nextText);
      cells.set(cellKey, cell);
    }
  }

  function collectDocForMarkdown(
    doc: Y.Doc,
    tagOptionsById: Map<string, WorkspaceTagOption> = new Map(),
    workspaceTags?: readonly string[],
  ): {
    title: string;
    tags: string[];
    rootBlockIds: string[];
    blocksById: Map<string, MarkdownRenderableBlock>;
  } {
    const tags = resolveTagLabels(getDocumentTagValues(doc, workspaceTags), tagOptionsById);

    const blocks = doc.getMap("blocks") as Y.Map<any>;
    const pageId = findBlockIdByFlavour(blocks, "affine:page");
    const noteId = findBlockIdByFlavour(blocks, "affine:note");
    const blocksById = new Map<string, MarkdownRenderableBlock>();
    const visited = new Set<string>();

    let title = "";
    const rootBlockIds: string[] = [];
    if (pageId) {
      const pageBlock = findBlockById(blocks, pageId);
      if (pageBlock) {
        title = asText(pageBlock.get("prop:title"));
        rootBlockIds.push(...childIdsFrom(pageBlock.get("sys:children")));
      }
    } else if (noteId) {
      rootBlockIds.push(noteId);
    }

    if (rootBlockIds.length === 0) {
      for (const [id] of blocks) {
        rootBlockIds.push(String(id));
      }
    }

    const visit = (blockId: string) => {
      if (visited.has(blockId)) {
        return;
      }
      visited.add(blockId);

      const block = findBlockById(blocks, blockId);
      if (!block) {
        return;
      }

      const childIds = childIdsFrom(block.get("sys:children"));
      const textValue = block.get("prop:text");
      const table = block.get("sys:flavour") === "affine:table" ? extractTableData(block) : null;
      const entry: MarkdownRenderableBlock = {
        id: blockId,
        parentId: asStringOrNull(block.get("sys:parent")),
        flavour: asStringOrNull(block.get("sys:flavour")),
        type: asStringOrNull(block.get("prop:type")),
        text: richTextValueToString(textValue) || null,
        textDeltas: richTextValueToDeltas(textValue),
        checked: typeof block.get("prop:checked") === "boolean" ? Boolean(block.get("prop:checked")) : null,
        language: asStringOrNull(block.get("prop:language")),
        childIds,
        url: asStringOrNull(block.get("prop:url")),
        sourceId: asStringOrNull(block.get("prop:sourceId")),
        caption: asStringOrNull(block.get("prop:caption")),
        name: asStringOrNull(block.get("prop:name")),
        tableData: table?.tableData ?? null,
        tableCellDeltas: table?.tableCellDeltas ?? null,
        latex: asStringOrNull(block.get("prop:latex")),
      };
      blocksById.set(blockId, entry);

      for (const childId of childIds) {
        visit(childId);
      }
    };

    for (const rootId of rootBlockIds) {
      visit(rootId);
    }

    for (const [id] of blocks) {
      visit(String(id));
    }

    return {
      title,
      tags,
      rootBlockIds,
      blocksById,
    };
  }

  function collectDocBlockRows(doc: Y.Doc): Array<{
    id: string;
    flavour: string | null;
    type: string | null;
    hasText: boolean;
    hasUrl: boolean;
    hasSourceId: boolean;
    childCount: number;
  }> {
    const blocks = doc.getMap("blocks") as Y.Map<any>;
    const rows: Array<{
      id: string;
      flavour: string | null;
      type: string | null;
      hasText: boolean;
      hasUrl: boolean;
      hasSourceId: boolean;
      childCount: number;
    }> = [];

    for (const [id, raw] of blocks) {
      if (!(raw instanceof Y.Map)) {
        continue;
      }
      const textValue = asText(raw.get("prop:text"));
      rows.push({
        id: String(id),
        flavour: asStringOrNull(raw.get("sys:flavour")),
        type: asStringOrNull(raw.get("prop:type")),
        hasText: textValue.length > 0,
        hasUrl: asText(raw.get("prop:url")).trim().length > 0,
        hasSourceId: asText(raw.get("prop:sourceId")).trim().length > 0,
        childCount: childIdsFrom(raw.get("sys:children")).length,
      });
    }

    return rows;
  }

  function summarizeDocFidelity(
    doc: Y.Doc,
    tagOptionsById: Map<string, WorkspaceTagOption> = new Map(),
    workspaceTags?: readonly string[],
  ) {
    const collected = collectDocForMarkdown(doc, tagOptionsById, workspaceTags);
    const rendered = renderBlocksToMarkdown({
      rootBlockIds: collected.rootBlockIds,
      blocksById: collected.blocksById,
    });
    const blockRows = collectDocBlockRows(doc);
    const flavourCounts: Record<string, number> = {};
    const unsupportedBlocks: Array<{ id: string; flavour: string | null; reason: string }> = [];
    const conditionallyRiskyBlocks: Array<{ id: string; flavour: string | null; reason: string }> = [];

    for (const block of blockRows) {
      const flavourKey = block.flavour || "unknown";
      flavourCounts[flavourKey] = (flavourCounts[flavourKey] ?? 0) + 1;

      if (!block.flavour) {
        unsupportedBlocks.push({ id: block.id, flavour: null, reason: "Block flavour is missing." });
        continue;
      }

      if (!KNOWN_BLOCK_FLAVOURS.has(block.flavour)) {
        unsupportedBlocks.push({
          id: block.id,
          flavour: block.flavour,
          reason: "Block flavour is unknown to this MCP build.",
        });
        continue;
      }

      if (!MARKDOWN_EXPORT_SUPPORTED_FLAVOURS.has(block.flavour)) {
        unsupportedBlocks.push({
          id: block.id,
          flavour: block.flavour,
          reason: "Markdown export does not have a native renderer for this flavour.",
        });
        continue;
      }

      if (block.flavour === "affine:image") {
        conditionallyRiskyBlocks.push({
          id: block.id,
          flavour: block.flavour,
          reason: block.hasSourceId
            ? "The Markdown image reference needs a matching native image in the current document or template source. Fresh imports use bookmarks."
            : "Image block has no sourceId; markdown export will skip it.",
        });
      }

      if (block.flavour === "affine:attachment" && !block.hasSourceId) {
        conditionallyRiskyBlocks.push({
          id: block.id,
          flavour: block.flavour,
          reason: "Attachment block has no sourceId; markdown export will skip it.",
        });
      }

      if (
        (block.flavour === "affine:bookmark" ||
          block.flavour === "affine:embed-youtube" ||
          block.flavour === "affine:embed-github" ||
          block.flavour === "affine:embed-figma" ||
          block.flavour === "affine:embed-loom" ||
          block.flavour === "affine:embed-iframe") &&
        !block.hasUrl
      ) {
        conditionallyRiskyBlocks.push({
          id: block.id,
          flavour: block.flavour,
          reason: "Embed/bookmark block has no URL; markdown export will skip it.",
        });
      }
    }

    const overallRisk =
      unsupportedBlocks.length > 0
        ? "high"
        : conditionallyRiskyBlocks.length > 0 || rendered.lossy
          ? "medium"
          : "low";

    return {
      title: collected.title || null,
      tags: collected.tags,
      rootBlockIds: collected.rootBlockIds,
      markdown: rendered.markdown,
      markdownWarnings: rendered.warnings,
      markdownLossy: rendered.lossy,
      flavourCounts,
      unsupportedBlocks,
      conditionallyRiskyBlocks,
      overallRisk,
      recommendedPath:
        overallRisk === "low"
          ? "markdown_export_ok"
          : overallRisk === "medium"
            ? "markdown_export_with_review"
            : "prefer_native_read_or_clone",
      stats: {
        blockCount: blockRows.length,
        markdownUnsupportedCount: rendered.stats.unsupportedCount,
        markdownUnsupportedInlineAttributeCount: rendered.stats.unsupportedInlineAttributeCount,
        unsupportedBlockCount: unsupportedBlocks.length,
        conditionallyRiskyBlockCount: conditionallyRiskyBlocks.length,
      },
    };
  }

  type NativeTemplateSupportIssue = {
    path: string;
    reason: string;
  };

  type NativeTemplateBlockSummary = {
    id: string;
    parentId: string | null;
    flavour: string | null;
    type: string | null;
    textPreview: string | null;
    textLength: number;
    childIds: string[];
  };

  type NativeTemplateStructureSummary = {
    workspaceId: string;
    templateDocId: string;
    title: string;
    tags: string[];
    pageId: string | null;
    surfaceId: string | null;
    noteId: string | null;
    rootBlockIds: string[];
    blockCount: number;
    blocks: NativeTemplateBlockSummary[];
    nativeCloneSupported: boolean;
    fallbackReasons: string[];
  };

  type NativeTemplateCloneContext = {
    sourceDocId: string;
    targetDocId: string;
    blockIdMap: Map<string, string>;
    variables: Record<string, string>;
    unresolvedVariables: Set<string>;
    replacedVariableCount: number;
  };

  function truncateTemplatePreview(text: string, maxLength: number = 140): string {
    if (text.length <= maxLength) {
      return text;
    }
    return `${text.slice(0, maxLength - 1)}…`;
  }

  function substituteTemplateVariables(input: string, ctx: NativeTemplateCloneContext): string {
    return input.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) => {
      if (!Object.hasOwn(ctx.variables, key)) {
        ctx.unresolvedVariables.add(match);
        return match;
      }
      ctx.replacedVariableCount += 1;
      return ctx.variables[key];
    });
  }

  function remapTemplateString(value: string, ctx: NativeTemplateCloneContext): string {
    const remapped = ctx.blockIdMap.get(value) ?? (value === ctx.sourceDocId ? ctx.targetDocId : value);
    return substituteTemplateVariables(remapped, ctx);
  }

  function remapTemplateLinkedPage(value: string, ctx: NativeTemplateCloneContext): string {
    // Document links use document IDs, even when a block in the template has
    // the same string as its ID.
    return substituteTemplateVariables(value === ctx.sourceDocId ? ctx.targetDocId : value, ctx);
  }

  function cloneNativeTemplateValue(
    value: unknown,
    ctx: NativeTemplateCloneContext,
    path: string,
    remapMemberKeys = false
  ): unknown {
    if (typeof value === "string") {
      return remapTemplateString(value, ctx);
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
      return value;
    }
    if (value instanceof Y.Text) {
      const next = new Y.Text();
      let offset = 0;
      value.toDelta().forEach((delta: any) => {
        const insert = typeof delta?.insert === "string"
          ? substituteTemplateVariables(delta.insert, ctx)
          : delta?.insert;
        const attributes = delta?.attributes ? cloneNativeTemplateValue(delta.attributes, ctx, `${path}.attributes`) : undefined;
        if (typeof insert === "string") {
          next.insert(offset, insert, (attributes && typeof attributes === "object") ? attributes as any : {});
          offset += insert.length;
        } else if (insert && typeof insert === "object") {
          const embed = cloneNativeTemplateValue(insert, ctx, `${path}.insert`) as object;
          next.insertEmbed(offset, embed, attributes && typeof attributes === "object" ? attributes : undefined);
          offset += 1;
        } else if (insert !== undefined) {
          const text = String(insert);
          next.insert(offset, text, (attributes && typeof attributes === "object") ? attributes as any : {});
          offset += text.length;
        }
      });
      return next;
    }
    if (value instanceof Y.Array) {
      const next = new Y.Array<any>();
      value.forEach((entry: unknown) => {
        next.push([cloneNativeTemplateValue(entry, ctx, `${path}[]`)]);
      });
      return next;
    }
    if (value instanceof Y.Map) {
      const next = new Y.Map<any>();
      const flavour = value.get("sys:flavour");
      for (const [key, entry] of value) {
        const remapChildren = (key === "prop:childElementIds" && flavour === "affine:frame")
          || (key === "prop:cells" && (flavour === "affine:database" || flavour === "affine:data-view"))
          || (key === "children" && value.get("type") === "group");
        // Blob IDs are independent of document and block IDs within the same workspace.
        const sameWorkspaceBlob = key === "prop:sourceId" && (flavour === "affine:image" || flavour === "affine:attachment");
        const linkedPage = key === "prop:pageId" && (flavour === "affine:embed-linked-doc" || flavour === "affine:embed-synced-doc");
        let cloned: unknown;
        if (sameWorkspaceBlob && typeof entry === "string") cloned = entry;
        else if (linkedPage && typeof entry === "string") cloned = remapTemplateLinkedPage(entry, ctx);
        else cloned = cloneNativeTemplateValue(entry, ctx, `${path}.${key}`, remapChildren);
        next.set(remapMemberKeys ? ctx.blockIdMap.get(key) ?? key : key, cloned);
      }
      return next;
    }
    if (Array.isArray(value)) {
      return value.map((entry, index) => cloneNativeTemplateValue(entry, ctx, `${path}[${index}]`));
    }
    if (value instanceof Date) {
      return new Date(value.getTime());
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags);
    }
    if (typeof value === "object") {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
          remapMemberKeys ? ctx.blockIdMap.get(key) ?? key : key,
          key === "pageId" && (value as Record<string, unknown>).type === "LinkedPage" && typeof entry === "string"
            ? remapTemplateLinkedPage(entry, ctx) : cloneNativeTemplateValue(entry, ctx, `${path}.${key}`),
        ]));
      }
      throw new Error(`Unsupported native template value at ${path}: ${value.constructor?.name || "unknown"}.`);
    }
    return value;
  }

  function scanNativeTemplateValue(value: unknown, path: string, issues: NativeTemplateSupportIssue[], seen: WeakSet<object>): void {
    if (value === null || value === undefined) {
      return;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return;
    }
    if (value instanceof Y.Text) {
      for (const delta of value.toDelta()) {
        if (delta?.insert && typeof delta.insert === "object") {
          scanNativeTemplateValue(delta.insert, `${path}.insert`, issues, seen);
        }
        if (delta?.attributes && typeof delta.attributes === "object") {
          scanNativeTemplateValue(delta.attributes, `${path}.attributes`, issues, seen);
        }
      }
      return;
    }
    if (value instanceof Y.Array) {
      if (seen.has(value)) {
        return;
      }
      seen.add(value);
      let index = 0;
      value.forEach((entry: unknown) => {
        scanNativeTemplateValue(entry, `${path}[${index}]`, issues, seen);
        index += 1;
      });
      return;
    }
    if (value instanceof Y.Map) {
      if (seen.has(value)) {
        return;
      }
      seen.add(value);
      for (const [key, entry] of value) {
        scanNativeTemplateValue(entry, `${path}.${String(key)}`, issues, seen);
      }
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) {
        return;
      }
      seen.add(value);
      value.forEach((entry, index) => {
        scanNativeTemplateValue(entry, `${path}[${index}]`, issues, seen);
      });
      return;
    }
    if (value instanceof Date || value instanceof RegExp) {
      return;
    }
    if (typeof value === "object") {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) {
        if (seen.has(value)) {
          return;
        }
        seen.add(value);
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          scanNativeTemplateValue(entry, `${path}.${key}`, issues, seen);
        }
        return;
      }
      issues.push({
        path,
        reason: `Unsupported native template value type: ${value.constructor?.name || "unknown"}.`,
      });
    }
  }

  function summarizeNativeTemplateStructure(
    doc: Y.Doc,
    workspaceId: string,
    templateDocId: string,
    tagLabels: string[],
    supportIssues: NativeTemplateSupportIssue[]
  ): NativeTemplateStructureSummary {
    const blocks = doc.getMap("blocks") as Y.Map<any>;
    const pageId = findBlockIdByFlavour(blocks, "affine:page");
    const surfaceId = findBlockIdByFlavour(blocks, "affine:surface");
    const noteId = findBlockIdByFlavour(blocks, "affine:note");
    const visited = new Set<string>();
    const summaries: NativeTemplateBlockSummary[] = [];
    const rootBlockIds: string[] = [];

    if (pageId) {
      const pageBlock = findBlockById(blocks, pageId);
      if (pageBlock) {
        rootBlockIds.push(...childIdsFrom(pageBlock.get("sys:children")));
      }
    } else if (noteId) {
      rootBlockIds.push(noteId);
    }
    if (rootBlockIds.length === 0) {
      for (const [id] of blocks) {
        rootBlockIds.push(String(id));
      }
    }

    const parentFromChildren = new Map<string, string>();
    for (const [parentId, block] of blocks) {
      if (!(block instanceof Y.Map)) continue;
      for (const childId of childIdsFrom(block.get("sys:children"))) {
        if (!parentFromChildren.has(childId)) parentFromChildren.set(childId, parentId);
      }
    }

    const pending = [...Array.from(blocks.keys()).reverse(), ...[...rootBlockIds].reverse()];
    while (pending.length > 0) {
      const blockId = pending.pop()!;
      if (visited.has(blockId)) continue;
      visited.add(blockId);
      const block = findBlockById(blocks, blockId);
      if (!block) continue;

      const childIds = childIdsFrom(block.get("sys:children"));
      const textValue = asText(block.get("prop:text"));
      const rawParentId = block.get("sys:parent");
      summaries.push({
        id: blockId,
        parentId: typeof rawParentId === "string" && rawParentId.trim()
          ? rawParentId : parentFromChildren.get(blockId) ?? null,
        flavour: asStringOrNull(block.get("sys:flavour")),
        type: asStringOrNull(block.get("prop:type")),
        textPreview: textValue.length > 0 ? truncateTemplatePreview(textValue) : null,
        textLength: textValue.length,
        childIds,
      });
      for (let i = childIds.length - 1; i >= 0; i--) pending.push(childIds[i]!);
    }

    const pageBlock = pageId ? findBlockById(blocks, pageId) : null;
    const legacyMeta = getExistingRootMap(doc, "meta");
    const legacyTitle = legacyMeta ? asText(legacyMeta.get("title")) : "";
    const title = pageBlock
      ? asText(pageBlock.get("prop:title")) || legacyTitle || "Untitled"
      : legacyTitle || "Untitled";

    return {
      workspaceId,
      templateDocId,
      title,
      tags: tagLabels,
      pageId,
      surfaceId,
      noteId,
      rootBlockIds,
      blockCount: summaries.length,
      blocks: summaries,
      nativeCloneSupported: supportIssues.length === 0,
      fallbackReasons: supportIssues.map(issue => `${issue.path}: ${issue.reason}`),
    };
  }

  function applyMarkdownOperationsToDoc(doc: Y.Doc, parsed: {
    workspaceId: string;
    docId: string;
    operations: MarkdownOperation[];
    strict?: boolean;
    placement?: AppendPlacement;
    replaceExisting?: boolean;
  }, databaseRows: Y.Map<any>[]) {
    const strict = parsed.strict !== false;
    const replaceExisting = parsed.replaceExisting === true;
    const blocks = doc.getMap("blocks") as Y.Map<any>;
    let replaceParentId: string | undefined;
    let skippedCount = 0;
    let removedCount = 0;
    let removedEmptyParagraphCount = 0;
    const blockIds: string[] = [];
    let verifyAttachments: (() => void) | undefined;

    if (replaceExisting) {
      replaceParentId = ensureNoteBlock(blocks);
      const noteBlock = findBlockById(blocks, replaceParentId);
      if (!noteBlock) {
        throw new Error("Unable to resolve note block for markdown replacement.");
      }
      const noteChildren = ensureChildrenArray(noteBlock);
      const existingChildren = childIdsFrom(noteChildren);
      const descendantBlockIds = collectDescendantBlockIds(blocks, existingChildren);
      for (const id of descendantBlockIds) {
        const flavour = findBlockById(blocks, id)?.get("sys:flavour");
        if (flavour === "affine:page" || flavour === "affine:surface" || flavour === "affine:note") {
          throw new Error("Cannot replace the main note because its descendants reference a document root or note.");
        }
      }
      const descendants = new Set(descendantBlockIds);
      for (const [parentId, block] of blocks) {
        if (parentId !== replaceParentId && !descendants.has(parentId) && block instanceof Y.Map &&
            childIdsFrom(block.get("sys:children")).some(childId => descendants.has(childId))) {
          throw new Error("Cannot replace the main note because it shares blocks with content outside the note.");
        }
      }
      verifyAttachments = protectDatabaseAttachmentSources(blocks, descendantBlockIds);
      const deletedIds = new Set<string>();
      for (const descendantId of descendantBlockIds) {
        const descendant = findBlockById(blocks, descendantId);
        if (!descendant) continue;
        if (
          descendant.get("sys:flavour") === "affine:paragraph" &&
          asBlockText(descendant.get("prop:text")).length === 0
        ) {
          removedEmptyParagraphCount += 1;
        }
        deletedIds.add(descendantId);
        blocks.delete(descendantId);
      }
      removedCount = deletedIds.size;
      if (noteChildren.length > 0) {
        noteChildren.delete(0, noteChildren.length);
      }
      if (removedCount > 0) {
        removeDeletedBlockReferences(blocks, deletedIds);
        pruneDeletedCanvasOwnership(blocks, [...deletedIds]);
      }
    }

    let operationIndex = 0;
    const subtreeSize = (operation: MarkdownOperation): number => 1 + (
      operation.type === "list"
        ? (operation.children ?? []).reduce((count, child) => count + subtreeSize(child), 0)
        : 0
    );

    // AFFiNE v0.27.4 list/list-model.ts permits affine:list parents, and its
    // BlockModel derives hierarchy from sys:children (sys:parent stays null).
    // Each sibling sequence owns its anchor so descendants do not move the next
    // sibling into their parent's subtree.
    const appendOperations = (operations: MarkdownOperation[], initialPlacement?: AppendPlacement): void => {
      let lastInsertedBlockId: string | undefined;
      for (const operation of operations) {
        const currentOperationIndex = operationIndex++;
        const placement = lastInsertedBlockId ? { afterBlockId: lastInsertedBlockId } : initialPlacement;
        let insertedBlockId: string;
        try {
          const normalized = normalizeAppendBlockInput(markdownOperationToAppendInput(
            operation, parsed.docId, parsed.workspaceId, strict, placement,
          ));
          const context = resolveInsertContext(blocks, normalized);
          const { blockId, block, flavour, extraBlocks } = createBlock(normalized, blocks, context.parentBlock.get("sys:flavour"));
          blocks.set(blockId, block);
          applySurfaceImageDefaultSize(block, context.parentBlock.get("sys:flavour"));
          for (const extra of extraBlocks ?? []) {
            blocks.set(extra.blockId, extra.block);
          }
          if (context.insertIndex >= context.children.length) {
            context.children.push([blockId]);
          } else {
            context.children.insert(context.insertIndex, [blockId]);
          }
          if (context.parentBlock.get("sys:flavour") === "affine:database" && flavour === "affine:paragraph") {
            databaseRows.push(block);
          }
          blockIds.push(blockId);
          lastInsertedBlockId = insertedBlockId = blockId;
        } catch (error) {
          handleMarkdownOperationFailure(error, {
            strict,
            replaceExisting,
            operationIndex: currentOperationIndex,
          });
          // A failed parent cannot own children. Skip the whole subtree rather
          // than silently promoting its descendants into the current level.
          const skipped = subtreeSize(operation);
          skippedCount += skipped;
          operationIndex += skipped - 1;
          continue;
        }
        if (operation.type === "list" && operation.children?.length) {
          appendOperations(operation.children, { parentId: insertedBlockId });
        }
      }
    };
    appendOperations(parsed.operations, replaceParentId ? { parentId: replaceParentId } : parsed.placement);
    verifyAttachments?.();
    return {
      appendedCount: blockIds.length,
      skippedCount,
      removedCount,
      removedEmptyParagraphCount,
      blockIds,
    };
  }

  async function applyMarkdownOperationsInternal<T extends { operations: MarkdownOperation[] }>(parsed: {
    workspaceId: string;
    docId: string;
    strict?: boolean;
    placement?: AppendPlacement;
    replaceExisting?: boolean;
  }, prepareMarkdown: (doc: Y.Doc) => T) {
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);

    try {
      await joinWorkspace(socket, parsed.workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, parsed.workspaceId, parsed.docId);
      if (!snapshot.missing) {
        throw new Error(`Document ${parsed.docId} was not found in workspace ${parsed.workspaceId}.`);
      }

      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const parsedMarkdown = prepareMarkdown(doc);
      const pendingUpdate = captureDocUpdate(doc);
      const databaseRows: Y.Map<any>[] = [];
      const result = applyMarkdownOperationsToDoc(doc, { ...parsed, operations: parsedMarkdown.operations }, databaseRows);
      await setNewDatabaseRowCreators(databaseRows);

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, parsed.workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      return { ...result, parsedMarkdown };
    } finally {
      socket.disconnect();
    }
  }

  function preflightMarkdownOperationsBeforeCreate(
    operations: MarkdownOperation[],
    workspaceId: string,
    strict: boolean,
  ): void {
    const skeleton = createDocSkeleton("Markdown preflight");
    try {
      applyMarkdownOperationsToDoc(skeleton.doc, {
        workspaceId,
        docId: "markdown-preflight",
        operations,
        strict,
        placement: { parentId: skeleton.noteId },
      }, []);
    } finally {
      skeleton.doc.destroy();
    }
  }

  async function createDocInternal(parsed: CreateDocInput): Promise<CreateDocResult> {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required. Provide it or set AFFINE_WORKSPACE_ID.");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectForDocumentCreation(wsUrl, cookie, bearer);
    try {
      await joinForDocumentCreation(socket, workspaceId);

      assertDocumentCreationPlacementSupported(socket, parsed);
      const docId = generateId();
      const title = parsed.title || "Untitled";
      const docShell = createDocSkeleton(title, parsed.content);
      await commitNewDocument(socket, workspaceId, docId, title, docShell.doc);

      return {
        workspaceId,
        docId,
        title,
        parentDocId: null,
        linkedToParent: false,
        warnings: [],
      };
    } finally {
      socket.disconnect();
    }
  }

  function assertDocumentCreationPlacementSupported(
    socket: WorkspaceSocket, placement: Pick<CreateDocInput, "parentDocId" | "folderId">,
  ): void {
    if (usesWorkspaceLifecycle(socket) && (placement.parentDocId?.trim() || placement.folderId?.trim())) {
      throw new ToolFailure(
        "Creating directly in a parent document or folder is unavailable with protocol 2. Create at the workspace root.",
        "sync_protocol_unsupported",
      );
    }
  }

  async function assertParentDocumentExistsBeforeCreate(
    workspaceId: string,
    parentDocId: string | undefined,
  ): Promise<void> {
    const normalizedParentDocId = parentDocId?.trim();
    if (!normalizedParentDocId) return;

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(
      wsUrlFromGraphQLEndpoint(endpoint),
      cookie,
      bearer,
    );
    try {
      await joinWorkspace(socket, workspaceId);
      assertDocumentCreationPlacementSupported(socket, { parentDocId });
      await assertMoveResourcesExist(socket, workspaceId, [normalizedParentDocId]);
    } finally {
      socket.disconnect();
    }
  }

  async function finalizeDocPlacement(parsed: {
    workspaceId: string;
    docId: string;
    parentDocId?: string;
    context: string;
  }): Promise<{ parentDocId: string | null; linkedToParent: boolean; warnings: string[] }> {
    const parentDocId = parsed.parentDocId?.trim();
    if (!parentDocId) {
      return { parentDocId: null, linkedToParent: false, warnings: [] };
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, parsed.workspaceId);
      const workspaceSnapshot = await loadDoc(socket, parsed.workspaceId, parsed.workspaceId);
      if (!workspaceSnapshot.missing) {
        return {
          parentDocId,
          linkedToParent: false,
          warnings: [`${parsed.context}: workspace metadata could not be loaded to verify parent doc "${parentDocId}". Link it manually.`],
        };
      }

      const workspaceDoc = new Y.Doc();
      Y.applyUpdate(workspaceDoc, Buffer.from(workspaceSnapshot.missing, "base64"));
      const parentExists = getWorkspacePageEntries(workspaceDoc.getMap("meta")).some(page => page.id === parentDocId);
      if (!parentExists) {
        return {
          parentDocId,
          linkedToParent: false,
          warnings: [`${parsed.context}: parent doc "${parentDocId}" was not found in workspace "${parsed.workspaceId}". Doc was left at the workspace root.`],
        };
      }

      try {
        await appendBlockInternal({
          workspaceId: parsed.workspaceId,
          docId: parentDocId,
          type: "embed_linked_doc",
          pageId: parsed.docId,
        });
        return { parentDocId, linkedToParent: true, warnings: [] };
      } catch (error) {
        const warning = parentLinkWarningOrThrow(
          error,
          `${parsed.context}: doc created but could not be linked to parent doc "${parentDocId}". Link it manually.`,
        );
        return {
          parentDocId,
          linkedToParent: false,
          warnings: [warning],
        };
      }
    } finally {
      socket.disconnect();
    }
  }

  /** Link a created document into its folder, preserving creation success with warnings on failure. */
  async function finalizeDocFolderPlacement(parsed: {
    workspaceId: string;
    docId: string;
    folderId?: string;
  }): Promise<{
    folderId: string | null;
    folderLinked: boolean;
    folderNodeId: string | null;
    warnings: string[];
  }> {
    const folderId = parsed.folderId?.trim();
    if (!folderId) {
      return { folderId: null, folderLinked: false, folderNodeId: null, warnings: [] };
    }

    let socket: WorkspaceSocket | undefined;
    try {
      const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
      socket = await connectWorkspaceSocket(
        wsUrlFromGraphQLEndpoint(endpoint),
        cookie,
        bearer,
      );
      await joinWorkspace(socket, parsed.workspaceId);
      const link = await addOrganizeLinkToFolder(socket, parsed.workspaceId, {
        folderId,
        type: "doc",
        targetId: parsed.docId,
      });
      return {
        folderId: link.parentId,
        folderLinked: true,
        folderNodeId: link.id,
        warnings: [],
      };
    } catch (err: any) {
      return {
        folderId: null,
        folderLinked: false,
        folderNodeId: null,
        warnings: [`Doc created but could not be placed in folder "${folderId}": ${err?.message ?? "unknown error"}`],
      };
    } finally {
      socket?.disconnect();
    }
  }

  function createDocSkeleton(title: string, content = ""): {
    doc: Y.Doc;
    blocks: Y.Map<any>;
    pageId: string;
    surfaceId: string;
    noteId: string;
  } {
    const doc = new Y.Doc();
    const blocks = doc.getMap("blocks");
    const pageId = generateId();
    const page = new Y.Map();
    setSysFields(page, pageId, "affine:page");
    const titleText = new Y.Text();
    titleText.insert(0, title);
    page.set("prop:title", titleText);
    page.set("sys:children", new Y.Array());
    blocks.set(pageId, page);

    const surfaceId = generateId();
    const surface = new Y.Map();
    setSysFields(surface, surfaceId, "affine:surface");
    surface.set("sys:parent", null);
    surface.set("sys:children", new Y.Array());
    const elements = new Y.Map<any>();
    elements.set("type", "$blocksuite:internal:native$");
    elements.set("value", new Y.Map<any>());
    surface.set("prop:elements", elements);
    blocks.set(surfaceId, surface);
    (page.get("sys:children") as Y.Array<any>).push([surfaceId]);

    const noteId = generateId();
    const note = new Y.Map();
    setSysFields(note, noteId, "affine:note");
    note.set("sys:parent", null);
    note.set("prop:displayMode", "both");
    note.set("prop:xywh", DEFAULT_NOTE_XYWH);
    note.set("prop:index", "a0");
    note.set("prop:hidden", false);
    note.set("prop:background", buildDefaultNoteBackground());
    const skeletonNoteChildren = new Y.Array<string>();
    note.set("sys:children", skeletonNoteChildren);
    blocks.set(noteId, note);
    (page.get("sys:children") as Y.Array<any>).push([noteId]);

    const skeletonParaId = generateId();
    const skeletonPara = new Y.Map();
    setSysFields(skeletonPara, skeletonParaId, "affine:paragraph");
    skeletonPara.set("sys:parent", null);
    skeletonPara.set("sys:children", new Y.Array());
    skeletonPara.set("prop:type", "text");
    skeletonPara.set("prop:text", makeText(content));
    blocks.set(skeletonParaId, skeletonPara);
    skeletonNoteChildren.push([skeletonParaId]);

    return { doc, blocks, pageId, surfaceId, noteId };
  }

  function makeWorkspacePageEntry(docId: string, title: string): Y.Map<any> {
    const entry = new Y.Map();
    const createdAt = Date.now();
    entry.set("id", docId);
    entry.set("title", title);
    entry.set("createDate", createdAt);
    entry.set("updatedDate", createdAt);
    entry.set("tags", new Y.Array());
    return entry;
  }

  function appendWorkspacePageEntry(workspaceDoc: Y.Doc, docId: string, title: string): void {
    const wsMeta = workspaceDoc.getMap("meta");
    let pages = wsMeta.get("pages") as Y.Array<Y.Map<any>> | undefined;
    if (!pages) {
      pages = new Y.Array();
      wsMeta.set("pages", pages);
    }
    pages.push([makeWorkspacePageEntry(docId, title)]);
  }

  function defaultSemanticSections(pageType: SemanticPageType): SemanticSectionInput[] {
    switch (pageType) {
      case "meeting_notes":
        return [
          { title: "Attendees" },
          { title: "Agenda" },
          { title: "Notes" },
          { title: "Action Items" },
        ];
      case "project_hub":
        return [
          { title: "Overview" },
          { title: "Milestones" },
          { title: "Risks" },
          { title: "References" },
        ];
      case "spec_page":
        return [
          { title: "Context" },
          { title: "Goals" },
          { title: "Non-Goals" },
          { title: "Proposal" },
          { title: "Open Questions" },
        ];
      case "wiki_page":
      default:
        return [
          { title: "Summary" },
          { title: "Details" },
          { title: "Related Resources" },
        ];
    }
  }

  function normalizeSemanticSections(
    pageType: SemanticPageType | undefined,
    sections: SemanticSectionInput[] | undefined
  ): SemanticSectionInput[] {
    const source = sections ?? defaultSemanticSections(pageType ?? "wiki_page");
    return source.map((section) => ({
      title: section.title.trim(),
      paragraphs: section.paragraphs?.map((paragraph) => paragraph.trim()).filter(Boolean),
      bullets: section.bullets?.map((bullet) => bullet.trim()).filter(Boolean),
      callouts: section.callouts?.map((callout) => callout.trim()).filter(Boolean),
    }));
  }

  function semanticSectionToAppendInputs(section: SemanticSectionInput): SemanticBlockDraft[] {
    const inputs: SemanticBlockDraft[] = [
      {
        type: "heading",
        text: section.title,
        level: 2,
      },
    ];

    for (const paragraph of section.paragraphs ?? []) {
      inputs.push({
        type: "paragraph",
        text: paragraph,
      });
    }

    for (const bullet of section.bullets ?? []) {
      inputs.push({
        type: "list",
        text: bullet,
        style: "bulleted",
      });
    }

    for (const callout of section.callouts ?? []) {
      inputs.push({
        type: "callout",
        text: callout,
      });
    }

    return inputs;
  }

  function appendNativeBlocks(
    blocks: Y.Map<any>,
    parentId: string,
    inputs: SemanticBlockDraft[],
    workspaceId: string,
    docId: string,
    strict: boolean = true,
    initialPlacement?: AppendPlacement
  ): { blockIds: string[]; headingIds: string[] } {
    const parentBlock = findBlockById(blocks, parentId);
    if (!parentBlock) {
      throw new Error(`Target parent block '${parentId}' was not found.`);
    }
    let anchorPlacement: AppendPlacement | undefined = initialPlacement ?? { parentId };
    const blockIds: string[] = [];
    const headingIds: string[] = [];

    for (const input of inputs) {
      const normalized = normalizeAppendBlockInput({
        workspaceId,
        docId,
        strict,
        placement: anchorPlacement,
        ...input,
      });
      const context = resolveInsertContext(blocks, normalized);
      const { blockId, block, extraBlocks } = createBlock(normalized, blocks, context.parentBlock.get("sys:flavour"));
      blocks.set(blockId, block);
      applySurfaceImageDefaultSize(block, context.parentBlock.get("sys:flavour"));
      if (Array.isArray(extraBlocks)) {
        for (const extra of extraBlocks) {
          blocks.set(extra.blockId, extra.block);
        }
      }
      if (context.insertIndex >= context.children.length) {
        context.children.push([blockId]);
      } else {
        context.children.insert(context.insertIndex, [blockId]);
      }
      blockIds.push(blockId);
      if (normalized.type === "heading") {
        headingIds.push(blockId);
      }
      anchorPlacement = { afterBlockId: blockId };
    }

    return { blockIds, headingIds };
  }

  function isHeadingBlock(block: Y.Map<any>): boolean {
    return block.get("sys:flavour") === "affine:paragraph" && /^h[1-6]$/.test(String(block.get("prop:type") || ""));
  }

  function getHeadingLevel(block: Y.Map<any>): number | null {
    const type = String(block.get("prop:type") || "");
    const match = type.match(/^h([1-6])$/);
    return match ? Number(match[1]) : null;
  }

  function normalizedText(value: unknown): string {
    return richTextValueToString(value).trim().toLocaleLowerCase();
  }

  function findSectionInsertionIndex(blocks: Y.Map<any>, noteId: string, sectionTitle: string): number {
    const noteBlock = findBlockById(blocks, noteId);
    if (!noteBlock) {
      throw new Error(`Note block '${noteId}' was not found.`);
    }
    const children = childIdsFrom(noteBlock.get("sys:children"));
    const target = normalizedText(sectionTitle);
    const matches = children.flatMap((id, index) => {
      const block = findBlockById(blocks, id);
      return block && isHeadingBlock(block) && normalizedText(block.get("prop:text")) === target ? [{ block, index }] : [];
    });
    const match = matches[0];
    if (!match) throw new Error(`Section heading '${sectionTitle}' was not found.`);
    if (matches.length > 1) {
      throw new ToolFailure(
        `Section heading '${sectionTitle}' is ambiguous. Use an exact block placement with append_block.`,
        "ambiguous_section_heading",
      );
    }
    const targetLevel = getHeadingLevel(match.block) ?? 2;
    let endIndex = match.index + 1;
    while (endIndex < children.length) {
      const nextBlock = findBlockById(blocks, children[endIndex]);
      if (nextBlock && isHeadingBlock(nextBlock) && (getHeadingLevel(nextBlock) ?? 2) <= targetLevel) break;
      endIndex += 1;
    }
    return endIndex;
  }

  type DocumentCreationProbe = Pick<
    DocumentCreationErrorInput,
    "contentPersisted" | "metadataPersisted"
  >;

  async function probeDocumentCreation(
    socket: any,
    workspaceId: string,
    docId: string,
    contentUpdate: Uint8Array,
  ): Promise<DocumentCreationProbe> {
    let contentPersisted: DocumentCreationProbe["contentPersisted"] = null;
    let metadataPersisted: DocumentCreationProbe["metadataPersisted"] = null;

    try {
      const contentSnapshot = await loadForDocumentCreation(socket, workspaceId, docId);
      if (typeof contentSnapshot.missing === "string") {
        // An occupied ID cannot prove or safely receive a replay of this creation.
        contentPersisted = snapshotContainsInitialDocumentUpdate(contentSnapshot.missing, contentUpdate) || null;
      } else if (typeof contentSnapshot.state !== "string") {
        contentPersisted = false;
      }
    } catch {
      // A failed read cannot distinguish a missing document from an accepted
      // write whose readback is temporarily unavailable.
    }

    try {
      const workspaceSnapshot = await loadForDocumentCreation(socket, workspaceId, workspaceId);
      if (typeof workspaceSnapshot.missing !== "string") {
        metadataPersisted = false;
      } else {
        const workspaceDoc = new Y.Doc();
        try {
          Y.applyUpdate(workspaceDoc, Buffer.from(workspaceSnapshot.missing, "base64"));
          const pageExists = getWorkspacePageEntries(workspaceDoc.getMap("meta"))
            .some(page => page.id === docId);
          if (!pageExists) {
            metadataPersisted = false;
          } else {
            const creator = await readDocumentCreator(socket, workspaceId, docId, creatorTransport);
            metadataPersisted = creator?.id === docId
              && typeof creator.createdBy === "string"
              && creator.createdBy.trim().length > 0;
          }
        } finally {
          workspaceDoc.destroy();
        }
      }
    } catch {
      metadataPersisted = null;
    }

    return { contentPersisted, metadataPersisted };
  }

  async function buildWorkspacePageMetadataUpdate(
    socket: any,
    workspaceId: string,
    docId: string,
    title: string,
  ): Promise<string | null> {
    const snapshotBase64 = (await loadForDocumentCreation(socket, workspaceId, workspaceId)).missing;
    if (typeof snapshotBase64 !== "string") {
      throw new Error(`Workspace metadata document ${workspaceId} was not found.`);
    }

    const workspaceDoc = new Y.Doc();
    Y.applyUpdate(workspaceDoc, Buffer.from(snapshotBase64, "base64"));
    const wsMeta = workspaceDoc.getMap("meta");
    if (getWorkspacePageEntries(wsMeta).some(page => page.id === docId)) {
      return null;
    }

    const pendingUpdate = captureDocUpdate(workspaceDoc);
    appendWorkspacePageEntry(workspaceDoc, docId, title);
    const wsDelta = pendingUpdate.finish();
    return Buffer.from(wsDelta).toString("base64");
  }

  async function ensureWorkspacePageMetadata(
    socket: any,
    workspaceId: string,
    docId: string,
    title: string,
    metadataUpdateBase64?: string,
  ): Promise<void> {
    if (metadataUpdateBase64) {
      const snapshot = await loadForDocumentCreation(socket, workspaceId, workspaceId);
      if (typeof snapshot.missing !== "string") {
        throw new Error(`Workspace metadata document ${workspaceId} was not found.`);
      }
      const workspaceDoc = new Y.Doc();
      Y.applyUpdate(workspaceDoc, Buffer.from(snapshot.missing, "base64"));
      if (getWorkspacePageEntries(workspaceDoc.getMap("meta")).some(page => page.id === docId)) {
        return;
      }
    }

    const updateBase64 = metadataUpdateBase64 ?? await buildWorkspacePageMetadataUpdate(
      socket,
      workspaceId,
      docId,
      title,
    );
    if (!updateBase64) return;
    await pushForDocumentCreation(socket, workspaceId, workspaceId, updateBase64);
  }

  /**
   * Reconcile one failed creation with the generated id. At most one identical
   * content retry and one deduplicated metadata retry are attempted; callers
   * must inspect the returned docId instead of starting a new creation.
   */
  async function reconcileDocumentCreation(
    socket: any,
    input: {
      workspaceId: string;
      docId: string;
      title: string;
      contentUpdateBase64: string;
      creatorId: string;
      metadataUpdateBase64?: string;
      stage: DocumentCreationErrorInput["stage"];
      cause: unknown;
    },
  ): Promise<void> {
    let lastError = input.cause;
    const contentUpdate = Buffer.from(input.contentUpdateBase64, "base64");
    let state = await probeDocumentCreation(socket, input.workspaceId, input.docId, contentUpdate);
    if (state.contentPersisted === true && state.metadataPersisted === true) {
      return;
    }

    if (
      input.stage === "content"
      && state.contentPersisted === false
    ) {
      try {
        await pushForDocumentCreation(
          socket,
          input.workspaceId,
          input.docId,
          input.contentUpdateBase64,
        );
      } catch (error) {
        lastError = error;
      }
      state = await probeDocumentCreation(socket, input.workspaceId, input.docId, contentUpdate);
    }

    if (state.contentPersisted === true && state.metadataPersisted === false) {
      try {
        // ensureWorkspacePageMetadata reloads and checks docId before writing,
        // so an ACK lost after the write cannot create a duplicate page entry.
        await ensureWorkspacePageMetadata(
          socket,
          input.workspaceId,
          input.docId,
          input.title,
          input.metadataUpdateBase64,
        );
      } catch (error) {
        lastError = error;
      }
      try {
        await ensureDocumentCreator(
          socket,
          input.workspaceId,
          input.docId,
          input.creatorId,
          creatorTransport,
        );
      } catch (error) {
        lastError = error;
      }
      state = await probeDocumentCreation(socket, input.workspaceId, input.docId, contentUpdate);
    }

    if (state.contentPersisted === true && state.metadataPersisted === true) {
      return;
    }

    const failureInput: DocumentCreationErrorInput = {
      workspaceId: input.workspaceId,
      docId: input.docId,
      title: input.title,
      stage: state.contentPersisted === true ? "metadata" : input.stage,
      contentPersisted: state.contentPersisted,
      metadataPersisted: state.metadataPersisted,
      cause: lastError,
    };
    throw new DocumentCreationError(failureInput);
  }

  async function commitNewDocument(
    socket: any,
    workspaceId: string,
    docId: string,
    title: string,
    doc: Y.Doc,
  ): Promise<void> {
    const content = Y.encodeStateAsUpdate(doc);
    if (usesWorkspaceLifecycle(socket)) {
      await createLifecycleDocument(socket, workspaceId, docId, title, content);
      return;
    }
    const creatorId = await fetchCurrentUserId(gql);
    const contentUpdateBase64 = Buffer.from(content).toString("base64");
    try {
      await pushForDocumentCreation(socket, workspaceId, docId, contentUpdateBase64);
    } catch (error) {
      await reconcileDocumentCreation(socket, {
        workspaceId,
        docId,
        title,
        contentUpdateBase64,
        creatorId,
        stage: "content",
        cause: error,
      });
      return;
    }

    let metadataUpdateBase64: string | undefined;
    try {
      metadataUpdateBase64 = (await buildWorkspacePageMetadataUpdate(
        socket,
        workspaceId,
        docId,
        title,
      )) ?? undefined;
      if (metadataUpdateBase64) {
        await pushForDocumentCreation(socket, workspaceId, workspaceId, metadataUpdateBase64);
      }
      await ensureDocumentCreator(socket, workspaceId, docId, creatorId, creatorTransport);
    } catch (error) {
      await reconcileDocumentCreation(socket, {
        workspaceId,
        docId,
        title,
        contentUpdateBase64,
        creatorId,
        metadataUpdateBase64,
        stage: "metadata",
        cause: error,
      });
    }
  }

  async function createSemanticPageInternal(parsed: SemanticPageInput): Promise<{
    workspaceId: string;
    docId: string;
    title: string;
    pageType: SemanticPageType;
    noteId: string;
    pageId: string;
    sectionHeadingIds: string[];
    blockIds: string[];
    parentLinked: boolean;
    warnings: string[];
  }> {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it or set AFFINE_WORKSPACE_ID.");
    }
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectForDocumentCreation(wsUrl, cookie, bearer);

    try {
      await joinForDocumentCreation(socket, workspaceId);

      assertDocumentCreationPlacementSupported(socket, parsed);
      const docId = generateId();
      const title = parsed.title || "Untitled";
      const pageType = parsed.pageType ?? "wiki_page";
      const sections = normalizeSemanticSections(pageType, parsed.sections);
      const docShell = createDocSkeleton(title);
      const { blockIds, headingIds } = appendNativeBlocks(
        docShell.blocks,
        docShell.noteId,
        sections.flatMap(semanticSectionToAppendInputs),
        workspaceId,
        docId
      );

      await commitNewDocument(socket, workspaceId, docId, title, docShell.doc);

      let parentLinked = false;
      const warnings: string[] = [];
      if (parsed.parentDocId) {
        try {
          await appendBlockInternal({
            workspaceId,
            docId: parsed.parentDocId,
            type: "embed_linked_doc",
            pageId: docId,
          });
          parentLinked = true;
        } catch (error) {
          warnings.push(parentLinkWarningOrThrow(
            error,
            `Semantic page created but could not be linked to parent doc "${parsed.parentDocId}". Link it manually.`,
          ));
        }
      }

      return {
        workspaceId,
        docId,
        title,
        pageType,
        noteId: docShell.noteId,
        pageId: docShell.pageId,
        sectionHeadingIds: headingIds,
        blockIds,
        parentLinked,
        warnings,
      };
    } finally {
      socket.disconnect();
    }
  }

  async function appendSemanticSectionInternal(parsed: AppendSemanticSectionInput): Promise<{
    workspaceId: string;
    docId: string;
    noteId: string;
    sectionTitle: string;
    sectionHeadingId: string;
    afterSectionTitle: string | null;
    blockIds: string[];
  }> {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it or set AFFINE_WORKSPACE_ID.");
    }
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);

    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) {
        throw new Error(`Document ${parsed.docId} was not found in workspace ${workspaceId}.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);

      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const noteId = ensureNoteBlock(blocks);
      const insertionIndex = parsed.afterSectionTitle
        ? findSectionInsertionIndex(blocks, noteId, parsed.afterSectionTitle)
        : childIdsFrom(findBlockById(blocks, noteId)?.get("sys:children")).length;
      const { blockIds, headingIds } = appendNativeBlocks(
        blocks,
        noteId,
        semanticSectionToAppendInputs({
          title: parsed.sectionTitle,
          paragraphs: parsed.paragraphs,
          bullets: parsed.bullets,
          callouts: parsed.callouts,
        }),
        workspaceId,
        parsed.docId,
        true,
        { parentId: noteId, index: insertionIndex }
      );

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      return {
        workspaceId,
        docId: parsed.docId,
        noteId,
        sectionTitle: parsed.sectionTitle,
        sectionHeadingId: headingIds[0] || blockIds[0],
        afterSectionTitle: parsed.afterSectionTitle ?? null,
        blockIds,
      };
    } finally {
      socket.disconnect();
    }
  }

  type LifecycleDiscoveryPage = Pick<WorkspacePageEntry, "id" | "title" | "createDate" | "updatedDate" | "inTrash" | "tagsArray">;

  async function readLifecycleDiscoveryPages(
    socket: WorkspaceSocket, workspaceId: string, meta: Y.Map<any>,
  ): Promise<LifecycleDiscoveryPage[]> {
    const inventory = await listWorkspaceLifecycleDocs(socket, workspaceId);
    const previousPages = new Map(getWorkspacePageEntries(meta).map(page => [page.id, page]));
    return inventory.map(entry => ({
      id: entry.docId,
      title: null,
      createDate: previousPages.get(entry.docId)?.createDate ?? null,
      updatedDate: normalizeWorkspacePageTimestamp(entry.timestamp),
      inTrash: entry.lifecycle === "trashed",
      tagsArray: previousPages.get(entry.docId)?.tagsArray ?? null,
    }));
  }

  async function readLifecycleTitles(
    socket: WorkspaceSocket, workspaceId: string, ids: string[], allowUnavailable = false,
  ): Promise<Map<string, string | null>> {
    const titles = new Map<string, string | null>();
    const ackTimeoutMs = Number(process.env.AFFINE_WS_ACK_TIMEOUT_MS);
    // A list page should keep its inventory even when upstream title reads stall.
    const listBudget = ackTimeoutMs > 0 ? Math.min(ackTimeoutMs, 5_000) : 5_000;
    const budgetMs = allowUnavailable ? listBudget : 15_000;
    const deadline = performance.now() + budgetMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let complete = false;
    const timeRemaining = () => !complete && performance.now() < deadline;
    const budget = new Promise<void>(resolve => { timer = setTimeout(resolve, budgetMs); });
    try {
      for (let offset = 0; offset < ids.length && timeRemaining(); offset += 8) {
        const reads = ids.slice(offset, offset + 8).map(async docId => {
          const snapshot = await loadDoc(socket, workspaceId, docId);
          if (!timeRemaining() || snapshot.notFound === true) return;
          if (typeof snapshot.missing !== "string") {
            throw new ToolFailure("AFFiNE did not return an authoritative document snapshot.", "doc_lifecycle_unconfirmed");
          }
          const doc = new Y.Doc();
          try {
            applyReadableDocumentUpdate(doc, snapshot.missing);
            const blocks = doc.getMap("blocks");
            const pageId = findBlockIdByFlavour(blocks, "affine:page");
            const page = pageId ? findBlockById(blocks, pageId) : null;
            const title = asBlockText(page?.get("prop:title")) || null;
            if (timeRemaining()) titles.set(docId, title);
          } finally {
            doc.destroy();
          }
        });
        const result = await Promise.race([allowUnavailable ? Promise.allSettled(reads) : Promise.all(reads), budget]);
        if (result === undefined) break;
      }
      if (!allowUnavailable && !timeRemaining()) {
        throw new ToolFailure("Could not verify all document titles before the search deadline.", "title_search_workspace_timeout",
          "Browse with list_docs or use a smaller workspace to avoid interpreting incomplete title results as a complete search.");
      }
      return titles;
    } finally {
      complete = true;
      clearTimeout(timer);
    }
  }

  async function readWorkspaceSearchPages(socket: WorkspaceSocket, workspaceId: string, meta: Y.Map<any>) {
    if (!usesWorkspaceLifecycle(socket)) return getWorkspacePageEntries(meta);
    const pages = await readLifecycleDiscoveryPages(socket, workspaceId, meta);
    if (pages.length > 500) {
      throw new ToolFailure(
        "Protocol 2 title search supports up to 500 readable documents. Use list_docs to browse document pages.",
        "title_search_workspace_limit",
      );
    }
    const titles = await readLifecycleTitles(socket, workspaceId, pages.map(page => page.id));
    return pages.filter(page => titles.has(page.id)).map(page => ({ ...page, title: titles.get(page.id) ?? null }));
  }

  const listDocsHandler = async (parsed: { workspaceId?: string; first?: number; offset?: number; after?: string }) => {
      const workspaceId = parsed.workspaceId || defaults.workspaceId;
      if (!workspaceId) {
        throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
      }
      if (process.env.AFFINE_WS_PROTOCOL_VERSION === "2" && process.env.AFFINE_WS_JOIN_MODE !== "legacy") {
        const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
        const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
        const workspaceDoc = new Y.Doc();
        try {
          if (usesWorkspaceLifecycle(socket)) {
            await joinWorkspace(socket, workspaceId);
            const snapshot = await loadDoc(socket, workspaceId, workspaceId);
            if (typeof snapshot.missing === "string") {
              Y.applyUpdate(workspaceDoc, Buffer.from(snapshot.missing, "base64"));
            }
            const meta = workspaceDoc.getMap("meta");
            const pages = await readLifecycleDiscoveryPages(socket, workspaceId, meta);
            const tagOptions = getWorkspaceTagOptionMaps(meta).byId;
            const connection = buildWorkspaceListDocsFallbackConnection(workspaceId, pages.map(page => ({
              id: page.id, title: null, createdAt: page.createDate, updatedAt: page.updatedDate,
              inTrash: page.inTrash, tags: resolveTagLabels(getStringArray(page.tagsArray), tagOptions),
            })), parsed);
            const titles = await readLifecycleTitles(socket, workspaceId, connection.edges.map(edge => String(edge.node.id)), true);
            for (const edge of connection.edges) edge.node.title = titles.get(String(edge.node.id)) ?? null;
            return text(connection);
          }
        } finally {
          workspaceDoc.destroy();
          socket.disconnect();
        }
      }
      let data: ListDocsResponse | null = null;
      let workspacePermissionError: unknown = null;
      try {
        data = await requestListDocsWithPublicFallback(gql, {
          workspaceId,
          first: parsed.first,
          offset: parsed.offset,
          after: parsed.after,
        });
      } catch (error) {
        if (!isWorkspaceListDocsPermissionDenied(error)) {
          throw error;
        }
        workspacePermissionError = error;
      }
      const docs = data?.workspace?.docs;
      if (!workspacePermissionError && (!Array.isArray(docs?.edges) || !docs.pageInfo)) {
        throw new ToolFailure("AFFiNE did not return a document inventory for this workspace.", "workspace_doc_inventory_unavailable",
          "Check the active account and workspace, then retry. Do not infer that the workspace has no documents.");
      }

      const tagsByDocId = new Map<string, string[]>();
      const titlesByDocId = new Map<string, string>();
      const inTrashByDocId = new Map<string, boolean>();
      let workspacePageCount: number | null = null;
      let workspacePageIds: Set<string> | null = null;
      let workspacePages: WorkspacePageEntry[] | null = null;
      const deletedDocIds = acknowledgedDeletedDocs.idsFor(workspaceId);
      try {
        const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
        const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
        const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
        const wsDoc = new Y.Doc();
        try {
          await joinWorkspace(socket, workspaceId);
          const snapshot = await loadDoc(socket, workspaceId, workspaceId);
          if (snapshot.missing) {
            applyReadableDocumentUpdate(wsDoc, snapshot.missing);
            const meta = wsDoc.getMap("meta");
            const pages = getWorkspacePageEntries(meta);
            workspacePages = pages;
            workspacePageCount = pages.length;
            workspacePageIds = new Set(pages.map(page => page.id));
            for (const docId of deletedDocIds) {
              if (workspacePageIds.has(docId)) {
                deletedDocIds.delete(docId);
                acknowledgedDeletedDocs.forget(workspaceId, docId);
              }
            }
            const { byId } = getWorkspaceTagOptionMaps(meta);
            for (const page of pages) {
              if (page.title) {
                titlesByDocId.set(page.id, page.title);
              }
              const tagEntries = getStringArray(page.tagsArray);
              tagsByDocId.set(page.id, resolveTagLabels(tagEntries, byId));
              inTrashByDocId.set(page.id, page.inTrash);
            }
          }
          const graphEdges = Array.isArray(docs?.edges) ? docs.edges : [];
          if (workspacePageIds && graphEdges.length > workspacePageIds.size) {
            for (const edge of graphEdges) {
              const nodeId = edge?.node?.id;
              if (typeof nodeId !== "string" || workspacePageIds.has(nodeId)) {
                continue;
              }
              const edgeSnapshot = await loadDoc(socket, workspaceId, nodeId);
              // Treat timestamp-only responses as deleted tombstones so list_docs can
              // hide stale GraphQL edges after delete_doc eventually converges.
              const edgeExists = Boolean(edgeSnapshot.missing || edgeSnapshot.state);
              if (!edgeExists) {
                deletedDocIds.add(nodeId);
              }
            }
          }
        } finally {
          wsDoc.destroy();
          socket.disconnect();
        }
      } catch (error) {
        if (workspacePermissionError) {
          throw workspacePermissionError;
        }
        // Keep list_docs available even when workspace snapshot fetch fails.
      }

      if (workspacePermissionError) {
        if (!workspacePages) {
          throw workspacePermissionError;
        }
        return text(buildWorkspaceListDocsFallbackConnection(
          workspaceId,
          workspacePages.map((page) => ({
            id: page.id,
            title: page.title,
            createdAt: page.createDate,
            updatedAt: page.updatedDate ?? page.createDate,
            tags: tagsByDocId.get(page.id) || [],
            inTrash: inTrashByDocId.get(page.id) ?? page.inTrash,
          })),
          parsed,
          deletedDocIds,
        ));
      }

      const mergedEdges = Array.isArray(docs?.edges)
        ? docs.edges.map((edge: any) => {
            const node = edge?.node;
            if (!node || typeof node.id !== "string") {
              return edge;
            }
            return {
              ...edge,
              node: {
                ...node,
                title: titlesByDocId.get(node.id) || node.title,
                tags: tagsByDocId.get(node.id) || [],
                inTrash: inTrashByDocId.get(node.id) ?? false,
              },
            };
          })
        : [];

      const filteredConnection = docs?.pageInfo
        ? filterWorkspaceListDocsConnection({
            totalCount: typeof docs.totalCount === "number" ? docs.totalCount : 0,
            pageInfo: docs.pageInfo,
            edges: mergedEdges,
          }, deletedDocIds)
        : null;
      const visibleEdges = filteredConnection?.edges ?? mergedEdges;

      const correctedTotalCount =
        typeof docs?.totalCount === "number" &&
        typeof workspacePageCount === "number" &&
        (
          deletedDocIds.size > 0 ||
          visibleEdges.length === workspacePageCount
        ) &&
        workspacePageCount < docs.totalCount
          ? workspacePageCount
          : docs?.totalCount;

      const correctedPageInfo = docs?.pageInfo
        ? {
            ...(filteredConnection?.pageInfo ?? docs.pageInfo),
          }
        : docs?.pageInfo;

      const mergedDocs = {
        ...docs,
        totalCount: correctedTotalCount,
        pageInfo: correctedPageInfo,
        edges: visibleEdges,
      };

      return text(mergedDocs);
    };
  server.registerTool(
    "list_docs",
    {
      title: "List Documents",
      description: "List documents in a workspace (GraphQL), falling back to bounded workspace metadata when GraphQL document access is denied. Each doc includes an inTrash flag; fallback summary, public, and defaultRole values are null. GraphQL and fallback cursors are not interchangeable; restart pagination without after if a cursor is rejected.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        first: PageSize.optional(),
        offset: PageOffset.optional(),
        after: z.string().optional().describe("Cursor from pageInfo.endCursor for fetching the next page.")
      }
    },
    listDocsHandler as any
  );

  const listTagsHandler = async (parsed: { workspaceId?: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, workspaceId);
      const workspaceRoot = requireWorkspaceRootSnapshot(workspaceId, snapshot);

      const wsDoc = new Y.Doc();
      Y.applyUpdate(wsDoc, Buffer.from(workspaceRoot, "base64"));
      const meta = wsDoc.getMap("meta");
      const pages = getWorkspacePageEntries(meta);
      const { options, byId } = getWorkspaceTagOptionMaps(meta);

      const tagCounts = new Map<string, number>();
      for (const option of options) {
        const normalized = option.value.trim();
        if (!normalized || tagCounts.has(normalized)) {
          continue;
        }
        tagCounts.set(normalized, 0);
      }

      for (const page of pages) {
        const uniqueTags = new Set<string>();
        const resolved = resolveTagLabels(getStringArray(page.tagsArray), byId);
        for (const tag of resolved) {
          const normalized = tag.trim();
          if (!normalized) {
            continue;
          }
          uniqueTags.add(normalized);
        }
        for (const tag of uniqueTags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
        }
      }

      const tags = [...tagCounts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([name, docCount]) => ({ name, docCount }));

      return text({
        workspaceId,
        totalTags: tags.length,
        tags,
      });
    } finally {
      socket.disconnect();
    }
  };
  const getSearchMatchRank = (
    title: string | null,
    query: RegExp,
    matchMode: "substring" | "prefix" | "exact",
  ): number | null => {
    if (!title) return null;
    const comparable = title.normalize("NFKC");
    const match = query.exec(comparable);
    if (!match) return null;
    const isPrefix = match.index === 0;
    const isExact = isPrefix && match[0].length === comparable.length;
    if (matchMode === "exact") return isExact ? 0 : null;
    if (matchMode === "prefix" && !isPrefix) return null;
    return isExact ? 0 : isPrefix ? 1 : 2;
  };

  // search_docs: fast title search via workspace metadata (no per-doc loading needed)
  const searchDocsHandler = async (parsed: {
    workspaceId?: string;
    query: string;
    limit?: number;
    matchMode?: "substring" | "prefix" | "exact";
    tag?: string;
    sortBy?: "relevance" | "updatedAt";
    sortDirection?: "asc" | "desc";
    offset?: number;
    view?: "full" | "compact";
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const q = (parsed.query ?? "").normalize("NFKC").trim();
    if (!q) throw new Error("query is required.");
    const query = unicodeLiteralPattern(q);
    const limit = parsed.limit ?? 20;
    const offset = parsed.offset ?? 0;
    const matchMode = parsed.matchMode ?? "substring";
    const sortBy = parsed.sortBy ?? "relevance";
    const sortDirection = parsed.sortDirection ?? "desc";
    const normalizedTag = (parsed.tag ?? "").normalize("NFKC").trim();
    const tagPattern = normalizedTag ? unicodeLiteralPattern(normalizedTag) : undefined;

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const wsDoc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, workspaceId);
      const workspaceRoot = usesWorkspaceLifecycle(socket) && snapshot.notFound
        ? undefined
        : requireWorkspaceRootSnapshot(workspaceId, snapshot);
      if (workspaceRoot) applyReadableDocumentUpdate(wsDoc, workspaceRoot);
      const meta = wsDoc.getMap("meta");
      const pages = await readWorkspaceSearchPages(socket, workspaceId, meta);
      const compact = parsed.view === "compact";
      const tagOptions = !compact || normalizedTag ? getWorkspaceTagOptionMaps(meta).byId : undefined;
      const pageTags = (page: LifecycleDiscoveryPage) =>
        tagOptions ? resolveTagLabels(getStringArray(page.tagsArray), tagOptions) : [];
      const filtered: Array<{ page: LifecycleDiscoveryPage; rank: number; updatedTimestamp: number; tags?: string[] }> = [];
      for (const page of pages) {
        const rank = getSearchMatchRank(page.title, query, matchMode);
        if (rank === null) continue;
        const tags = normalizedTag ? pageTags(page) : undefined;
        if (tagPattern && !tags?.some(tag => tagPattern.test(tag.normalize("NFKC")))) continue;
        filtered.push({ page, rank, updatedTimestamp: page.updatedDate ?? page.createDate ?? 0, tags });
      }

      filtered.sort((a, b) => {
        if (sortBy === "updatedAt") {
          const diff = a.updatedTimestamp - b.updatedTimestamp;
          if (diff !== 0) {
            return sortDirection === "asc" ? diff : -diff;
          }
        } else if (a.rank !== b.rank) {
          return a.rank - b.rank;
        } else if (a.updatedTimestamp !== b.updatedTimestamp) {
          return b.updatedTimestamp - a.updatedTimestamp;
        }
        const titleOrder = (a.page.title ?? "").localeCompare(b.page.title ?? "");
        return titleOrder !== 0 ? titleOrder : a.page.id.localeCompare(b.page.id);
      });

      const totalCount = filtered.length;
      const baseUrl = compact ? undefined : affineBaseUrl(endpoint, gql.baseUrl);
      const matches = filtered.slice(offset, offset + limit).map(({ page, tags, updatedTimestamp }) => {
        const identity = { docId: page.id, title: page.title, inTrash: page.inTrash };
        if (compact) return identity;
        return {
          docId: identity.docId,
          title: identity.title,
          tags: tags ?? pageTags(page),
          updatedAt: updatedTimestamp > 0 ? new Date(updatedTimestamp).toISOString() : null,
          url: `${baseUrl}/workspace/${workspaceId}/${page.id}`,
          inTrash: identity.inTrash,
        };
      });
      const hasMore = offset + matches.length < totalCount;

      return text({
        query: parsed.query,
        tag: parsed.tag ?? null,
        matchMode,
        sortBy,
        sortDirection,
        limit,
        totalCount,
        results: matches,
        offset,
        hasMore,
        truncated: hasMore,
        nextOffset: hasMore ? offset + matches.length : null,
      });
    } finally {
      wsDoc.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "search_docs",
    {
      title: "Search Documents by Title",
      description: "Fast search for documents by title using workspace metadata. Much faster than exporting each doc. Returns docId, title, and inTrash for each match; full results also include the direct URL. Both views include pagination (hasMore, truncated, and nextOffset).",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)."),
        query: z.string().describe("Search query — matched case-insensitively against doc titles."),
        limit: BoundedSearchLimit.optional().describe("Max results to return (default: 20, maximum: 200)."),
        offset: BoundedOffset.optional().describe("Zero-based result offset for paging through matches (default: 0)."),
        matchMode: z.enum(["substring", "prefix", "exact"]).optional().describe("How to match titles (default: substring)."),
        tag: z.string().optional().describe("Optional tag filter (case-insensitive substring match against resolved tag names)."),
        sortBy: z.enum(["relevance", "updatedAt"]).optional().describe("Sort by match relevance (default) or by updatedAt."),
        sortDirection: z.enum(["asc", "desc"]).optional().describe("Sort direction for updatedAt sorting (default: desc)."),
        view: z.enum(["full", "compact"]).optional().describe("Compact returns only docId, title, and inTrash for each match."),
      },
    },
    searchDocsHandler as any
  );

  const findDocByTitleHandler = async (parsed: {
    workspaceId?: string;
    title: string;
    caseInsensitive?: boolean;
    limit?: number;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const title = parsed.title;
    if (!title || title.length === 0) {
      throw new Error("title is required and must be non-empty.");
    }
    const limit = parsed.limit ?? 50;
    const caseInsensitive = parsed.caseInsensitive ?? false;
    const target = caseInsensitive ? unicodeLiteralPattern(title.normalize("NFKC")) : undefined;

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const wsDoc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, workspaceId);
      const workspaceRoot = usesWorkspaceLifecycle(socket) && snapshot.notFound
        ? undefined
        : requireWorkspaceRootSnapshot(workspaceId, snapshot);
      if (workspaceRoot) applyReadableDocumentUpdate(wsDoc, workspaceRoot);
      const meta = wsDoc.getMap("meta");
      const pages = await readWorkspaceSearchPages(socket, workspaceId, meta);

      type Match = { id: string; title: string; createdAt: string | null; updatedAt: string | null; inTrash: boolean };
      const matches: Match[] = [];
      let truncated = false;
      for (const page of pages) {
        const pageTitle = page.title ?? "";
        if (target) {
          const comparable = pageTitle.normalize("NFKC");
          const match = target.exec(comparable);
          if (!match || match.index !== 0 || match[0].length !== comparable.length) continue;
        } else if (pageTitle !== title) continue;
        if (matches.length >= limit) {
          // We hit `limit` on a previous iteration and now found another match —
          // there are genuinely more matches than the cap.
          truncated = true;
          break;
        }
        // A doc that has never been edited after creation has no
        // `updatedDate` in workspace meta — fall back to `createDate` so
        // `updatedAt` is always populated, consistent with `search_docs`.
        const updatedTimestamp = page.updatedDate ?? page.createDate;
        matches.push({
          id: page.id,
          title: pageTitle,
          createdAt: page.createDate ? new Date(page.createDate).toISOString() : null,
          updatedAt: updatedTimestamp ? new Date(updatedTimestamp).toISOString() : null,
          inTrash: page.inTrash,
        });
      }

      return text({
        query: title,
        caseInsensitive,
        matches,
        workspaceDocCount: pages.length,
        truncated,
      });
    } finally {
      wsDoc.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "find_doc_by_title",
    {
      title: "Find Doc by Title",
      description:
        "Resolve docs by exact title. Returns ALL matches up to `limit` (callers handle ambiguity). " +
        "Case-sensitive by default; pass `caseInsensitive: true` to fold case. " +
        "Reads workspace metadata — fast, no per-doc fetch. " +
        "Unlike `search_docs` (which is always case-insensitive and capped at limit 20), this tool defaults to case-sensitive matching and returns up to `limit` matches (default 50, max 200). " +
        "Prefer this over `search_docs` when you know the exact title and want every match. " +
        "Returns: { query, caseInsensitive, matches: [{ id, title, createdAt, updatedAt, inTrash }], workspaceDocCount, truncated }.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if AFFINE_WORKSPACE_ID is set)."),
        title: z.string().min(1).describe("The exact title to match."),
        caseInsensitive: z.boolean().optional().describe("If true, fold case for comparison (default: false)."),
        limit: z.number().int().positive().max(200).optional().describe("Max matches to return (default: 50)."),
      },
    },
    findDocByTitleHandler as any
  );

  server.registerTool(
    "list_tags",
    {
      title: "List Tags",
      description: "List all workspace-level tags and the number of documents attached to each tag. Use this before tag mutation when the exact tag name or id is unknown.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
      },
    },
    listTagsHandler as any
  );

  const listDocsByTagHandler = async (parsed: { workspaceId?: string; tag: string; ignoreCase?: boolean }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const tag = normalizeTag(parsed.tag);
    const ignoreCase = parsed.ignoreCase ?? true;

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, workspaceId);
      const workspaceRoot = requireWorkspaceRootSnapshot(workspaceId, snapshot);

      const wsDoc = new Y.Doc();
      Y.applyUpdate(wsDoc, Buffer.from(workspaceRoot, "base64"));
      const meta = wsDoc.getMap("meta");
      const pages = getWorkspacePageEntries(meta);
      const { byId } = getWorkspaceTagOptionMaps(meta);
      const docs = pages
        .map((page) => {
          const rawTags = getStringArray(page.tagsArray);
          const tags = resolveTagLabels(rawTags, byId);
          return {
            id: page.id,
            title: page.title,
            createDate: page.createDate,
            updatedDate: page.updatedDate,
            tags,
            rawTags,
            inTrash: page.inTrash,
          };
        })
        .filter((page) => hasTag(page.tags, tag, ignoreCase) || hasTag(page.rawTags, tag, ignoreCase))
        .map(({ rawTags: _rawTags, ...page }) => page);

      return text({
        workspaceId,
        tag,
        ignoreCase,
        totalDocs: docs.length,
        docs,
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "list_docs_by_tag",
    {
      title: "List Documents By Tag",
      description: "List documents that contain the requested tag. This is read-only and each result includes title metadata and an inTrash flag.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        tag: TagName.describe("Tag name to match against workspace tag labels."),
        ignoreCase: z.boolean().optional().describe("Case-insensitive tag matching (default: true)."),
      },
    },
    listDocsByTagHandler as any
  );

  async function writeVerifiedTagUpdate(
    socket: WorkspaceSocket,
    workspaceId: string,
    pending: ReturnType<typeof captureDocUpdate>,
    confirm: (meta: Y.Map<any>) => boolean,
  ): Promise<void> {
    const update = Buffer.from(pending.finish()).toString("base64");
    try {
      await pushDocUpdate(socket, workspaceId, workspaceId, update);
    } catch {
      // Re-read the authoritative workspace metadata after an uncertain ACK.
    }
    let observed: Y.Doc | undefined;
    try {
      const snapshot = requireWorkspaceRootSnapshot(workspaceId, await loadDoc(socket, workspaceId, workspaceId));
      observed = decodeTagMutationRoot(snapshot);
      if (confirm(observed.getMap("meta"))) return;
    } catch {
      // An unavailable or malformed read cannot confirm a tag change.
    } finally {
      observed?.destroy();
    }
    throw new ToolFailure(
      "The workspace tag change could not be verified.",
      "workspace_tag_write_unconfirmed",
      "Read the workspace tags or the document's tags before retrying.",
    );
  }

  const createTagHandler = async (parsed: { workspaceId?: string; tag: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const tag = normalizeTag(parsed.tag);

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (!snapshot.missing) {
        throw new Error(`Workspace root document not found for workspace ${workspaceId}`);
      }

      const wsDoc = new Y.Doc();
      Y.applyUpdate(wsDoc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(wsDoc);
      const meta = wsDoc.getMap("meta");
      const { option, created } = ensureWorkspaceTagOption(meta, tag);
      if (!created) {
        return text({ workspaceId, tag, created: false });
      }

      await writeVerifiedTagUpdate(socket, workspaceId, pendingUpdate, observed =>
        getWorkspaceTagOptionMaps(observed).byId.get(option.id)?.value === option.value);
      return text({ workspaceId, tag, created: true });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "create_tag",
    {
      title: "Create Tag",
      description: "Create a workspace-level tag entry for future reuse. This does not attach the tag to a document; use add_tag_to_doc for that.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        tag: TagName.describe("Tag name to create in the workspace tag registry."),
      },
    },
    createTagHandler as any
  );

  // The workspace page entry is the canonical tag state. The legacy receipt
  // also reports whether the document snapshot was available as a courtesy.
  async function getTagSnapshotReceipt(
    socket: WorkspaceSocket,
    workspaceId: string,
    docId: string,
  ): Promise<{ docMetaSynced: boolean; warning: string | null }> {
    try {
      const snapshot = await loadDoc(socket, workspaceId, docId);
      return snapshot.missing
        ? { docMetaSynced: true, warning: null }
        : { docMetaSynced: false, warning: `Document ${docId} snapshot not found; workspace tag map was updated only.` };
    } catch {
      return {
        docMetaSynced: false,
        warning: `Document ${docId} snapshot could not be read; workspace tag metadata remains authoritative.`,
      };
    }
  }

  const addTagToDocHandler = async (parsed: { workspaceId?: string; docId: string; tag: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const tag = normalizeTag(parsed.tag);

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);

      const wsSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (!wsSnapshot.missing) {
        throw new Error(`Workspace root document not found for workspace ${workspaceId}`);
      }

      const wsDoc = new Y.Doc();
      Y.applyUpdate(wsDoc, Buffer.from(wsSnapshot.missing, "base64"));
      const workspaceUpdate = captureDocUpdate(wsDoc);
      const wsMeta = wsDoc.getMap("meta");
      const page = getWorkspacePageEntries(wsMeta).find((entry) => entry.id === parsed.docId);
      if (!page) {
        throw new Error(`docId ${parsed.docId} is not present in workspace ${workspaceId}`);
      }

      const { option, created: optionCreated } = ensureWorkspaceTagOption(wsMeta, tag);
      const { byId } = getWorkspaceTagOptionMaps(wsMeta);
      const pageTags = ensureTagArray(page.entry);
      const pageSync = syncTagArrayToOption(pageTags, tag, option, byId);
      const wsChanged = optionCreated || pageSync.changed;
      if (wsChanged) {
        await writeVerifiedTagUpdate(socket, workspaceId, workspaceUpdate, observed => {
          const currentPage = getWorkspacePageEntries(observed).find(entry => entry.id === parsed.docId);
          return getWorkspaceTagOptionMaps(observed).byId.get(option.id)?.value === option.value
            && getStringArray(currentPage?.tagsArray ?? null).includes(option.id);
        });
      }

      return text({
        workspaceId,
        docId: parsed.docId,
        tag,
        added: !pageSync.existed,
        tags: resolveTagLabels(getStringArray(pageTags), byId),
        ...await getTagSnapshotReceipt(socket, workspaceId, parsed.docId),
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "add_tag_to_doc",
    {
      title: "Add Tag To Document",
      description: "Attach a workspace tag to a document, creating the workspace tag option if needed. Document tags are stored in workspace metadata.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        tag: TagName.describe("Tag name to attach to the document."),
      },
    },
    addTagToDocHandler as any
  );

  const removeTagFromDocHandler = async (parsed: { workspaceId?: string; docId: string; tag: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const tag = normalizeTag(parsed.tag);

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    let wsDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);

      const wsSnapshot = requireWorkspaceRootSnapshot(workspaceId, await loadDoc(socket, workspaceId, workspaceId));
      wsDoc = decodeTagMutationRoot(wsSnapshot);
      const workspaceUpdate = captureDocUpdate(wsDoc);
      const wsMeta = wsDoc.getMap("meta");
      const page = getWorkspacePageEntries(wsMeta).find((entry) => entry.id === parsed.docId);
      if (!page) {
        throw new Error(`docId ${parsed.docId} is not present in workspace ${workspaceId}`);
      }

      const option = getWorkspaceTagOptionMaps(wsMeta).byValueLower.get(tag.toLocaleLowerCase()) || null;
      const pageTags = readNativePageTags(page.entry);
      const pageRemoved = pageTags !== null
        && deleteArrayIndexes(pageTags, collectMatchingTagIndexes(pageTags, tag, option, true));
      if (pageRemoved) {
        await writeVerifiedTagUpdate(socket, workspaceId, workspaceUpdate, observed => {
          const currentPage = getWorkspacePageEntries(observed).find(entry => entry.id === parsed.docId);
          if (!currentPage) return false;
          const currentTags = readNativePageTags(currentPage.entry);
          return !currentTags || collectMatchingTagIndexes(currentTags, tag, option, true).length === 0;
        });
      }

      const { byId } = getWorkspaceTagOptionMaps(wsMeta);

      return text({
        workspaceId,
        docId: parsed.docId,
        tag,
        removed: pageRemoved,
        tags: resolveTagLabels(getStringArray(pageTags), byId),
        ...await getTagSnapshotReceipt(socket, workspaceId, parsed.docId),
      });
    } finally {
      wsDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "remove_tag_from_doc",
    {
      title: "Remove Tag From Document",
      description: "Detach a tag from one document without deleting the workspace-level tag. Use delete_tag only when the tag should be removed from every document.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        tag: TagName.describe("Tag name to detach from the document."),
      },
    },
    removeTagFromDocHandler as any
  );

  /**
   * Delete a workspace-level tag and detach it from every document that
   * references it, mirroring AFFiNE's TagStore.removeTagOption. Resolves the
   * tag by id or name (ambiguous names are rejected), removes the option from
   * meta.properties.tags.options, strips the tag id from each page's tag array,
   * then leaves the updated workspace page metadata as the canonical document
   * tag state. All workspace-root edits are applied to an in-memory Y.Doc and
   * pushed as a single delta and verified from the workspace root.
   */
  const deleteTagHandler = async (parsed: { workspaceId?: string; tag: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const tag = normalizeTag(parsed.tag);

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    let wsDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);

      const wsSnapshot = requireWorkspaceRootSnapshot(workspaceId, await loadDoc(socket, workspaceId, workspaceId));
      wsDoc = decodeTagMutationRoot(wsSnapshot);
      const workspaceUpdate = captureDocUpdate(wsDoc);
      const wsMeta = wsDoc.getMap("meta");

      const { optionsArray, options, pages } = readTagDeletionInventory(wsMeta);
      const { option } = findTagOptionForDeletion(options, tag);

      // Step 1: drop the tag option itself from the workspace tag registry.
      const optionIndexes = options.flatMap((entry, index) => entry.id === option.id ? [index] : []);
      const optionRemoved = deleteArrayIndexes(optionsArray, optionIndexes);

      // Step 2: strip the tag id from every page entry that still references it.
      // Match by id only (case-sensitive), mirroring AFFiNE's removeTagOption
      // (`t !== id`): doc tags are stored as canonical ids, and matching by
      // value could clobber a same-name sibling tag's references.
      const affectedDocIds: string[] = [];
      for (const page of pages) {
        const pageTags = page.tags;
        if (!pageTags) {
          continue;
        }
        const indexes = collectMatchingTagIndexes(pageTags, option.id, null, false);
        if (deleteArrayIndexes(pageTags, indexes)) {
          affectedDocIds.push(page.id);
        }
      }

      if (optionRemoved || affectedDocIds.length > 0) {
        await writeVerifiedTagUpdate(socket, workspaceId, workspaceUpdate, observed =>
          confirmsDeletedTag(observed, option.id));
      }

      // Step 3: workspace page metadata is the canonical document tag state.
      const docMetaSynced = affectedDocIds.length;
      const warnings: string[] = [];

      return text({
        workspaceId,
        tag,
        tagId: option.id,
        value: option.value,
        deleted: optionRemoved,
        affectedDocs: affectedDocIds.length,
        docMetaSynced,
        warnings,
      });
    } finally {
      wsDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "delete_tag",
    {
      title: "Delete Tag",
      description:
        "Delete a workspace-level tag and remove it from every document that references it. Accepts a tag id or name; an ambiguous name is rejected with the candidate ids.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        tag: TagIdOrName.describe("Tag id or name to delete. Ambiguous tag names are rejected with candidate ids."),
      },
    },
    deleteTagHandler as any
  );

  function matchesDocument(value: unknown, workspaceId: string, docId: string): value is Record<string, unknown> {
    return isPlainObjectRecord(value) && value.id === docId && value.workspaceId === workspaceId;
  }

  const getDocHandler = async (parsed: { workspaceId?: string; docId: string }) => {
      const workspaceId = parsed.workspaceId || defaults.workspaceId;
      if (!workspaceId) {
        throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
      }
      const query = `query GetDoc($workspaceId:String!, $docId:String!){ workspace(id:$workspaceId){ doc(docId:$docId){ id workspaceId title summary public defaultRole createdAt updatedAt } } }`;
      const data = await gql.request<{ workspace: any }>(query, { workspaceId, docId: parsed.docId });
      const document = data?.workspace?.doc;
      if (document !== null && !matchesDocument(document, workspaceId, parsed.docId)) {
        throw new ToolFailure("AFFiNE did not return metadata for the requested document.", "doc_metadata_unconfirmed");
      }
      return text(document);
    };
  server.registerTool(
    "get_doc",
    {
      title: "Get Document",
      description: "Read GraphQL metadata for one document, such as title, summary, public state, roles, and timestamps. Use read_doc when you need block content.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId
      }
    },
    getDocHandler as any
  );

  const ReturnMode = z.enum(["full", "after", "minimal"]).optional().describe(
    "Response detail (default full, unchanged). after omits previous/deleted snapshots and move origin; other fields stay unchanged. minimal returns only ok, blockId (row ID for update_database_row) or blockIds, and revision; delete_block uses deletedIds. Errors retain recovery details."
  );
  const withWriteResponse = (name: string, handler: (args: any) => Promise<any>) => async (args: any) =>
    writeResponse(name, args.return, await handler(args));

  /** Read document blocks, plain text and optional markdown. */
  const readDocHandler = async (parsed: { workspaceId?: string; docId: string; includeMarkdown?: boolean; blockIds?: string[] } & ReadOptions) => {
    validateReadSelection(parsed);
    const includePlainText = parsed.includePlainText ?? (parsed.view === undefined || parsed.view === "full");
    const requestedBlockIds = parsed.blockIds === undefined ? undefined : new Set(parsed.blockIds);
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    const workspaceDoc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      let tagOptionsById = new Map<string, WorkspaceTagOption>();
      let workspaceTags: string[] | undefined;
      let registered = false;
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) {
        applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
        const workspaceMeta = workspaceDoc.getMap("meta");
        tagOptionsById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
        const workspacePage = getWorkspacePageEntries(workspaceMeta).find(page => page.id === parsed.docId);
        if (workspacePage) {
          workspaceTags = getStringArray(workspacePage.tagsArray);
        }
        registered = isDocumentRegistered(workspaceDoc, parsed.docId);
      }

      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);

      if (!snapshot.missing) {
        return text({
          docId: parsed.docId,
          title: null,
          tags: [],
          exists: false,
          revision: null,
          blockCount: 0,
          blocks: [],
          ...(includePlainText ? { plainText: "" } : {}),
          totalBlockCount: 0,
          ...(parsed.blockIds !== undefined ? { missingBlockIds: parsed.blockIds } : {}),
        });
      }

      applyReadableDocumentUpdate(doc, snapshot.missing);
      const revision = documentRevision(doc, registered);

      const tags = resolveTagLabels(getDocumentTagValues(doc, workspaceTags), tagOptionsById);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const pageId = findBlockIdByFlavour(blocks, "affine:page");
      const noteId = findBlockIdByFlavour(blocks, "affine:note");
      const visited = new Set<string>();
      let parentByChild: Map<string, string> | undefined;
      const parentFromChildren = (blockId: string): string | null => {
        if (!parentByChild) {
          parentByChild = new Map();
          for (const [parentId, block] of blocks) {
            if (!(block instanceof Y.Map)) continue;
            for (const childId of childIdsFrom(block.get("sys:children"))) {
              if (!parentByChild.has(childId)) parentByChild.set(childId, parentId);
            }
          }
        }
        return parentByChild.get(blockId) ?? null;
      };
      const blockRows: Array<{
        id: string;
        parentId: string | null;
        flavour: string | null;
        type: string | null;
        text: string | null;
        deltas: TextDelta[];
        tableData?: string[][];
        tableCellDeltas?: TextDelta[][][];
        tableColumnWidths?: Array<number | null>;
        linkedDocIds: string[];
        checked: boolean | null;
        language: string | null;
        preview: boolean | null;
        calloutIcon?: string | null;
        calloutColor?: string | null;
        childIds: string[];
        sourceId?: string | null;
        blobUri?: string | null;
        caption?: string | null;
        bounds?: ReturnType<typeof parseXywhString>;
        name?: string | null;
        size?: number | null;
        mimeType?: string | null;
        embed?: boolean | null;
      }> = [];
      let title = "";
      let totalBlockCount = 0;

      const visit = (blockId: string): string[] => {
        if (visited.has(blockId)) return [];
        visited.add(blockId);

        const raw = blocks.get(blockId);
        if (!(raw instanceof Y.Map)) return [];

        totalBlockCount++;
        const childIds = childIdsFrom(raw.get("sys:children"));
        if (requestedBlockIds === undefined || requestedBlockIds.delete(blockId)) {
          const flavour = raw.get("sys:flavour");
          const explicitParent = raw.get("sys:parent");
          const parentId = typeof explicitParent === "string" && explicitParent.trim()
            ? explicitParent
            : parentFromChildren(blockId);
          const type = raw.get("prop:type");
          const propText = raw.get("prop:text");
          const textValue = asBlockText(propText);
          const deltas = richTextValueToDeltas(propText) ?? [];
          const table = flavour === "affine:table" ? extractTableData(raw) : null;
          const linkedDocIds = extractLinkedPageRefs(propText, deltas);
          const language = raw.get("prop:language");
          const preview = raw.get("prop:preview");
          const checked = raw.get("prop:checked");

          if (flavour === "affine:page") {
            title = asText(raw.get("prop:title")) || title;
          }

          blockRows.push({
            id: blockId,
            parentId,
            flavour: typeof flavour === "string" ? flavour : null,
            type: typeof type === "string" ? type : null,
            text: textValue.length > 0 ? textValue : null,
            deltas,
            ...(table ? {
              tableData: table.tableData,
              tableCellDeltas: table.tableCellDeltas,
              tableColumnWidths: table.columnWidths,
            } : {}),
            linkedDocIds,
            checked: typeof checked === "boolean" ? checked : null,
            language: typeof language === "string" ? language : null,
            preview: typeof preview === "boolean" ? preview : null,
            ...(flavour === "affine:callout" ? readCalloutAppearance(raw) : {}),
            childIds,
            ...(flavour === "affine:image"
              ? (() => {
                  const sourceId = asStringOrNull(raw.get("prop:sourceId"));
                  return {
                    sourceId,
                    blobUri: blobUriOrNull(sourceId),
                    caption: asStringOrNull(raw.get("prop:caption")),
                    bounds: parseXywhString(raw.get("prop:xywh")),
                  };
                })()
              : flavour === "affine:attachment"
                ? readAttachmentFields(raw)
                : {}),
          });
        }

        return childIds;
      };

      const visitFrom = (rootId: string) => {
        const pending = [rootId];
        while (pending.length > 0) {
          const childIds = visit(pending.pop()!);
          for (let index = childIds.length - 1; index >= 0; index--) {
            pending.push(childIds[index]);
          }
        }
      };

      if (pageId) {
        visitFrom(pageId);
      } else if (noteId) {
        visitFrom(noteId);
      }
      for (const [id] of blocks) {
        const blockId = String(id);
        if (!visited.has(blockId)) {
          visitFrom(blockId);
        }
      }

      // If includeMarkdown is requested, reuse the same render path as export_doc_markdown
      let markdown: string | undefined;
      if (parsed.includeMarkdown) {
        const collected = collectDocForMarkdown(doc, new Map(), workspaceTags);
        const rendered = renderBlocksToMarkdown({
          rootBlockIds: collected.rootBlockIds,
          blocksById: collected.blocksById,
        });
        markdown = rendered.markdown;
      }

      const selectedBlocks = selectReadBlocks(blockRows, parsed);
      return text({
        docId: parsed.docId,
        title: title || null,
        tags,
        exists: true,
        revision,
        blockCount: selectedBlocks.length,
        blocks: selectedBlocks.map(block => readBlockView(block, parsed.view)),
        ...(includePlainText ? { plainText: selectedBlocks.map(block => block.text).filter(Boolean).join("\n") } : {}),
        totalBlockCount,
        ...(requestedBlockIds !== undefined ? { missingBlockIds: [...requestedBlockIds] } : {}),
        ...(markdown !== undefined ? { markdown } : {}),
      });
    } finally {
      workspaceDoc.destroy();
      doc.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "read_doc",
    {
      title: "Read Document Content",
      description: "Read document blocks and revision. Optional compact/outline views and block selection reduce response size; all reads include totalBlockCount. Other default fields are unchanged. Pass revision as expectedRevision on a document write to reject stale edits through a shared MCP server. Each block includes plain text and formatting-preserving deltas. Image and attachment blocks include sourceId and blobUri (affine://blob/<key>) to pass to get_blob with the same docId; attachments also include name, size and mimeType. Set includeMarkdown: true to also get rendered markdown, which can be lossy for unsupported inline attributes.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        blockIds: z.array(z.string().min(1)).min(1).max(200)
          .refine(ids => new Set(ids).size === ids.length, "blockIds must not contain duplicates.")
          .optional()
          .describe("Optional block IDs to return (1-200). Results keep document order; missing IDs are listed explicitly. Targeted responses include only selected blocks and selected plain text, without rendered Markdown."),
        view: z.enum(["full", "compact", "outline"]).optional().describe("Default full. compact returns id/flavour/type/parentId/text/checked, sourceId/blobUri for images and attachments (plus attachment name), and complete deltas only when attributed; outline keeps headings and previews other text (80 Unicode characters), without deltas. All views include the emoji icon and background color for callouts. Use a full read before editing rich text."),
        includePlainText: z.boolean().optional().describe("Include aggregated selected plainText. Defaults to true for full and false for compact/outline."),
        section: z.string().min(1).optional().describe("Heading block ID through the next heading of the same or higher level (exclusive). Mutually exclusive with other selectors."),
        tail: z.number().int().min(1).max(10000).optional().describe("Last N top-level content blocks (children of notes or orphan roots), including descendants. Excludes page/note/surface wrappers."),
        afterBlockId: z.string().min(1).optional().describe("Return content blocks after this ID in document traversal order. Unknown anchors are errors."),
        limit: z.number().int().min(1).max(10000).optional().describe("Maximum content blocks, alone or with afterBlockId. Cannot combine with blockIds, section or tail."),
        includeMarkdown: z.boolean().optional().describe("If true, includes rendered markdown in the response. Equivalent to also calling export_doc_markdown."),
      },
    },
    readDocHandler as any
  );

  const findBlocksHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    query?: string;
    type?: string;
    flavour?: string;
    headingText?: string;
    linkedPageId?: string;
    limit?: number;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    const doc = new Y.Doc();
    const workspaceDoc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) return text({ blocks: [], revision: null });
      applyReadableDocumentUpdate(doc, snapshot.missing);
      const revision = documentRevision(doc, isDocumentRegistered(workspaceDoc, parsed.docId));
      const blocks = doc.getMap("blocks");
      const query = parsed.query === undefined ? undefined : unicodeLiteralPattern(parsed.query);
      const heading = parsed.headingText === undefined ? undefined : unicodeLiteralPattern(parsed.headingText.normalize("NFKC"));
      let sectionLevel: number | undefined;
      const matches = [];
      for (const { id, block } of orderedBlocks(blocks)) {
        const flavour = asStringOrNull(block.get("sys:flavour"));
        const type = asStringOrNull(block.get("prop:type"));
        const propText = block.get("prop:text");
        const blockText = asBlockText(propText);
        const blockType = editableBlockType(block);
        if (heading) {
          if (blockType === "heading") {
            const level = Number(type?.slice(1));
            if (sectionLevel !== undefined && level <= sectionLevel) sectionLevel = undefined;
            if (sectionLevel === undefined) {
              const comparable = blockText.normalize("NFKC");
              const match = heading.exec(comparable);
              if (match?.index === 0 && match[0].length === comparable.length) sectionLevel = level;
            }
          }
          if (sectionLevel === undefined) continue;
        }
        if (parsed.type !== undefined && parsed.type !== type && parsed.type !== blockType) continue;
        if (parsed.flavour !== undefined && parsed.flavour !== flavour) continue;
        let linkedPageOffset = -1;
        if (parsed.linkedPageId !== undefined) {
          linkedPageOffset = linkedPageTextOffset(propText, parsed.linkedPageId);
          const linkedBlock = flavour === "affine:embed-linked-doc" || flavour === "affine:embed-synced-doc";
          if (!(linkedBlock && block.get("prop:pageId") === parsed.linkedPageId) &&
              linkedPageOffset === -1) continue;
        }
        const match = query?.exec(blockText);
        if (query && !match) continue;
        matches.push({
          id, flavour, type, parentId: resolveBlockParentId(blocks, id),
          snippet: blockSnippet(blockText, match?.index ?? Math.max(0, linkedPageOffset), match?.[0].length ?? 0),
        });
        if (matches.length >= (parsed.limit ?? 20)) break;
      }
      return text({ blocks: matches, revision });
    } finally {
      doc.destroy();
      workspaceDoc.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "find_blocks",
    {
      title: "Find Blocks",
      description: "Find blocks in document order with short snippets and a document revision. Combine filters for plain text, block type or flavour, a heading section, or a linked page.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        query: z.string().min(1).max(1000).optional().describe("Case-insensitive substring of block plain text."),
        type: z.string().min(1).optional().describe("Stored block type (e.g. h2 or bulleted) or editable block kind (e.g. heading or list)."),
        flavour: z.string().min(1).optional().describe("Exact AFFiNE flavour, e.g. affine:list."),
        headingText: z.string().min(1).optional().describe("Exact heading text, ignoring case. Includes the heading and subsequent blocks up to the next heading of the same or higher level."),
        linkedPageId: z.string().min(1).optional().describe("Target page ID of an inline LinkedPage reference or a linked/synced document block."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum blocks to return (default 20)."),
      },
    },
    findBlocksHandler as any
  );

  const getDocRevisionHandler = async (parsed: { workspaceId?: string; docId: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const revision = await currentDocumentRevision(gql, workspaceId, parsed.docId);
    return text({ docId: parsed.docId, revision });
  };
  server.registerTool(
    "get_doc_revision",
    {
      title: "Get Document Revision",
      description: "Read the current document content revision without returning block content. The token matches read_doc.revision and can be passed as expectedRevision to a supported document mutation.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
      },
    },
    getDocRevisionHandler as any
  );

  const getCapabilitiesHandler = async ({ view }: { view?: "full" | "summary" } = {}) => {
    const profile = defaults.toolSurface?.profile ?? "full";
    const enabledTools = defaults.toolSurface?.enabledTools ?? ALL_TOOLS;
    if (view === "summary") {
      return text({ server: {
        profile,
        enabledCount: enabledTools.length,
        supportedCount: ALL_TOOLS.length,
      } });
    }
    return text({
      server: {
        name: "affine-mcp",
        capabilityVersion: 1,
        supportedTools: [...ALL_TOOLS],
        effective: {
          profile,
          enabledTools: [...enabledTools],
        },
        writeCoordination: {
          scope: "workspace",
          boundary: "single MCP server process",
          staleWritePrecondition: "read_doc.revision -> expectedRevision",
        },
      },
      responses: { minimal: true, modes: ["full", "after", "minimal"], tools: [...WRITE_RESPONSE_TOOLS] },
      readDoc: { views: ["full", "compact", "outline"], selection: ["blockIds", "section", "tail", "afterBlockId", "limit"], includePlainText: true, totalBlockCount: true },
      docs: {
        tableMutation: { rows: true, columns: true, maxRowsOnCreate: MAX_TABLE_ROWS },
        canonicalBlockTypes: [...APPEND_BLOCK_CANONICAL_TYPE_VALUES],
        legacyBlockAliases: Object.keys(APPEND_BLOCK_LEGACY_ALIAS_MAP),
        markdownImport: {
          supported: true,
          lossy: MARKDOWN_IMPORT_IS_LOSSY,
          knownLosses: [...MARKDOWN_IMPORT_KNOWN_LOSSES],
        },
        markdownExport: {
          supportedFlavours: [...MARKDOWN_EXPORT_SUPPORTED_FLAVOURS].sort(),
          lossyForUnsupportedFlavours: true,
          knownUnsupportedFlavours: [...KNOWN_BLOCK_FLAVOURS].filter(
            flavour => !MARKDOWN_EXPORT_SUPPORTED_FLAVOURS.has(flavour)
          ).sort(),
        },
        highLevelAuthoring: {
          semanticPageComposer: true,
          nativeTemplateInstantiation: true,
          createDocWithPlacement: true,
          semanticSectionEditing: true,
        },
        edgelessCanvas: {
          blockMutation: true,
          surfaceElementMutation: true,
          canvasReadback: true,
          frameOwnershipMutation: true,
        },
      },
      database: {
        filter: true,
        compactRead: true,
        sort: true,
        limit: true,
        supported: true,
        columnTypes: [...DATABASE_COLUMN_TYPE_VALUES],
        initialViewModes: [...APPEND_BLOCK_DATA_VIEW_MODE_VALUES],
        advancedViewMutation: false,
        columnMutation: true,
        viewColumnMutation: true,
        intentDrivenComposition: true,
        linkedDocRows: true,
      },
      workspace: {
        organizeToolsExperimental: true,
        ruleBackedCollections: true,
        workspaceBlueprints: true,
      },
      collaboration: {
        docComments: true,
        repliesListed: true,
        replyCreation: false,
        anchoredComments: false,
        selectionRangeComments: false,
        sharePolicyManagement: false,
      },
      export: {
        tailSections: true,
        fromHeading: true,
        maxChars: true,
        markdown: true,
        html: false,
        fidelityReport: true,
        snapshotBundle: false,
      },
      // upload_blob `filePath` needs AFFINE_BLOB_UPLOAD_FILE_ROOTS; inline content always works.
      blobUpload: {
        filePath: Boolean(process.env.AFFINE_BLOB_UPLOAD_FILE_ROOTS?.trim()),
        inline: true,
      },
    });
  };
  server.registerTool(
    "get_capabilities",
    {
      title: "Get Capabilities",
      description: "Report static feature support and the enabled tool surface. Use the summary view for the profile and tool counts.",
      inputSchema: {
        view: z.enum(["full", "summary"]).optional().describe("Full capability details by default, or a summary with the profile and counts."),
      },
    },
    getCapabilitiesHandler as any
  );

  const analyzeDocFidelityHandler = async (parsed: { workspaceId?: string; docId: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      let tagOptionsById = new Map<string, WorkspaceTagOption>();
      let workspaceTags: string[] | undefined;
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) {
        const workspaceDoc = new Y.Doc();
        applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
        const workspaceMeta = workspaceDoc.getMap("meta");
        tagOptionsById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
        const workspacePage = getWorkspacePageEntries(workspaceMeta).find(page => page.id === parsed.docId);
        if (workspacePage) {
          workspaceTags = getStringArray(workspacePage.tagsArray);
        }
      }

      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) {
        return text({
          docId: parsed.docId,
          exists: false,
          unsupportedBlocks: [],
          conditionallyRiskyBlocks: [],
        });
      }

      const doc = new Y.Doc();
      applyReadableDocumentUpdate(doc, snapshot.missing);
      const summary = summarizeDocFidelity(doc, tagOptionsById, workspaceTags);

      return text({
        docId: parsed.docId,
        exists: true,
        ...summary,
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "analyze_doc_fidelity",
    {
      title: "Analyze Document Fidelity",
      description: "Inspect a document for markdown export fidelity risk, including unsupported AFFiNE block flavours and risky content paths.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
      },
    },
    analyzeDocFidelityHandler as any
  );

  function decodeExistingDocumentBlocks(
    snapshot: Awaited<ReturnType<typeof loadDoc>>,
    workspaceId: string,
    docId: string,
  ): Y.Map<any> {
    if (!snapshot.missing) {
      throw new Error(`Document ${docId} was not found in workspace ${workspaceId}.`);
    }
    const doc = new Y.Doc();
    applyReadableDocumentUpdate(doc, snapshot.missing);
    return doc.getMap("blocks") as Y.Map<any>;
  }

  async function assertMoveResourcesExist(
    socket: any,
    workspaceId: string,
    docIds: string[],
  ): Promise<ReadonlySet<string>> {
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (!snapshot.missing) {
      throw new Error(`Workspace metadata could not be loaded for ${workspaceId}.`);
    }

    const workspaceDoc = new Y.Doc();
    applyReadableDocumentUpdate(workspaceDoc, snapshot.missing);
    const existingIds = new Set(
      getWorkspacePageEntries(workspaceDoc.getMap("meta")).map(page => page.id),
    );
    const missingIds = [...new Set(docIds)].filter(docId => !existingIds.has(docId));
    if (missingIds.length > 0) {
      throw new Error(
        `Document move aborted because these workspace documents do not exist: ${missingIds.join(", ")}.`,
      );
    }
    return existingIds;
  }

  async function wouldCreateDocumentCycle(
    socket: any,
    workspaceId: string,
    docId: string,
    toParentDocId: string,
    registeredDocs: ReadonlySet<string>,
  ): Promise<boolean> {
    const pending = [docId];
    const visited = new Set<string>();
    const maximumVisitedDocuments = 1_000;

    while (pending.length > 0) {
      const currentId = pending.shift()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);
      if (visited.size > maximumVisitedDocuments) {
        throw new Error(
          `Document move cycle validation exceeded ${maximumVisitedDocuments} documents and failed closed.`,
        );
      }

      const snapshot = await loadDoc(socket, workspaceId, currentId);
      // An explicitly absent, unregistered target is a stale link. A document
      // with readable content can still link back, even without registration.
      if (!snapshot.missing && snapshot.notFound && !registeredDocs.has(currentId)) continue;
      const blocks = decodeExistingDocumentBlocks(snapshot, workspaceId, currentId);
      for (const childId of collectLinkedChildIds(blocks)) {
        if (childId === toParentDocId) return true;
        if (!visited.has(childId)) pending.push(childId);
      }
    }

    return false;
  }

  async function parentContainsLinkedDocument(
    socket: any,
    workspaceId: string,
    parentDocId: string,
    docId: string,
  ): Promise<boolean> {
    const snapshot = await loadDoc(socket, workspaceId, parentDocId);
    const blocks = decodeExistingDocumentBlocks(snapshot, workspaceId, parentDocId);
    return collectLinkedChildIds(blocks).includes(docId);
  }

  async function removeLinkedDocumentFromParent(
    socket: any,
    workspaceId: string,
    parentDocId: string,
    docId: string,
  ): Promise<boolean | "unverified"> {
    const parentSnapshot = await loadDoc(socket, workspaceId, parentDocId);
    if (!parentSnapshot.missing) {
      throw new Error(`Source parent document ${parentDocId} was not found.`);
    }

    const parentDoc = new Y.Doc();
    Y.applyUpdate(parentDoc, Buffer.from(parentSnapshot.missing, "base64"));
    const pendingUpdate = captureDocUpdate(parentDoc);
    const blocks = parentDoc.getMap("blocks") as Y.Map<any>;
    let removedCount = 0;
    parentDoc.transact(() => {
      removedCount = removeEmbeddedLinkedDocumentBlocks(blocks, docId, blockIds =>
        protectDatabaseAttachmentSources(blocks, collectDescendantBlockIds(blocks, [...blockIds])))
        + removeInlineLinkedDocumentReferences(blocks, docId);
    });
    if (removedCount === 0) return false;
    if (collectLinkedChildIds(blocks).includes(docId)) {
      throw new Error(`Source parent ${parentDocId} still contains links to document ${docId}.`);
    }
    const delta = pendingUpdate.finish();
    await pushPageDocUpdate(
      socket,
      workspaceId,
      parentDocId,
      Buffer.from(delta).toString("base64"),
    );
    let sourceStillLinked: boolean;
    try {
      sourceStillLinked = await parentContainsLinkedDocument(socket, workspaceId, parentDocId, docId);
    } catch {
      return "unverified";
    }
    if (sourceStillLinked) {
      throw new Error(`Source link removal could not be verified in parent ${parentDocId}.`);
    }
    return true;
  }

  // Add the destination link before removing the source link so a failed move
  // cannot orphan the document from both parents.
  const moveDocHandler = async (parsed: { workspaceId?: string; docId: string; toParentDocId: string; fromParentDocId?: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const outcome = await executeSafeDocumentMove(parsed, {
        assertResourcesExist: () => assertMoveResourcesExist(
          socket,
          workspaceId,
          [parsed.docId, parsed.toParentDocId, parsed.fromParentDocId].filter(
            (value): value is string => Boolean(value),
          ),
        ),
        wouldCreateCycle: registeredDocs => wouldCreateDocumentCycle(
          socket,
          workspaceId,
          parsed.docId,
          parsed.toParentDocId,
          registeredDocs,
        ),
        isLinkedToNewParent: () => parentContainsLinkedDocument(
          socket,
          workspaceId,
          parsed.toParentDocId,
          parsed.docId,
        ),
        addToNewParent: async () => {
          await appendBlockInternal({
            workspaceId,
            docId: parsed.toParentDocId,
            type: "embed_linked_doc",
            pageId: parsed.docId,
          });
        },
        removeFromOldParent: () => removeLinkedDocumentFromParent(
          socket,
          workspaceId,
          parsed.fromParentDocId!,
          parsed.docId,
        ),
      });

      return documentMoveToolResult({
        workspaceId,
        docId: parsed.docId,
        toParentDocId: parsed.toParentDocId,
        fromParentDocId: parsed.fromParentDocId ?? null,
      }, outcome);
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "move_doc",
    {
      title: "Move Document in Sidebar",
      description: "Move a doc in the AFFiNE sidebar. The destination link is validated and added before the optional source link is removed, cycles are rejected, and partial outcomes are reported explicitly.",
      inputSchema: {
        workspaceId: z.string().optional(),
        docId: z.string().describe("The doc to move."),
        toParentDocId: z.string().describe("The new parent doc that will link to the moved document."),
        fromParentDocId: z.string().optional().describe("The current parent doc to remove linked and synced embeds and inline page references from. Omit to link only."),
      },
    },
    moveDocHandler as any
  );

  function sharingReceipt(value: unknown, workspaceId: string, docId: string, published: boolean, mode?: "Page" | "Edgeless") {
    if (!matchesDocument(value, workspaceId, docId) || value.public !== published
      || (published && (mode ? value.mode !== mode : value.mode !== "Page" && value.mode !== "Edgeless"))) {
      throw new ToolFailure(
        "AFFiNE did not confirm the requested document sharing state.", "doc_sharing_unconfirmed",
        "Check public access with get_doc or the AFFiNE sharing dialog before retrying.",
      );
    }
    return receipt(published ? "doc.publish" : "doc.revoke_public", {
      workspaceId, docId, id: docId, public: published, ...(published ? { mode: value.mode } : {}),
    });
  }

  const publishDocHandler = async (parsed: { workspaceId?: string; docId: string; mode?: "Page" | "Edgeless" }) => {
      const workspaceId = parsed.workspaceId || defaults.workspaceId;
      if (!workspaceId) {
        throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
      }
      const mutation = `mutation PublishDoc($workspaceId:String!,$docId:String!,$mode:PublicDocMode){ publishDoc(workspaceId:$workspaceId, docId:$docId, mode:$mode){ id workspaceId public mode } }`;
      const data = await gql.request<{ publishDoc: unknown }>(mutation, { workspaceId, docId: parsed.docId, mode: parsed.mode });
      return sharingReceipt(data?.publishDoc, workspaceId, parsed.docId, true, parsed.mode);
    };
  server.registerTool(
    "publish_doc",
    {
      title: "Publish Document",
      description: "Make a document publicly accessible through AFFiNE public sharing. This changes sharing state; use revoke_doc to disable public access later.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        mode: z.enum(["Page","Edgeless"]).optional().describe("Public document mode to publish. Omit to let AFFiNE use its default.")
      }
    },
    publishDocHandler as any
  );

  const revokeDocHandler = async (parsed: { workspaceId?: string; docId: string }) => {
      const workspaceId = parsed.workspaceId || defaults.workspaceId;
      if (!workspaceId) {
        throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
      }
      const mutation = `mutation RevokeDoc($workspaceId:String!,$docId:String!){ revokePublicDoc(workspaceId:$workspaceId, docId:$docId){ id workspaceId public } }`;
      const data = await gql.request<{ revokePublicDoc: unknown }>(mutation, { workspaceId, docId: parsed.docId });
      return sharingReceipt(data?.revokePublicDoc, workspaceId, parsed.docId, false);
    };
  server.registerTool(
    "revoke_doc",
    {
      title: "Revoke Document",
      description: "Disable public sharing for a document without deleting the document. Use delete_doc only when the document itself should be removed.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId
      }
    },
    revokeDocHandler as any
  );

  // CREATE DOC (high-level)
  /** Create a plain-text document and return placement metadata plus recoverable warnings. */
  const createDocHandler = async (parsed: { workspaceId?: string; title?: string; content?: string; parentDocId?: string; folderId?: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it or set AFFINE_WORKSPACE_ID.");
    }
    try {
      const created = await createDocInternal({ ...parsed, workspaceId });
      const placement = await finalizeDocPlacement({
        workspaceId: created.workspaceId,
        docId: created.docId,
        parentDocId: parsed.parentDocId,
        context: "create_doc",
      });
      const folderPlacement = await finalizeDocFolderPlacement({
        workspaceId: created.workspaceId,
        docId: created.docId,
        folderId: parsed.folderId,
      });
      const warnings = mergeWarnings(
        created.warnings ?? [],
        placement.warnings,
        folderPlacement.warnings,
        createDocContentWarnings(parsed.content),
      );
      return receipt("doc.create", {
        workspaceId: created.workspaceId,
        docId: created.docId,
        title: created.title,
        status: warnings.length > 0 ? "created_with_warnings" : "created",
        requiresManualRepair: warnings.length > 0,
        parentDocId: placement.parentDocId,
        linkedToParent: placement.linkedToParent,
        folderId: folderPlacement.folderId,
        folderLinked: folderPlacement.folderLinked,
        folderNodeId: folderPlacement.folderNodeId,
        warnings,
      });
    } catch (error) {
      const failure = documentCreationToolResult(error, "doc.create");
      if (failure) return failure;
      throw error;
    }
  };
  server.registerTool(
    'create_doc',
    {
      title: 'Create Document',
      description: 'Create a new AFFiNE document with optional plain-text content stored as one paragraph. Use create_doc_from_markdown for native headings, lists, links, and code blocks. If parentDocId is provided, the new doc is linked into the sidebar tree immediately. If folderId is provided, the doc is placed inside that folder in the sidebar.',
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        title: z.string().optional().describe("Optional initial document title."),
        content: z.string().optional().describe("Optional initial plain text stored as one paragraph. Use create_doc_from_markdown for structured Markdown."),
        parentDocId: z.string().optional().describe("Optional parent doc to link the new doc under in the sidebar."),
        folderId: z.string().optional().describe("Optional folder ID to place the doc in. Use list_organize_nodes to find folder IDs."),
      },
    },
    createDocHandler as any
  );

  const semanticSectionSchema = z.object({
    title: z.string().trim().min(1).describe("Semantic section title."),
    paragraphs: z.array(z.string().min(1)).optional().describe("Paragraphs to append under the section heading."),
    bullets: z.array(z.string().min(1)).optional().describe("Bulleted items to append under the section heading."),
    callouts: z.array(z.string().min(1)).optional().describe("Callout blocks to append under the section heading."),
  });

  const createSemanticPageHandler = async (parsed: {
    workspaceId?: string;
    title?: string;
    pageType?: SemanticPageType;
    parentDocId?: string;
    sections?: SemanticSectionInput[];
  }) => {
    try {
      const created = await createSemanticPageInternal(parsed);
      return text({
        workspaceId: created.workspaceId,
        docId: created.docId,
        title: created.title,
        pageType: created.pageType,
        pageId: created.pageId,
        noteId: created.noteId,
        sectionCount: created.sectionHeadingIds.length,
        sectionHeadingIds: created.sectionHeadingIds,
        blockIds: created.blockIds,
        parentLinked: created.parentLinked,
        warnings: created.warnings,
      });
    } catch (error) {
      const failure = documentCreationToolResult(error, "doc.create_semantic_page");
      if (failure) return failure;
      throw error;
    }
  };
  server.registerTool(
    "create_semantic_page",
    {
      title: "Create Semantic Page",
      description: "Create an AFFiNE-native page with intentional section structure and native block composition.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        title: z.string().optional().describe("Page title."),
        pageType: z.enum(["meeting_notes", "project_hub", "spec_page", "wiki_page"]).optional().describe("Semantic page template to seed default sections."),
        parentDocId: z.string().optional().describe("Optional parent doc to link the new page under in the sidebar."),
        sections: z.array(semanticSectionSchema).optional().describe("Optional explicit section structure. If omitted, the page type defaults are used."),
      },
    },
    createSemanticPageHandler as any
  );

  const appendSemanticSectionHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    sectionTitle: string;
    afterSectionTitle?: string;
    paragraphs?: string[];
    bullets?: string[];
    callouts?: string[];
  }) => {
    const result = await appendSemanticSectionInternal(parsed);
    return text({
      workspaceId: result.workspaceId,
      docId: result.docId,
      noteId: result.noteId,
      sectionTitle: result.sectionTitle,
      sectionHeadingId: result.sectionHeadingId,
      afterSectionTitle: result.afterSectionTitle,
      blockIds: result.blockIds,
      appendedCount: result.blockIds.length,
    });
  };
  server.registerTool(
    "append_semantic_section",
    {
      title: "Append Semantic Section",
      description: "Append a semantic section to an existing AFFiNE document by heading title and native block composition.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        sectionTitle: z.string().trim().min(1).describe("Heading text for the new semantic section."),
        afterSectionTitle: z.string().optional().describe("Optional existing section heading to append after."),
        paragraphs: z.array(z.string().min(1)).optional().describe("Paragraphs to append under the new section."),
        bullets: z.array(z.string().min(1)).optional().describe("Bulleted items to append under the new section."),
        callouts: z.array(z.string().min(1)).optional().describe("Callout blocks to append under the new section."),
      },
    },
    appendSemanticSectionHandler as any
  );

  /** Append one block (or a markdown subtree) to a document. */
  const appendBlockHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    type: string;
    text?: string | TextDelta[];
    url?: string;
    pageId?: string;
    iframeUrl?: string;
    html?: string;
    design?: string;
    reference?: string;
    refFlavour?: string;
    width?: number;
    height?: number;
    background?: string;
    sourceId?: string;
    name?: string;
    mimeType?: string;
    size?: number;
    embed?: boolean;
    rows?: number;
    columns?: number;
    latex?: string;
    checked?: boolean;
    language?: string;
    preview?: boolean;
    calloutIcon?: string;
    calloutColor?: CalloutColor;
    caption?: string;
    level?: number;
    style?: AppendBlockListStyle;
    bookmarkStyle?: AppendBlockBookmarkStyle;
    viewMode?: AppendBlockDataViewMode;
    strict?: boolean;
    placement?: AppendPlacement;
    markdown?: string;
    childElementIds?: string[];
    stackAfter?: { blockId: string | string[]; direction?: "down" | "up" | "right" | "left"; gap?: number };
    padding?: number;
  }) => {
    // Drop `text` when `markdown` is set so markdown-parsed children don't
    // sit next to a stale one-paragraph echo.
    const shouldApplyMarkdown = parsed.type.trim().toLowerCase() === "note" && !!parsed.markdown;
    const coreParsed = shouldApplyMarkdown ? { ...parsed, text: undefined } : parsed;
    const result = await appendBlockInternal(coreParsed, shouldApplyMarkdown ? parsed.markdown : undefined, { standalone: true });

    return receipt("doc.append_block", {
      workspaceId: parsed.workspaceId || defaults.workspaceId || null,
      docId: parsed.docId,
      appended: result.appended,
      blockId: result.blockId,
      flavour: result.flavour,
      type: result.blockType || null,
      blockType: result.blockType || null,
      normalizedType: result.normalizedType,
      legacyType: result.legacyType,
      ...(result.ownedIds ? { ownedIds: result.ownedIds } : {}),
      ...(result.missing ? { missing: result.missing } : {}),
      ...(result.markdown ? { markdown: result.markdown } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    });
  };
  server.registerTool(
    "append_block",
    {
      title: "Append Block",
      description: "Append document blocks with canonical types and legacy aliases (supports placement + strict validation). Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        type: z.string().min(1).describe("Block type. Canonical: paragraph|heading|quote|list|code|divider|callout|latex|table|bookmark|image|attachment|embed_youtube|embed_github|embed_figma|embed_loom|embed_html|embed_linked_doc|embed_synced_doc|embed_iframe|database|data_view|surface_ref|frame|edgeless_text|note. Legacy aliases remain supported."),
        text: RichTextInput.optional().describe('Block content as plain text or a delta array. For LinkedPage references, set insert to one ASCII space and pass the pageId in reference attributes; visible labels are resolved by AFFiNE.'),
        url: z.string()
          .refine(isSafeUrlInput, "url must be a safe absolute URL without control characters or embedded credentials")
          .optional()
          .describe("URL for bookmark/embeds. Runtime validation also enforces provider-specific hosts."),
        pageId: z.string().optional().describe("Target page/doc id for linked/synced doc embeds"),
        iframeUrl: z.string()
          .refine(isSafeIframeUrlInput, "iframeUrl must use a safe absolute http(s) URL")
          .optional()
          .describe("Override iframe src for embed_iframe"),
        html: z.string().optional().describe("Raw html for embed_html"),
        design: z.string().optional().describe("Design payload for embed_html"),
        reference: z.string().optional().describe("Target id for surface_ref"),
        refFlavour: z.string().optional().describe("Target flavour for surface_ref (e.g. affine:frame)"),
        x: z.number().int().optional().describe("X position on the edgeless canvas for frame/edgeless_text/note/image (default 0). Prefer ≥40px between sibling bounds; BlockSuite does not auto-arrange."),
        y: z.number().int().optional().describe("Y position on the edgeless canvas for frame/edgeless_text/note/image (default 0)."),
        width: z.number().int().min(1).max(10000).optional().describe("Width for frame/edgeless_text/note/image."),
        height: z.number().int().min(1).max(10000).optional().describe("Height for frame/edgeless_text/note/image. When `markdown` is set and height is omitted, an over-estimate is computed from the content — AFFiNE's render-time ResizeObserver corrects `prop:xywh` to the true DOM-measured height on first browser open."),
        background: z.any().optional().describe("Background for frame/note. Frame default 'transparent'. For notes, prefer AFFiNE's adaptive `--affine-note-background-<color>` family — `blue` / `purple` / `yellow` / `green` / `teal` / `red` / `orange` / `magenta` / `grey` / `white` / `black`. For specific per-theme colors, pass a `{light, dark}` hex object like `{light:'#fff', dark:'#252525'}`."),
        markdown: z.string().optional().describe("When type='note', parse this markdown into heading/paragraph/list/code child blocks inside the note (BlockSuite-native: mirrors what happens when you paste markdown into an edgeless note). Takes precedence over 'text' for note children. Ignored for other block types."),
        childElementIds: z.array(z.string()).optional().describe("For type='frame' only. The frame's contents. Accepts ids of surface elements (shapes/connectors/groups) AND edgeless blocks (notes/frames/edgeless-text) — BlockSuite's prop:childElementIds holds both, matching what the editor writes when you drag a note into a frame. Dragging the frame drags every owned member. Ids that don't resolve come back under 'missing'. When width/height are omitted the frame is sized to the union of resolvable child bounds + padding + a 30px title band."),
        stackAfter: z.object({
          blockId: z.union([z.string(), z.array(z.string())]).describe("Block(s) to stack relative to. String = a single anchor; array = pick whichever is furthest in the stack direction (bottommost for 'down', rightmost for 'right', etc.)."),
          direction: z.enum(["down", "up", "right", "left"]).optional().describe("Direction (default 'down')"),
          gap: z.number().int().optional().describe("Gap in px between the anchor and the new block. Default is direction-aware: 80 for left/right, 40 for down/up — mirrors native-flowchart spacing where the flow axis gets more breathing room than the cross axis. Explicit `padding` on the block overrides this default; explicit `gap` wins over both."),
        }).optional().describe("Layout helper — position this block relative to one or more existing edgeless blocks. Picks the furthest anchor in `direction` for the stack axis, and centers the new block on the anchor group's union on the orthogonal axis (matches how BlockSuite aligns selection-derived blocks; reduces to inherit-anchor-x when widths match). Caller-provided x/y on the orthogonal axis still wins. Works for frame/note/edgeless_text. Example: `stackAfter: { blockId: [f1, f2, f3], gap: 80 }` stacks below whichever column frame ends lowest, centered across all three. Note heights shift at first render (page-root grows with the title, content notes shrink/grow with their children); give extra gap and fix up with `update_edgeless_block` if the down/right chain drifts."),
        padding: z.number().int().optional().describe("Default padding (px) for `childElementIds` auto-sizing on frames (each side, plus +30px title band) and fallback gap for `stackAfter` (default 40)."),
        sourceId: z.string()
          .refine(isSafeBlobSourceIdInput, "sourceId must be an opaque AFFiNE blob key")
          .optional()
          .describe("Blob key returned by upload_blob for image/attachment"),
        name: z.string().optional().describe("Attachment file name"),
        mimeType: z.string().optional().describe("Attachment mime type"),
        size: z.number().optional().describe("Attachment/image file size in bytes"),
        embed: z.boolean().optional().describe("Attachment embed mode"),
        rows: z.number().int().min(1).max(MAX_TABLE_ROWS).optional().describe(`Table row count (1-${MAX_TABLE_ROWS}); table creation is limited to ${MAX_TABLE_CELLS} cells.`),
        columns: z.number().int().min(1).max(MAX_TABLE_COLUMNS).optional().describe(`Table column count (1-${MAX_TABLE_COLUMNS}); table creation is limited to ${MAX_TABLE_CELLS} cells.`),
        tableData: z.array(z.array(z.string())).optional().describe("Plain-text cell contents for type='table', as rows of columns. Row count must equal `rows` and every row length must equal `columns`. Omit to create an empty table."),
        tableCellDeltas: z.array(z.array(z.array(TextDeltaInput))).optional().describe('Rich-text deltas per cell for type="table", parallel to `tableData` as [row][column][delta]. A cell with deltas here overrides plain text at the same position. LinkedPage references require insert: " " and a pageId in reference attributes.'),
        latex: z.string().optional().describe("Latex expression"),
        level: z.number().int().min(1).max(6).optional().describe("Heading level for type=heading"),
        style: AppendBlockListStyle.optional().describe("List style for type=list"),
        bookmarkStyle: AppendBlockBookmarkStyle.optional().describe("Bookmark card style"),
        viewMode: AppendBlockDataViewMode.optional().describe("Initial data view preset for type=database or type=data_view. Defaults: database=table, data_view=kanban"),
        checked: z.boolean().optional().describe("Todo state when type is todo"),
        language: z.string().optional().describe("Code language when type is code"),
        preview: z.boolean().optional().describe("Initial preview state when type is code (for example, open an html code block in Preview). Omit to keep AFFiNE's default."),
        ...CalloutAppearanceSchema,
        caption: z.string().optional().describe("Code caption when type is code"),
        strict: z.boolean().optional().describe("Strict validation mode (default true)"),
        placement: z
          .object({
            parentId: z.string().optional(),
            afterBlockId: z.string().optional(),
            beforeBlockId: z.string().optional(),
            index: z.number().int().min(0).optional(),
          })
          .optional()
          .describe("Optional insertion target/position"),
      },
    },
    withWriteResponse("append_block", appendBlockHandler) as any
  );

  const exportDocMarkdownHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    includeFrontmatter?: boolean;
  } & MarkdownReadOptions) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);

    try {
      await joinWorkspace(socket, workspaceId);
      let tagOptionsById = new Map<string, WorkspaceTagOption>();
      let workspaceTags: string[] | undefined;
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) {
        const wsDoc = new Y.Doc();
        applyReadableDocumentUpdate(wsDoc, workspaceSnapshot.missing);
        const workspaceMeta = wsDoc.getMap("meta");
        tagOptionsById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
        const workspacePage = getWorkspacePageEntries(workspaceMeta).find(page => page.id === parsed.docId);
        if (workspacePage) {
          workspaceTags = getStringArray(workspacePage.tagsArray);
        }
      }

      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) {
        return text({
          docId: parsed.docId,
          title: null,
          tags: [],
          exists: false,
          ...selectMarkdown("", { maxChars: parsed.maxChars }),
          warnings: [`Document ${parsed.docId} was not found in workspace ${workspaceId}.`],
          lossy: false,
          stats: {
            blockCount: 0,
            unsupportedCount: 0,
            unsupportedInlineAttributeCount: 0,
          },
        });
      }

      const doc = new Y.Doc();
      applyReadableDocumentUpdate(doc, snapshot.missing);
      const collected = collectDocForMarkdown(doc, tagOptionsById, workspaceTags);
      const rendered = renderBlocksToMarkdown({
        rootBlockIds: collected.rootBlockIds,
        blocksById: collected.blocksById,
      });

      let markdown = selectMarkdown(rendered.markdown, { tailSections: parsed.tailSections, fromHeading: parsed.fromHeading }).markdown;
      if (parsed.includeFrontmatter) {
        const frontmatter = buildMarkdownFrontmatter({
          docId: parsed.docId,
          title: collected.title || "Untitled",
          tags: collected.tags,
          lossy: rendered.lossy,
        });
        markdown = `${frontmatter}\n\n${markdown}`;
      }

      return text({
        docId: parsed.docId,
        title: collected.title || null,
        tags: collected.tags,
        exists: true,
        ...selectMarkdown(markdown, { maxChars: parsed.maxChars }),
        warnings: rendered.warnings,
        lossy: rendered.lossy,
        stats: rendered.stats,
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "export_doc_markdown",
    {
      title: "Export Document Markdown",
      description: "Export AFFiNE document content to markdown. Optionally select recent sections or start at a heading and bound output characters. Defaults are unchanged.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        includeFrontmatter: z.boolean().optional(),
        tailSections: z.number().int().min(1).max(10000).optional().describe("Last N sections at the shallowest heading level present. Includes nested headings; fenced code is ignored. No headings returns the whole content. Cannot combine with fromHeading."),
        fromHeading: z.string().min(1).optional().describe("Start at the first heading with this exact visible text. Unknown headings are errors. Cannot combine with tailSections."),
        maxChars: z.number().int().min(1).max(10000000).optional().describe("Limit final Markdown to N Unicode characters including frontmatter and an explicit truncation marker (ellipsis for tiny budgets). Returns truncated true/false when supplied."),
      },
    },
    exportDocMarkdownHandler as any
  );

  const exportWithFidelityReportHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    includeFrontmatter?: boolean;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);

    try {
      await joinWorkspace(socket, workspaceId);
      let tagOptionsById = new Map<string, WorkspaceTagOption>();
      let workspaceTags: string[] | undefined;
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) {
        const wsDoc = new Y.Doc();
        applyReadableDocumentUpdate(wsDoc, workspaceSnapshot.missing);
        const workspaceMeta = wsDoc.getMap("meta");
        tagOptionsById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
        const workspacePage = getWorkspacePageEntries(workspaceMeta).find(page => page.id === parsed.docId);
        if (workspacePage) {
          workspaceTags = getStringArray(workspacePage.tagsArray);
        }
      }

      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) {
        return text({
          docId: parsed.docId,
          exists: false,
          markdown: "",
          fidelity: {
            overallRisk: "high",
            recommendedPath: "prefer_native_read_or_clone",
            unsupportedBlocks: [],
            conditionallyRiskyBlocks: [],
          },
        });
      }

      const doc = new Y.Doc();
      applyReadableDocumentUpdate(doc, snapshot.missing);
      const summary = summarizeDocFidelity(doc, tagOptionsById, workspaceTags);
      let markdown = summary.markdown;

      if (parsed.includeFrontmatter) {
        const frontmatter = buildMarkdownFrontmatter({
          docId: parsed.docId,
          title: summary.title || "Untitled",
          tags: summary.tags,
          lossy: summary.markdownLossy,
          fidelityRisk: summary.overallRisk,
        });
        markdown = `${frontmatter}\n\n${markdown}`;
      }

      return text({
        docId: parsed.docId,
        exists: true,
        markdown,
        fidelity: {
          overallRisk: summary.overallRisk,
          recommendedPath: summary.recommendedPath,
          unsupportedBlocks: summary.unsupportedBlocks,
          conditionallyRiskyBlocks: summary.conditionallyRiskyBlocks,
          markdownWarnings: summary.markdownWarnings,
          markdownLossy: summary.markdownLossy,
          flavourCounts: summary.flavourCounts,
          stats: summary.stats,
        },
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "export_with_fidelity_report",
    {
      title: "Export With Fidelity Report",
      description: "Export document markdown together with a structured fidelity report that highlights markdown loss risk and unsupported AFFiNE-native content.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        includeFrontmatter: z.boolean().optional(),
      },
    },
    exportWithFidelityReportHandler as any
  );

  /**
   * Create native Markdown blocks and report optional organize-folder placement.
   * Return structured data for the MCP handler and internal flows, without an MCP envelope.
   */
  const createDocFromMarkdownCore = async (parsed: {
    workspaceId?: string;
    title?: string;
    markdown: string;
    strict?: boolean;
    parentDocId?: string;
    folderId?: string;
  }, sourceDoc?: Y.Doc) => {
    const parsedMarkdown = parseMarkdownWithSource(parsed.markdown, sourceDoc);
    let operations = [...parsedMarkdown.operations];
    let title = (parsed.title ?? "").trim();
    if (!title && operations.length > 0) {
      const first = operations[0];
      if (first.type === "heading" && first.level === 1) {
        title = first.text.trim() || "Untitled";
        operations = operations.slice(1);
      }
    }
    if (!title) {
      title = "Untitled";
    }

    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it or set AFFINE_WORKSPACE_ID.");
    }
    preflightMarkdownOperationsBeforeCreate(
      operations,
      workspaceId,
      parsed.strict !== false,
    );
    await assertParentDocumentExistsBeforeCreate(workspaceId, parsed.parentDocId);

    const created = await createDocInternal({
      workspaceId,
      title,
      parentDocId: parsed.parentDocId,
      folderId: parsed.folderId,
    });

    let applied = {
      appendedCount: 0,
      skippedCount: 0,
      removedCount: 0,
      removedEmptyParagraphCount: 0,
      blockIds: [] as string[],
    };

    if (operations.length > 0) {
      try {
        applied = await applyMarkdownOperationsInternal({
          workspaceId: created.workspaceId,
          docId: created.docId,
          strict: parsed.strict,
        }, () => ({ operations }));
      } catch (error) {
        throw documentCreationMaterializationError(
          {
            workspaceId: created.workspaceId,
            docId: created.docId,
            title: created.title,
          },
          error,
        );
      }
    }

    const placement = await finalizeDocPlacement({
      workspaceId: created.workspaceId,
      docId: created.docId,
      parentDocId: parsed.parentDocId,
      context: "create_doc_from_markdown",
    });
    const folderPlacement = await finalizeDocFolderPlacement({
      workspaceId: created.workspaceId,
      docId: created.docId,
      folderId: parsed.folderId,
    });

    const applyWarnings: string[] = [];
    if (applied.skippedCount > 0) {
      applyWarnings.push(`${applied.skippedCount} markdown block(s) could not be applied to AFFiNE and were skipped.`);
    }

    const warnings = mergeWarnings(
      parsedMarkdown.warnings,
      applyWarnings,
      placement.warnings,
      folderPlacement.warnings,
    );
    return {
      workspaceId: created.workspaceId,
      docId: created.docId,
      title: created.title,
      status: warnings.length > 0 ? "created_with_warnings" : "created",
      requiresManualRepair: placement.warnings.length > 0 || folderPlacement.warnings.length > 0,
      parentDocId: placement.parentDocId,
      linkedToParent: placement.linkedToParent,
      folderId: folderPlacement.folderId,
      folderLinked: folderPlacement.folderLinked,
      folderNodeId: folderPlacement.folderNodeId,
      warnings,
      lossy: MARKDOWN_IMPORT_IS_LOSSY || parsedMarkdown.lossy || applied.skippedCount > 0,
      stats: {
        parsedBlocks: parsedMarkdown.stats.blockCount,
        appliedBlocks: applied.appendedCount,
        skippedBlocks: applied.skippedCount,
        removedBlocks: applied.removedCount,
        removedEmptyParagraphs: applied.removedEmptyParagraphCount,
      },
    };
  };

  /** Wrap native Markdown creation in its MCP receipt and preserve structured failure results. */
  const createDocFromMarkdownHandler = async (parsed: {
    workspaceId?: string;
    title?: string;
    markdown: string;
    strict?: boolean;
    parentDocId?: string;
    folderId?: string;
  }) => {
    try {
      return receipt("doc.create_from_markdown", await createDocFromMarkdownCore(parsed));
    } catch (error) {
      const failure = documentCreationToolResult(error, "doc.create_from_markdown");
      if (failure) return failure;
      throw error;
    }
  };
  server.registerTool(
    "create_doc_from_markdown",
    {
      title: "Create Document From Markdown",
      description: "Create a new AFFiNE document and import Markdown as native blocks, including $$...$$ equation blocks and $...$ inline equations. Use parentDocId to embed the new doc into a parent, or folderId to place it in an organize folder.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        title: z.string().optional(),
        markdown: MarkdownContent.describe("Markdown content to import"),
        strict: z.boolean().optional(),
        parentDocId: z.string().optional().describe("If provided, the new doc is automatically embedded into this parent doc as a linked child (visible in sidebar)."),
        folderId: z.string().optional().describe("Optional folder ID to place the doc in. Use list_organize_nodes to find folder IDs."),
      },
    },
    createDocFromMarkdownHandler as any
  );

  const createDocFromTemplateCore = async (parsed: {
    workspaceId?: string;
    templateDocId: string;
    title: string;
    variables?: Record<string, string>;
    parentDocId?: string;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectForDocumentCreation(wsUrl, cookie, bearer);
    try {
      await joinForDocumentCreation(socket, workspaceId);
      const workspaceSnapshot = await loadForDocumentCreation(socket, workspaceId, workspaceId);
      let workspaceTags: string[] | undefined;
      if (workspaceSnapshot.missing) {
        const workspaceDoc = new Y.Doc();
        applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
        const sourcePage = getWorkspacePageEntries(workspaceDoc.getMap("meta"))
          .find(page => page.id === parsed.templateDocId);
        if (sourcePage) {
          workspaceTags = getStringArray(sourcePage.tagsArray);
        }
      }
      const snap = await loadForDocumentCreation(socket, workspaceId, parsed.templateDocId);
      if (!snap.missing) throw new Error(`Template doc ${parsed.templateDocId} not found.`);
      const doc = new Y.Doc();
      applyReadableDocumentUpdate(doc, snap.missing);
      const collected = collectDocForMarkdown(doc, new Map(), workspaceTags);
      const rendered = renderBlocksToMarkdown({ rootBlockIds: collected.rootBlockIds, blocksById: collected.blocksById });
      const vars = parsed.variables ?? {};
      const unfilled: string[] = [];
      const markdown = rendered.markdown.replace(/\{\{([^{}]+)\}\}/g, (match, token: string) => {
        const key = token.trim();
        if (Object.hasOwn(vars, key)) return vars[key];
        if (/^[\w.-]+$/.test(key)) unfilled.push(match);
        return match;
      });
      socket.disconnect();
      const created = await createDocFromMarkdownCore(
        { workspaceId, title: parsed.title, markdown, parentDocId: parsed.parentDocId },
        doc,
      );
      return {
        workspaceId,
        sourceTemplateDocId: parsed.templateDocId,
        docId: created.docId,
        title: created.title,
        parentDocId: created.parentDocId,
        linkedToParent: created.linkedToParent,
        cloneMode: "markdown-roundtrip",
        lossy: rendered.lossy || created.lossy,
        warnings: mergeWarnings(rendered.warnings, created.warnings),
        stats: created.stats ?? null,
        unfilledVariables: unfilled,
      };
    } catch (err) {
      try { socket.disconnect(); } catch { /* already disconnected */ }
      throw err;
    }
  };

  const appendMarkdownHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    markdown: string;
    strict?: boolean;
    placement?: AppendPlacement;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    const applied = await applyMarkdownOperationsInternal({
      workspaceId,
      docId: parsed.docId,
      strict: parsed.strict,
      placement: parsed.placement,
    }, doc => parseMarkdownWithSource(parsed.markdown, doc));
    const { parsedMarkdown } = applied;

    const applyWarnings =
      applied.skippedCount > 0
        ? [`${applied.skippedCount} markdown block(s) could not be applied to AFFiNE and were skipped.`]
        : [];

    return receipt("doc.append_markdown", {
      workspaceId,
      docId: parsed.docId,
      appended: applied.appendedCount > 0,
      appendedCount: applied.appendedCount,
      blockIds: applied.blockIds,
      warnings: mergeWarnings(parsedMarkdown.warnings, applyWarnings),
      lossy: MARKDOWN_IMPORT_IS_LOSSY || parsedMarkdown.lossy || applied.skippedCount > 0,
      stats: {
        parsedBlocks: parsedMarkdown.stats.blockCount,
        appliedBlocks: applied.appendedCount,
        skippedBlocks: applied.skippedCount,
        removedBlocks: applied.removedCount,
        removedEmptyParagraphs: applied.removedEmptyParagraphCount,
      },
    });
  };
  server.registerTool(
    "append_markdown",
    {
      title: "Append Markdown",
      description: "Append markdown content to an existing AFFiNE document. $$...$$ and $...$ become native equations. Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        markdown: MarkdownContent.describe("Markdown content to append"),
        strict: z.boolean().optional(),
        placement: z
          .object({
            parentId: z.string().optional(),
            afterBlockId: z.string().optional(),
            beforeBlockId: z.string().optional(),
            index: z.number().int().min(0).optional(),
          })
          .optional()
          .describe("Optional insertion target/position"),
      },
    },
    withWriteResponse("append_markdown", appendMarkdownHandler) as any
  );

  const replaceDocWithMarkdownHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    markdown: string;
    strict?: boolean;
    allowEmpty?: boolean;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }

    // Reject empty replacements before authentication or a document read.
    // Only an existing blob image needs a second pass against the snapshot.
    let needsImageSource = false;
    const preview = parseMarkdownToOperations(parsed.markdown, { resolveSourceImage: () => {
      needsImageSource = true;
      return undefined;
    } });
    if (preview.operations.length === 0 && parsed.allowEmpty !== true) {
      throw new Error(
        "Refusing to replace the document with empty Markdown. Pass allowEmpty=true to confirm clearing the main note.",
      );
    }
    const applied = await applyMarkdownOperationsInternal({
      workspaceId,
      docId: parsed.docId,
      strict: parsed.strict,
      replaceExisting: true,
    }, doc => needsImageSource ? parseMarkdownWithSource(parsed.markdown, doc) : preview);
    const { parsedMarkdown } = applied;

    const applyWarnings = [
      ...(applied.skippedCount > 0
        ? [`${applied.skippedCount} markdown block(s) could not be applied to AFFiNE and were skipped.`]
        : []),
      ...(applied.removedEmptyParagraphCount > 0
        ? [`Replacement removed ${applied.removedEmptyParagraphCount} existing empty paragraph block(s), which Markdown cannot represent.`]
        : []),
    ];

    return receipt("doc.replace_with_markdown", {
      workspaceId,
      docId: parsed.docId,
      replaced: true,
      warnings: mergeWarnings(parsedMarkdown.warnings, applyWarnings),
      lossy: MARKDOWN_IMPORT_IS_LOSSY || parsedMarkdown.lossy || applied.skippedCount > 0,
      stats: {
        parsedBlocks: parsedMarkdown.stats.blockCount,
        appliedBlocks: applied.appendedCount,
        skippedBlocks: applied.skippedCount,
        removedBlocks: applied.removedCount,
        removedEmptyParagraphs: applied.removedEmptyParagraphCount,
      },
    });
  };
  server.registerTool(
    "replace_doc_with_markdown",
    {
      title: "Replace Document With Markdown",
      description: "Replace the main note content of a document with markdown content.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        markdown: z.string().describe("Markdown content to replace with. An empty string requires allowEmpty."),
        strict: z.boolean().optional(),
        allowEmpty: z.boolean().optional().describe("Set true to explicitly allow clearing the main note when Markdown produces no blocks."),
      },
    },
    replaceDocWithMarkdownHandler as any
  );

  const setTrashStateHandler = (inTrash: boolean) => async (parsed: { workspaceId?: string; docId: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      try {
        return await setDocTrashState(socket, workspaceId, parsed.docId, inTrash);
      } catch (error) {
        return toolError(error, {
          code: inTrash ? "doc_trash_failed" : "doc_restore_failed",
          retryable: isRetryableTrashStateError(error),
          data: {
            kind: inTrash ? "doc.trash" : "doc.restore",
            status: "failed",
            workspaceId,
            docId: parsed.docId,
          },
        });
      }
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "trash_doc",
    {
      title: "Move Document to Trash",
      description: "Move a document to the AFFiNE trash without deleting its content. This is recoverable with restore_doc and safe to retry.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
      },
    },
    setTrashStateHandler(true) as any,
  );

  server.registerTool(
    "restore_doc",
    {
      title: "Restore Document from Trash",
      description: "Restore a document from the AFFiNE trash without changing its content. This is safe to retry.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
      },
    },
    setTrashStateHandler(false) as any,
  );

  // DELETE DOC
  const deleteDocHandler = async (parsed: { workspaceId?: string; docId: string; confirmDocId?: string }) => {
    requireMatchingConfirmation("delete_doc", parsed.docId, parsed.confirmDocId);
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error('workspaceId is required');
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const result = await deleteDocFromWorkspace(socket, workspaceId, parsed.docId);
      const deletion = result.structuredContent as { ok?: boolean; status?: string; metadataRemoved?: boolean } | undefined;
      if (!usesWorkspaceLifecycle(socket) && (deletion?.metadataRemoved === true
        || (deletion?.ok === true && (deletion.status === "deleted" || deletion.status === "already_absent")))) {
        acknowledgedDeletedDocs.remember(workspaceId, parsed.docId);
      }
      return result;
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    'delete_doc',
    {
      title: 'Delete Document',
      description: 'Remove a document from the workspace list and request content deletion. AFFiNE servers may acknowledge this request while retaining readable content that still syncs. Content deletion is reported only after absence is verified; otherwise the result is partial with a warning. This is destructive; use trash_doc for recoverable cleanup or revoke_doc to remove public access.',
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        confirmDocId: DocId.describe("Must exactly match docId to confirm permanent document deletion."),
      },
    },
    deleteDocHandler as any
  );

  // ─── list_workspace_tree ────────────────────────────────────────────────────
  async function readHierarchyPages(socket: WorkspaceSocket, workspaceId: string) {
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    const lifecycle = usesWorkspaceLifecycle(socket);
    const root = lifecycle && snapshot.notFound ? undefined : requireWorkspaceRootSnapshot(workspaceId, snapshot);
    const workspaceDoc = new Y.Doc();
    try {
      let meta: Y.Map<any>;
      try {
        if (root !== undefined) {
          const update = Buffer.from(root, "base64");
          if (update.toString("base64") !== root) throw new Error("Invalid workspace snapshot");
          Y.applyUpdate(workspaceDoc, update);
          if (workspaceDoc.store.pendingStructs || workspaceDoc.store.pendingDs) throw new Error("Incomplete workspace snapshot");
        }
        meta = workspaceDoc.getMap("meta");
        if (!lifecycle && !validPageInventory(meta.get("pages"), true)) throw new Error("Invalid workspace page inventory");
      } catch {
        throw new ToolFailure("AFFiNE did not return a complete workspace page inventory.", "workspace_root_unavailable");
      }
      const pages = lifecycle ? await readLifecycleDiscoveryPages(socket, workspaceId, meta) : getWorkspacePageEntries(meta);
      return new Map(pages.map(({ id, title, inTrash }) => [id, { id, title, inTrash }]));
    } finally {
      workspaceDoc.destroy();
    }
  }

  async function readHierarchyContent(socket: WorkspaceSocket, workspaceId: string, docId: string) {
    const snapshot = await loadDoc(socket, workspaceId, docId);
    if (snapshot.notFound === true) {
      return snapshot.missing === undefined
        ? { state: "absent" as const }
        : { state: "unconfirmed" as const };
    }
    if (typeof snapshot.missing !== "string") return { state: "unconfirmed" as const };
    const doc = new Y.Doc();
    try {
      const update = Buffer.from(snapshot.missing, "base64");
      if (update.toString("base64") !== snapshot.missing) return { state: "unconfirmed" as const };
      Y.applyUpdate(doc, update);
      if (doc.store.pendingStructs || doc.store.pendingDs) return { state: "unconfirmed" as const };
      const blocks = doc.getMap("blocks");
      const pageId = findBlockIdByFlavour(blocks, "affine:page");
      const title = pageId ? asBlockText(findBlockById(blocks, pageId)?.get("prop:title")) || null : null;
      return { state: "readable" as const, title, children: [...new Set(collectLinkedChildIds(blocks))].filter(id => id !== docId) };
    } catch {
      return { state: "unconfirmed" as const };
    } finally {
      doc.destroy();
    }
  }

  async function scanHierarchy(socket: WorkspaceSocket, workspaceId: string) {
    const pages = await readHierarchyPages(socket, workspaceId);
    const ids = [...pages.keys()];
    const childrenOf = new Map<string, string[]>();
    const allChildren = new Set<string>();
    let scanned = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), 30_000); });
    try {
      for (let offset = 0; offset < ids.length; offset += 8) {
        const batch = ids.slice(offset, offset + 8);
        const results = await Promise.race([
          Promise.allSettled(batch.map(id => readHierarchyContent(socket, workspaceId, id))),
          budget,
        ]);
        if (results === null) break;
        results.forEach((result, index) => {
          if (result.status !== "fulfilled" || result.value.state !== "readable") return;
          const page = pages.get(batch[index])!;
          page.title ??= result.value.title;
          const children = result.value.children.filter(id => pages.has(id));
          if (children.length) childrenOf.set(page.id, children);
          for (const child of children) allChildren.add(child);
          scanned++;
        });
      }
      return { pages, childrenOf, allChildren, incomplete: scanned < ids.length };
    } finally {
      clearTimeout(deadline);
    }
  }

  const listWorkspaceTreeHandler = async (parsed: { workspaceId?: string; depth?: number }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const maxDepth = parsed.depth ?? 3;
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const { pages, childrenOf, allChildren, incomplete } = await scanHierarchy(socket, workspaceId);
      const baseUrl = affineBaseUrl(endpoint, gql.baseUrl);
      const roots = [...pages.keys()].filter(id => !allChildren.has(id));
      const reachable = new Set<string>();
      const markReachable = (root: string) => {
        const pending = [root];
        while (pending.length > 0) {
          const id = pending.pop()!;
          if (reachable.has(id)) continue;
          reachable.add(id);
          for (const childId of childrenOf.get(id) ?? []) pending.push(childId);
        }
      };
      for (const id of roots) markReachable(id);
      // Existing cyclic link graphs can have no natural root.
      for (const id of pages.keys()) {
        if (reachable.has(id)) continue;
        roots.push(id);
        markReachable(id);
      }

      type TreeNode = { docId: string; title: string; url: string; inTrash: boolean; children: TreeNode[] };
      const ancestors = new Set<string>();
      let remaining = MAX_WORKSPACE_TREE_NODES;
      let truncated = incomplete;
      const buildNode = (id: string, depth: number): TreeNode | null => {
        if (remaining === 0) {
          truncated = true;
          return null;
        }
        remaining--;
        const children: TreeNode[] = [];
        if (depth < maxDepth) {
          ancestors.add(id);
          for (const childId of childrenOf.get(id) ?? []) {
            if (ancestors.has(childId)) continue;
            const child = buildNode(childId, depth + 1);
            if (!child) break;
            children.push(child);
          }
          ancestors.delete(id);
        }
        return {
          docId: id,
          title: pages.get(id)?.title ?? "Untitled",
          url: `${baseUrl}/workspace/${workspaceId}/${id}`,
          inTrash: pages.get(id)?.inTrash ?? false,
          children,
        };
      };
      const tree: TreeNode[] = [];
      for (const id of roots) {
        const node = buildNode(id, 0);
        if (!node) break;
        tree.push(node);
      }
      return text({ workspaceId, totalDocs: pages.size, rootCount: roots.length, tree, ...(truncated ? { truncated: true } : {}) });
    } finally { socket.disconnect(); }
  };
  server.registerTool("list_workspace_tree", {
    title: "List Workspace Tree",
    description: "Returns the document hierarchy as a tree (roots → children → grandchildren). Use depth to limit nesting (default: 3). Cycles are not expanded. Returns truncated: true if document reads are incomplete or the response reaches 10,000 nodes. Each node includes inTrash.",
    inputSchema: {
      workspaceId: z.string().optional(),
      depth: BoundedTreeDepth.optional().describe("Max nesting depth to return (default: 3, maximum: 20)."),
    },
  }, listWorkspaceTreeHandler as any);

  // ─── get_orphan_docs ────────────────────────────────────────────────────────
  const getOrphanDocsHandler = async (parsed: { workspaceId?: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const { pages, allChildren, incomplete } = await scanHierarchy(socket, workspaceId);
      if (incomplete) {
        throw new ToolFailure("Document links could not be read completely, so orphan status is unconfirmed.", "workspace_hierarchy_incomplete");
      }
      const baseUrl = affineBaseUrl(endpoint, gql.baseUrl);
      const orphans = [...pages.values()]
        .filter(p => !allChildren.has(p.id))
        .map(p => ({
          docId: p.id,
          title: p.title ?? "Untitled",
          url: `${baseUrl}/workspace/${workspaceId}/${p.id}`,
          inTrash: p.inTrash,
        }));
      return text({ count: orphans.length, orphans });
    } finally { socket.disconnect(); }
  };
  server.registerTool("get_orphan_docs", {
    title: "Get Orphan Documents",
    description: "Find all documents that have no parent (not linked from any other doc via embed_linked_doc / embed_synced_doc blocks or inline LinkedPage references). Useful for workspace hygiene. Note: scans all docs — O(n). Each doc includes an inTrash flag.",
    inputSchema: { workspaceId: z.string().optional() },
  }, getOrphanDocsHandler as any);

  const listChildrenHandler = async (parsed: { workspaceId?: string; docId: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const pages = await readHierarchyPages(socket, workspaceId);
      const lifecycle = usesWorkspaceLifecycle(socket);
      const empty = () => text({ docId: parsed.docId, count: 0, children: [] });
      // Legacy metadata can fail to register a successfully persisted parent.
      // The readable parent supplies the links and the inventory limits children.
      if (lifecycle && !pages.has(parsed.docId)) return empty();
      const parent = await readHierarchyContent(socket, workspaceId, parsed.docId);
      if (parent.state === "absent") return empty();
      if (parent.state === "unconfirmed") {
        throw new ToolFailure("The parent document could not be read completely.", "workspace_hierarchy_incomplete");
      }
      const ids = parent.children.filter(id => pages.has(id));
      const titles = lifecycle ? await readLifecycleTitles(socket, workspaceId, ids, true) : new Map();
      const children = ids.map(id => ({
        docId: id, title: titles.get(id) ?? pages.get(id)?.title ?? null,
        url: `${affineBaseUrl(endpoint, gql.baseUrl)}/workspace/${workspaceId}/${id}`, inTrash: pages.get(id)!.inTrash,
      }));
      return text({ docId: parsed.docId, count: children.length, children });
    } finally { socket.disconnect(); }
  };
  server.registerTool("list_children", {
    title: "List Document Children",
    description: "List the direct children of a document in the sidebar (embed_linked_doc / embed_synced_doc blocks and inline LinkedPage references). Returns docId, title, URL, and inTrash for each child.",
    inputSchema: {
      workspaceId: z.string().optional(),
      docId: z.string().describe("The parent doc whose children to list."),
    },
  }, listChildrenHandler as any);

  // ─── update_doc_title ───────────────────────────────────────────────────────
  const updateDocTitleHandler = async (parsed: { workspaceId?: string; docId: string; title: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const newTitle = parsed.title.trim();
    if (!newTitle) throw new Error("title must not be empty.");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const pageDoc = new Y.Doc();
    let wsDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      wsDoc = await loadWorkspaceMetadataDoc(socket, workspaceId);
      const unconfirmed = () => new ToolFailure(
        "The workspace or document snapshot could not confirm a single complete page for renaming.",
        "doc_title_snapshot_unconfirmed",
      );
      const missing = () => new Error(`Document ${parsed.docId} is not present in workspace ${workspaceId}.`);
      if (wsDoc.store.pendingStructs || wsDoc.store.pendingDs) throw unconfirmed();
      const page = workspacePageById(wsDoc, parsed.docId);
      const pageSnapshot = await loadDoc(socket, workspaceId, parsed.docId);
      let pageUpdate: DocUpdateCapture | undefined;
      if (pageSnapshot.missing) {
        Y.applyUpdate(pageDoc, Buffer.from(pageSnapshot.missing, "base64"));
        if (pageDoc.store.pendingStructs || pageDoc.store.pendingDs) throw unconfirmed();
        const blocks = pageDoc.getMap("blocks") as Y.Map<any>;
        const pageBlocks = [...blocks.values()].filter((block): block is Y.Map<any> =>
          block instanceof Y.Map && block.get("sys:flavour") === "affine:page",
        );
        if (pageBlocks.length === 0 && !page) throw missing();
        if (pageBlocks.length !== 1) throw unconfirmed();
        const pageBlock = pageBlocks[0]!;
        if (asText(pageBlock.get("prop:title")) !== newTitle) {
          pageUpdate = captureDocUpdate(pageDoc);
          pageBlock.set("prop:title", makeText(newTitle));
        }
      } else if (!page) {
        throw missing();
      }

      // A saved page whose creation never registered metadata is repaired only by this explicit rename.
      const metadataTitleUpdated = page?.get("title") !== newTitle;
      if (metadataTitleUpdated) {
        const pendingUpdate = captureDocUpdate(wsDoc);
        if (page) page.set("title", newTitle);
        else appendWorkspacePageEntry(wsDoc, parsed.docId, newTitle);
        const delta = pendingUpdate.finish();
        await pushDocUpdate(socket, workspaceId, workspaceId, Buffer.from(delta).toString("base64"));
        if (!page) activeDocumentMutation(workspaceId)?.recordRegistration();
      }
      if (pageUpdate) {
        try {
          await pushPageDocUpdate(socket, workspaceId, parsed.docId, Buffer.from(pageUpdate.finish()).toString("base64"), {
            requireTimestampAcknowledgement: true,
          });
        } catch (error) {
          const timestampFailure = error instanceof ToolFailure && error.code === "workspace_page_updated_date_failed"
            ? error
            : undefined;
          return toolError(error, {
            code: error instanceof ToolFailure ? error.code : "doc_title_content_update_failed",
            data: {
              kind: "doc.update_title", status: metadataTitleUpdated || timestampFailure ? "partial" : "failed",
              workspaceId, docId: parsed.docId, metadataUpdated: metadataTitleUpdated,
              ...(timestampFailure ? { contentUpdated: true } : {}),
            },
            recoveryGuidance: timestampFailure?.recoveryGuidance
              ?? `Inspect the workspace title and document content for ${parsed.docId} before retrying; the content update may already have been applied.`,
          });
        }
      }
      return receipt("doc.update_title", {
        workspaceId,
        updated: metadataTitleUpdated || pageUpdate !== undefined,
        docId: parsed.docId,
        title: newTitle,
      });
    } finally { pageDoc.destroy(); wsDoc?.destroy(); socket.disconnect(); }
  };
  server.registerTool("update_doc_title", {
    title: "Update Document Title",
    description: "Rename a document — updates both the sidebar title (workspace metadata) and the doc's internal page block title.",
    inputSchema: {
      workspaceId: z.string().optional(),
      docId: z.string().describe("The doc to rename."),
      title: z.string().describe("New title."),
    },
  }, updateDocTitleHandler as any);

  async function syncRawTagsToWorkspacePage(parsed: {
    workspaceId: string;
    docId: string;
    tags: string[];
  }): Promise<void> {
    if (parsed.tags.length === 0) {
      return;
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, parsed.workspaceId);

      const workspaceSnapshot = await loadDoc(socket, parsed.workspaceId, parsed.workspaceId);
      if (!workspaceSnapshot.missing) {
        throw new Error(`Workspace root document not found for workspace ${parsed.workspaceId}`);
      }

      const wsDoc = new Y.Doc();
      Y.applyUpdate(wsDoc, Buffer.from(workspaceSnapshot.missing, "base64"));
      const workspaceUpdate = captureDocUpdate(wsDoc);
      const wsMeta = wsDoc.getMap("meta");
      const page = getWorkspacePageEntries(wsMeta).find(entry => entry.id === parsed.docId);
      if (!page) {
        throw new Error(`docId ${parsed.docId} is not present in workspace ${parsed.workspaceId}`);
      }

      const pageTags = ensureTagArray(page.entry);
      pageTags.delete(0, pageTags.length);
      for (const tag of parsed.tags) {
        pageTags.push([tag]);
      }

      const wsDelta = workspaceUpdate.finish();
      await pushDocUpdate(socket, parsed.workspaceId, parsed.workspaceId, Buffer.from(wsDelta).toString("base64"));
    } finally {
      socket.disconnect();
    }
  }

  const inspectTemplateStructureHandler = async (parsed: { workspaceId?: string; templateDocId: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);

      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (!workspaceSnapshot.missing) {
        throw new Error(`Workspace root document not found for workspace ${workspaceId}`);
      }
      const workspaceDoc = new Y.Doc();
      applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
      const workspaceMeta = workspaceDoc.getMap("meta");
      const tagOptionsById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
      const sourcePage = getWorkspacePageEntries(workspaceMeta).find(page => page.id === parsed.templateDocId);
      if (!sourcePage) {
        throw new Error(`Template doc ${parsed.templateDocId} was not found in workspace ${workspaceId}.`);
      }

      const templateSnapshot = await loadDoc(socket, workspaceId, parsed.templateDocId);
      if (!templateSnapshot.missing) {
        throw new Error(`Template doc ${parsed.templateDocId} not found.`);
      }

      const templateDoc = new Y.Doc();
      applyReadableDocumentUpdate(templateDoc, templateSnapshot.missing);
      const rawTags = getStringArray(sourcePage.tagsArray);
      const resolvedTags = resolveTagLabels(rawTags, tagOptionsById);
      const supportIssues: NativeTemplateSupportIssue[] = [];
      scanNativeTemplateValue(templateDoc.getMap("blocks"), "blocks", supportIssues, new WeakSet<object>());

      return text(summarizeNativeTemplateStructure(
        templateDoc,
        workspaceId,
        parsed.templateDocId,
        resolvedTags,
        supportIssues
      ));
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "inspect_template_structure",
    {
      title: "Inspect Template Structure",
      description: "Inspect a template doc's native structure, tags, and fallback risk before instantiation.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        templateDocId: z.string().describe("The template doc to inspect."),
      },
    },
    inspectTemplateStructureHandler as any
  );

  const instantiateTemplateNativeHandler = async (parsed: {
    workspaceId?: string;
    templateDocId: string;
    title?: string;
    variables?: Record<string, string>;
    parentDocId?: string;
    allowFallback?: boolean;
    preserveTags?: boolean;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID.");
    }

    const allowFallback = parsed.allowFallback !== false;
    const preserveTags = parsed.preserveTags !== false;
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    let socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    let createdDocForRecovery: Pick<CreateDocResult, "workspaceId" | "docId" | "title"> | null = null;
    let syncingTags = false;

    try {
      await joinWorkspace(socket, workspaceId);

      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (!workspaceSnapshot.missing) {
        throw new Error(`Workspace root document not found for workspace ${workspaceId}`);
      }
      const workspaceDoc = new Y.Doc();
      applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
      const workspaceMeta = workspaceDoc.getMap("meta");
      const tagOptionById = getWorkspaceTagOptionMaps(workspaceMeta).byId;
      const sourcePage = getWorkspacePageEntries(workspaceMeta).find(entry => entry.id === parsed.templateDocId);
      if (!sourcePage) {
        throw new Error(`Template doc ${parsed.templateDocId} was not found in workspace ${workspaceId}.`);
      }

      const templateSnapshot = await loadDoc(socket, workspaceId, parsed.templateDocId);
      if (!templateSnapshot.missing) {
        throw new Error(`Template doc ${parsed.templateDocId} not found.`);
      }

      const templateDoc = new Y.Doc();
      applyReadableDocumentUpdate(templateDoc, templateSnapshot.missing);
      const templateBlocks = templateDoc.getMap("blocks") as Y.Map<any>;
      const rawTags = getStringArray(sourcePage.tagsArray);
      const resolvedTags = resolveTagLabels(rawTags, tagOptionById);
      const supportIssues: NativeTemplateSupportIssue[] = [];
      scanNativeTemplateValue(templateBlocks, "blocks", supportIssues, new WeakSet<object>());
      const nativeSummary = summarizeNativeTemplateStructure(
        templateDoc,
        workspaceId,
        parsed.templateDocId,
        resolvedTags,
        supportIssues
      );

      const sourceTitle = nativeSummary.title || sourcePage.title || "Untitled";
      const targetTitle = (parsed.title ?? sourceTitle).trim() || sourceTitle;

      if (!nativeSummary.nativeCloneSupported) {
        if (!allowFallback) {
          throw new Error(`Native template instantiation is not supported: ${nativeSummary.fallbackReasons.join(" | ")}`);
        }

        const created = await createDocFromTemplateCore({
          workspaceId,
          templateDocId: parsed.templateDocId,
          title: targetTitle,
          variables: parsed.variables,
          parentDocId: parsed.parentDocId,
        });
        createdDocForRecovery = created;
        if (preserveTags && rawTags.length > 0) {
          syncingTags = true;
          await syncRawTagsToWorkspacePage({ workspaceId, docId: created.docId, tags: rawTags });
          syncingTags = false;
        }
        return text({
          ...created,
          mode: "markdown_fallback",
          nativeCloneSupported: false,
          preservedTags: preserveTags ? resolvedTags : [],
          warnings: mergeWarnings(
            created.warnings ?? [],
            nativeSummary.fallbackReasons,
            ["Native template instantiation fell back to markdown materialization."]
          ),
        });
      }

      const created = await createDocInternal({
        workspaceId,
        title: targetTitle,
      });
      createdDocForRecovery = created;

      // Creation uses another connection and can invalidate the permission
      // generation of the root subscription on this socket.
      socket.disconnect();
      socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
      await joinWorkspace(socket, workspaceId);

      const targetSnapshot = await loadDoc(socket, workspaceId, created.docId);
      if (!targetSnapshot.missing) {
        throw new Error(`Created doc ${created.docId} was not found for native template instantiation.`);
      }

      const targetDoc = new Y.Doc();
      Y.applyUpdate(targetDoc, Buffer.from(targetSnapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(targetDoc);
      const targetBlocks = targetDoc.getMap("blocks") as Y.Map<any>;

      const blockIdMap = new Map<string, string>();
      for (const [sourceBlockId] of templateBlocks) {
        blockIdMap.set(String(sourceBlockId), generateId());
      }
      const cloneContext: NativeTemplateCloneContext = {
        sourceDocId: parsed.templateDocId,
        targetDocId: created.docId,
        blockIdMap,
        variables: parsed.variables ?? {},
        unresolvedVariables: new Set<string>(),
        replacedVariableCount: 0,
      };

      for (const [existingBlockId] of targetBlocks) {
        targetBlocks.delete(String(existingBlockId));
      }
      for (const [sourceBlockId, rawBlock] of templateBlocks) {
        if (!(rawBlock instanceof Y.Map)) {
          continue;
        }
        const nextBlockId = blockIdMap.get(String(sourceBlockId))!;
        const cloned = cloneNativeTemplateValue(rawBlock, cloneContext, `blocks.${String(sourceBlockId)}`) as Y.Map<any>;
        cloned.set("sys:id", nextBlockId);
        targetBlocks.set(nextBlockId, cloned);
      }

      const pageId = findBlockIdByFlavour(targetBlocks, "affine:page");
      if (pageId) {
        const pageBlock = findBlockById(targetBlocks, pageId);
        if (pageBlock) {
          pageBlock.set("prop:title", makeText(targetTitle));
        }
      }

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, workspaceId, created.docId, Buffer.from(delta).toString("base64"));

      if (preserveTags && rawTags.length > 0) {
        syncingTags = true;
        await syncRawTagsToWorkspacePage({
          workspaceId,
          docId: created.docId,
          tags: rawTags,
        });
        syncingTags = false;
      }

      let linkedToParent = false;
      const warnings: string[] = [];
      if (parsed.parentDocId) {
        try {
          await appendBlockInternal({
            workspaceId,
            docId: parsed.parentDocId,
            type: "embed_linked_doc",
            pageId: created.docId,
          });
          linkedToParent = true;
        } catch (err: any) {
          warnings.push(`Doc created but could not be linked to parent "${parsed.parentDocId}": ${err?.message ?? "unknown error"}`);
        }
      }

      return text({
        workspaceId,
        sourceTemplateDocId: parsed.templateDocId,
        docId: created.docId,
        title: targetTitle,
        mode: "native",
        nativeCloneSupported: true,
        linkedToParent,
        preservedTags: preserveTags ? resolvedTags : [],
        replacedVariableCount: cloneContext.replacedVariableCount,
        unresolvedVariables: Array.from(cloneContext.unresolvedVariables),
        warnings,
        blockCount: nativeSummary.blockCount,
        rootBlockIds: nativeSummary.rootBlockIds.map(blockId => blockIdMap.get(blockId) ?? blockId),
      });
    } catch (error) {
      let creationError = error;
      if (createdDocForRecovery) {
        creationError = syncingTags
          ? new DocumentCreationError({
              ...createdDocForRecovery,
              stage: "tags",
              contentPersisted: true,
              metadataPersisted: true,
              cause: error,
            })
          : documentCreationMaterializationError(createdDocForRecovery, error);
      }
      const failure = documentCreationToolResult(creationError, "doc.instantiate_template_native");
      if (failure) return failure;
      throw error;
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "instantiate_template_native",
    {
      title: "Instantiate Template Natively",
      description: "Instantiate a template using native AFFiNE block cloning when supported, falling back to markdown materialization only when necessary.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        templateDocId: z.string().describe("The template doc to instantiate."),
        title: z.string().optional().describe("Optional title for the new document. Defaults to the template title."),
        variables: z.record(z.string(), z.string()).optional().describe("Key-value map of {{variable}} substitutions applied during cloning."),
        parentDocId: z.string().optional().describe("Optional parent doc to link the instantiated doc under in the sidebar."),
        allowFallback: z.boolean().optional().describe("If false, fail instead of falling back to markdown materialization when native cloning is unsupported."),
        preserveTags: z.boolean().optional().describe("If true (default), copy the template's tags onto the instantiated doc."),
      },
    },
    instantiateTemplateNativeHandler as any
  );

  // ── helpers for database select columns ──

  type DatabaseColumnDef = {
    id: string;
    name: string;
    type: string;
    options: Array<{ id: string; value: string; color: string }>;
    raw: any;
    source: Y.Array<unknown>;
    sourceIndex: number;
  };

  type DatabaseViewColumnDef = {
    id: string;
    name: string | null;
    hidden: boolean;
    width: number | null;
  };

  type DatabaseViewDef = {
    id: string;
    name: string;
    mode: string;
    columns: DatabaseViewColumnDef[];
    columnIds: string[];
    groupBy: {
      columnId: string | null;
      name: string | null;
      type: string | null;
    } | null;
    header: {
      titleColumn: string | null;
      iconColumn: string | null;
    };
  };

  type DatabaseColumnLookup = {
    columnDefs: DatabaseColumnDef[];
    colById: Map<string, DatabaseColumnDef>;
    colsByName: Map<string, DatabaseColumnDef[]>;
    titleCol: DatabaseColumnDef | null;
  };

  type DatabaseDocContext = DatabaseColumnLookup & {
    socket: Awaited<ReturnType<typeof connectWorkspaceSocket>>;
    doc: Y.Doc;
    pendingUpdate: DocUpdateCapture;
    blocks: Y.Map<any>;
    dbBlock: Y.Map<any>;
    cellsMap: Y.Map<any>;
    rowIds: ReadonlySet<string>;
  };

  function buildDatabaseIntentPreset(intent: DatabaseIntent): DatabaseIntentPreset {
    switch (intent) {
      case "task_board":
        return {
          title: "Task Board",
          viewName: "Task Board",
          statusOptions: ["Todo", "In Progress", "Blocked", "Done"],
          extraColumns: [
            { name: "Type", type: "select", options: ["Task", "Bug", "Chore"], width: 140 },
            { name: "Priority", type: "select", options: ["P0", "P1", "P2", "P3"], width: 120 },
            { name: "Owner", type: "rich-text", width: 180 },
            { name: "Due Date", type: "date", width: 160 },
          ],
          starterRows: [
            {
              title: "Define the scope",
              Status: "Todo",
              Type: "Task",
              Priority: "P1",
              Owner: "Product",
            },
            {
              title: "Build the first pass",
              Status: "In Progress",
              Type: "Task",
              Priority: "P1",
              Owner: "Engineering",
            },
            {
              title: "Review and ship",
              Status: "Done",
              Type: "Chore",
              Priority: "P2",
              Owner: "Delivery",
            },
          ],
        };
      case "issue_tracker":
        return {
          title: "Issue Tracker",
          viewName: "Issue Tracker",
          statusOptions: ["Open", "In Progress", "In Review", "Blocked", "Resolved", "Closed"],
          extraColumns: [
            { name: "Type", type: "select", options: ["Bug", "Feature", "Task", "Incident"], width: 140 },
            { name: "Priority", type: "select", options: ["P0", "P1", "P2", "P3"], width: 120 },
            { name: "Assignee", type: "rich-text", width: 180 },
            { name: "Due Date", type: "date", width: 160 },
          ],
          starterRows: [
            {
              title: "Document reproduction steps",
              Status: "Open",
              Type: "Bug",
              Priority: "P0",
              Assignee: "Unassigned",
            },
            {
              title: "Fix the regression",
              Status: "In Progress",
              Type: "Bug",
              Priority: "P1",
              Assignee: "Engineering",
            },
            {
              title: "Verify the release candidate",
              Status: "Resolved",
              Type: "Task",
              Priority: "P2",
              Assignee: "QA",
            },
          ],
        };
      case "table":
        return { title: "Table", viewName: "Table", statusOptions: [], extraColumns: [], starterRows: [] };
      default: {
        const exhaustiveCheck: never = intent;
        throw new Error(`Unsupported database intent '${exhaustiveCheck}'`);
      }
    }
  }

  /** Read column definitions including select options from a database block */
  function readColumnDefs(dbBlock: Y.Map<any>): DatabaseColumnDef[] {
    const columnsRaw = dbBlock.get("prop:columns");
    const defs: DatabaseColumnDef[] = [];
    if (!(columnsRaw instanceof Y.Array)) return defs;
    columnsRaw.forEach((col: any, sourceIndex) => {
      const id = col instanceof Y.Map ? col.get("id") : col?.id;
      const name = col instanceof Y.Map ? col.get("name") : col?.name;
      const type = col instanceof Y.Map ? col.get("type") : col?.type;
      // Read select/multi-select options
      const data = col instanceof Y.Map ? col.get("data") : col?.data;
      let options: Array<{ id: string; value: string; color: string }> = [];
      if (data) {
        const rawOpts = data instanceof Y.Map ? data.get("options") : data?.options;
        if (Array.isArray(rawOpts)) {
          options = rawOpts.map((o: any) => ({
            id: String(o?.id ?? o?.get?.("id") ?? ""),
            value: String(o?.value ?? o?.get?.("value") ?? ""),
            color: String(o?.color ?? o?.get?.("color") ?? ""),
          }));
        } else if (rawOpts instanceof Y.Array) {
          rawOpts.forEach((o: any) => {
            options.push({
              id: String(o instanceof Y.Map ? o.get("id") : o?.id ?? ""),
              value: String(o instanceof Y.Map ? o.get("value") : o?.value ?? ""),
              color: String(o instanceof Y.Map ? o.get("color") : o?.color ?? ""),
            });
          });
        }
      }
      if (id) defs.push({
        id: String(id), name: String(name || ""), type: String(type || "rich-text"), options, raw: col,
        source: columnsRaw, sourceIndex,
      });
    });
    return defs;
  }

  function readDatabaseViewDefs(dbBlock: Y.Map<any>, lookup: DatabaseColumnLookup): DatabaseViewDef[] {
    const viewsRaw = dbBlock.get("prop:views");
    const views: DatabaseViewDef[] = [];
    if (!(viewsRaw instanceof Y.Array)) {
      return views;
    }

    viewsRaw.forEach((view: any) => {
      const id = view instanceof Y.Map ? view.get("id") : view?.id;
      if (!id) {
        return;
      }

      const mode = String((view instanceof Y.Map ? view.get("mode") : view?.mode) || "");
      const columnsRaw = view instanceof Y.Map ? view.get("columns") : view?.columns;
      const headerRaw = view instanceof Y.Map ? view.get("header") : view?.header;
      const groupByRaw = view instanceof Y.Map ? view.get("groupBy") : view?.groupBy;
      const titleColumn = databaseRecordValue(headerRaw, "titleColumn");
      const iconColumn = databaseRecordValue(headerRaw, "iconColumn");
      const groupByColumnId = databaseRecordValue(groupByRaw, "columnId");
      const groupByName = databaseRecordValue(groupByRaw, "name");
      const groupByType = databaseRecordValue(groupByRaw, "type");
      const columns: DatabaseViewColumnDef[] = databaseArrayValues(columnsRaw)
        .map((entry: any) => {
          const columnId = entry instanceof Y.Map ? entry.get("id") : entry?.id;
          if (!columnId || typeof columnId !== "string") {
            return null;
          }

          const columnDef = lookup.colById.get(columnId) || null;
          const hidden = entry instanceof Y.Map ? entry.get("hide") : entry?.hide;
          const width = entry instanceof Y.Map ? entry.get("width") : entry?.width;

          return {
            id: columnId,
            name: columnDef?.name || null,
            hidden: hidden === true,
            width: typeof width === "number" ? width : null,
          };
        })
        .filter((entry): entry is DatabaseViewColumnDef => entry !== null);

      if (mode === "table" || mode === "kanban") {
        const storedIds = new Set(columns.map(column => column.id));
        for (const column of lookup.colById.values()) {
          if (storedIds.has(column.id)) continue;
          columns.push({
            id: column.id,
            name: column.name || null,
            hidden: false,
            width: implicitDatabaseViewColumnWidth(mode, column.type),
          });
        }
      }

      views.push({
        id: String(id),
        name: String((view instanceof Y.Map ? view.get("name") : view?.name) || ""),
        mode,
        columns,
        columnIds: columns.map(column => column.id),
        groupBy: groupByRaw
          ? {
              columnId: typeof groupByColumnId === "string" ? groupByColumnId : null,
              name: typeof groupByName === "string" ? groupByName : null,
              type: typeof groupByType === "string" ? groupByType : null,
            }
          : null,
        header: {
          titleColumn: typeof titleColumn === "string" ? titleColumn : null,
          iconColumn: typeof iconColumn === "string" ? iconColumn : null,
        },
      });
    });

    return views;
  }

  function isTitleAliasKey(value: string): boolean {
    return value.trim().toLowerCase() === "title";
  }

  function buildDatabaseColumnLookup(columnDefs: DatabaseColumnDef[]): DatabaseColumnLookup {
    const colById = new Map<string, DatabaseColumnDef>();
    const colsByName = new Map<string, DatabaseColumnDef[]>();
    let titleCol: DatabaseColumnDef | null = null;
    for (const col of columnDefs) {
      if (colById.has(col.id)) throw new Error(`Database has a duplicate column ID '${col.id}'.`);
      colById.set(col.id, col);
      const name = col.name.trim().toLowerCase();
      if (name) {
        const matches = colsByName.get(name);
        if (matches) matches.push(col);
        else colsByName.set(name, [col]);
      }
      if (!titleCol && col.type === "title") {
        titleCol = col;
      }
    }
    return { columnDefs, colById, colsByName, titleCol };
  }

  function findDatabaseColumn(key: string, lookup: DatabaseColumnLookup): DatabaseColumnDef | null {
    const byId = lookup.colById.get(key);
    if (byId) return byId;
    const matches = lookup.colsByName.get(key.trim().toLowerCase());
    if (matches && matches.length > 1) {
      throw new Error(`Column name '${key}' is ambiguous. Use a column ID: ${matches.map(col => col.id).join(", ")}.`);
    }
    return matches?.[0] ?? null;
  }

  function databaseColumnOutputKey(col: DatabaseColumnDef, lookup: DatabaseColumnLookup): string {
    const name = col.name.trim().toLowerCase();
    const idMatch = lookup.colById.get(col.name);
    // Keep the ordinary name-keyed response and reserve actual IDs for columns
    // that cannot be addressed unambiguously by their display name.
    return name && lookup.colsByName.get(name)?.length === 1 && (!idMatch || idMatch.id === col.id)
      ? col.name : col.id;
  }

  function availableDatabaseColumns(lookup: DatabaseColumnLookup): string {
    return ["title", ...lookup.columnDefs.map(col => col.name || col.id)].join(", ");
  }

  function getDatabaseRowIds(dbBlock: Y.Map<any>): string[] {
    return childIdsFrom(dbBlock.get("sys:children"));
  }

  function normalizeDatabaseRichTextValue(value: unknown): string | TextDelta[] {
    if (typeof value === "string") {
      return value;
    }
    if (value == null) {
      return "";
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }
    if (!Array.isArray(value)) {
      throw new Error("Rich-text values must be strings or delta arrays with string insert values");
    }
    const deltas = richTextValueToDeltas(value) ?? [];
    if (deltas.length !== value.length) {
      throw new Error("Rich-text values must be strings or delta arrays with string insert values");
    }
    return deltas;
  }

  type DatabaseAttachmentValue = {
    sourceId: string;
    name: string;
    mimeType?: string;
    size?: number;
  };

  function isRawDatabaseAttachmentKey(sourceId: unknown): sourceId is string {
    if (typeof sourceId !== "string") return false;
    try {
      return normalizeBlobKey(sourceId) === sourceId;
    } catch {
      return false;
    }
  }

  function databaseAttachmentSources(blocks: Y.Map<any>, blockIds: Iterable<string>): Set<string> {
    const sources = new Set<string>();
    for (const blockId of blockIds) {
      const block = findBlockById(blocks, blockId);
      const flavour = block?.get("sys:flavour");
      const key = block?.get("prop:sourceId");
      if ((flavour === "affine:attachment" || flavour === "affine:image") && typeof key === "string") {
        sources.add(key);
      }
    }
    return sources;
  }

  function reachableDatabaseAttachmentSources(blocks: Y.Map<any>): Set<string> {
    const pageId = findBlockIdByFlavour(blocks, "affine:page");
    // Keep references reachable from the page for source-scoped downloads as well as cleanup.
    return databaseAttachmentSources(blocks, pageId ? collectDescendantBlockIds(blocks, [pageId]) : []);
  }

  function databaseAttachmentSourceCheck(blocks: Y.Map<any>): (sourceId: string) => boolean {
    let sources: Set<string> | undefined;
    return sourceId => (sources ??= reachableDatabaseAttachmentSources(blocks)).has(sourceId);
  }

  /** Check the edited snapshot before pushing it, preserving existing cell-only references. */
  function protectDatabaseAttachmentSources(blocks: Y.Map<any>, affectedBlockIds: Iterable<string>) {
    const candidates = databaseAttachmentSources(blocks, affectedBlockIds);
    if (!candidates.size) return undefined;
    const before = reachableDatabaseAttachmentSources(blocks);
    const protectedKeys = [...candidates].filter(key => before.has(key));
    if (!protectedKeys.length) return undefined;

    return () => {
      const after = reachableDatabaseAttachmentSources(blocks);
      const lost = new Set(protectedKeys.filter(key => !after.has(key)));
      if (!lost.size) return;

      for (const [databaseId, block] of blocks) {
        if (!(block instanceof Y.Map) || block.get("sys:flavour") !== "affine:database") continue;
        const columns = readColumnDefs(block).filter(column => column.type === "attachment");
        if (!columns.length) continue;
        const cells = block.get("prop:cells");
        for (const rowId of childIdsFrom(block.get("sys:children"))) {
          if (!findBlockById(blocks, rowId)) continue;
          const row = databaseRecordValue(cells, rowId);
          for (const column of columns) {
            const value = databaseRecordValue(databaseRecordValue(row, column.id), "value");
            const entries = Array.isArray(value) || value instanceof Y.Array
              ? databaseArrayValues(value).map(entry => databaseRecordValue(entry, "sourceId"))
              : mapEntries(value).map(([, entry]) => databaseRecordValue(entry, "id"));
            const key = entries.find(entry => typeof entry === "string" && lost.has(entry));
            if (key !== undefined) {
              throw new Error(
                `Cannot remove the last reachable attachment or image block for blob '${String(key)}': ` +
                `database '${databaseId}', row '${rowId}', column '${column.name || column.id}' still uses it. ` +
                "Keep another reachable block for the blob or clear the cell first.",
              );
            }
          }
        }
      }
    };
  }

  function normalizeDatabaseAttachmentValue(value: unknown, columnName: string): DatabaseAttachmentValue[] {
    if (value == null) return [];
    const values = Array.isArray(value) ? value : [value];
    const sourceIds = new Set<string>();
    return values.map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry instanceof Y.AbstractType) {
        throw new Error(`Column "${columnName}": attachment ${index + 1} must be an object.`);
      }

      const attachment = entry as Record<string, unknown>;
      const unexpected = Object.keys(attachment).filter(key =>
        !["sourceId", "name", "mimeType", "size"].includes(key)
      );
      if (unexpected.length) {
        throw new Error(`Column "${columnName}": unsupported attachment fields: ${unexpected.join(", ")}.`);
      }
      if (!isRawDatabaseAttachmentKey(attachment.sourceId)) {
        throw new Error(`Column "${columnName}": attachment ${index + 1} requires a valid AFFiNE blob sourceId.`);
      }
      if (typeof attachment.name !== "string" || !attachment.name.trim()) {
        throw new Error(`Column "${columnName}": attachment ${index + 1} requires a file name.`);
      }
      if (attachment.mimeType !== undefined
        && (typeof attachment.mimeType !== "string" || !attachment.mimeType.trim())) {
        throw new Error(`Column "${columnName}": attachment ${index + 1} requires a valid MIME type.`);
      }
      if (attachment.size !== undefined
        && (typeof attachment.size !== "number" || !Number.isSafeInteger(attachment.size) || attachment.size < 0)) {
        throw new Error(`Column "${columnName}": attachment ${index + 1} size must be a non-negative integer.`);
      }

      if (sourceIds.has(attachment.sourceId)) {
        throw new Error(`Column "${columnName}": duplicate attachment sourceId "${attachment.sourceId}".`);
      }
      sourceIds.add(attachment.sourceId);
      return {
        sourceId: attachment.sourceId,
        name: attachment.name,
        ...(attachment.mimeType === undefined ? {} : { mimeType: attachment.mimeType }),
        ...(attachment.size === undefined ? {} : { size: attachment.size }),
      };
    });
  }

  function databaseCellJsonValue(value: unknown): unknown {
    if (value instanceof Y.Text) return value.toString();
    if (value instanceof Y.Map) {
      return Object.fromEntries([...value.entries()].map(([key, entry]) => [key, databaseCellJsonValue(entry)]));
    }
    if (value instanceof Y.Array) return value.toArray().map(databaseCellJsonValue);
    if (Array.isArray(value)) return value.map(databaseCellJsonValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, databaseCellJsonValue(entry)]));
    }
    return value;
  }

  function decodeDatabaseAttachments(value: unknown, columnName: string): DatabaseAttachmentValue[] {
    if (value == null) return [];
    const raw = databaseCellJsonValue(value);
    if (Array.isArray(raw)) return normalizeDatabaseAttachmentValue(raw, columnName);
    if (!raw || typeof raw !== "object") {
      throw new Error(`Column "${columnName}": invalid attachment cell value.`);
    }
    const nativeAttachment = z.object({
      id: z.string().refine(isRawDatabaseAttachmentKey),
      name: z.string().refine(name => Boolean(name.trim())),
      mime: z.string().optional(),
      order: z.string().min(1),
      size: z.number().int().nonnegative().safe().optional(),
    });
    const entries = Object.entries(raw).map(([key, value]) => {
      const parsed = nativeAttachment.safeParse(value);
      if (!parsed.success || parsed.data.id !== key) {
        throw new Error(`Column "${columnName}": invalid native attachment entry "${key}".`);
      }
      return parsed.data;
    });
    entries.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
    return entries.map(({ id, name, mime, size }) => ({
      sourceId: id,
      name,
      ...(mime?.trim() ? { mimeType: mime } : {}),
      ...(size === undefined ? {} : { size }),
    }));
  }

  function isDatabaseTitleColumn(col: DatabaseColumnDef, lookup: DatabaseColumnLookup): boolean {
    return col.type === "title" || (col.type !== "attachment" && isTitleAliasKey(col.name) &&
      databaseColumnOutputKey(col, lookup) === col.name);
  }

  function resolveDatabaseTitleValue(
    cells: Record<string, unknown>,
    lookup: DatabaseColumnLookup,
    legacyTitleAliases = true,
  ): string | TextDelta[] {
    if (lookup.titleCol) {
      const outputKey = legacyTitleAliases ? databaseColumnOutputKey(lookup.titleCol, lookup) : lookup.titleCol.id;
      const value = databaseRecordValue(cells, outputKey) ?? databaseRecordValue(cells, lookup.titleCol.id);
      if (value !== undefined) {
        return normalizeDatabaseRichTextValue(value);
      }
    }

    for (const [key, value] of Object.entries(cells)) {
      const col = findDatabaseColumn(key, lookup);
      const setsTitle = legacyTitleAliases ? (col ? isDatabaseTitleColumn(col, lookup) : isTitleAliasKey(key)) : col?.type === "title";
      if (setsTitle) {
        return normalizeDatabaseRichTextValue(value);
      }
    }

    return "";
  }

  function ensureDatabaseRowCells(cellsMap: Y.Map<any>, rowBlockId: string): Y.Map<any> {
    const existing = cellsMap.get(rowBlockId);
    if (existing instanceof Y.Map) {
      return existing;
    }
    const storedCells = existing && typeof existing === "object" && !Array.isArray(existing)
      && !(existing instanceof Y.AbstractType) ? Object.entries(existing) : [];
    const rowCells = new Y.Map<any>(storedCells);
    cellsMap.set(rowBlockId, rowCells);
    return rowCells;
  }

  function setDatabaseRowCreationMetadata(rowBlock: Y.Map<any>, creatorId: string): void {
    rowBlock.set("prop:meta:createdBy", creatorId);
    rowBlock.set("prop:meta:createdAt", Date.now());
  }

  async function setNewDatabaseRowCreators(databaseRows: Y.Map<any>[]): Promise<void> {
    if (databaseRows.length === 0) return;
    const creatorId = await fetchCurrentUserId(gql);
    for (const rowBlock of databaseRows) {
      setDatabaseRowCreationMetadata(rowBlock, creatorId);
    }
  }

  function addDatabaseRowToBlock(parsed: {
    blocks: Y.Map<any>;
    dbBlock: Y.Map<any>;
    cellsMap: Y.Map<any>;
    databaseBlockId: string;
    lookup: DatabaseColumnLookup;
    cells: Record<string, unknown>;
    linkedDocId?: string;
    creatorId: string;
    hasAttachmentSource: (sourceId: string) => boolean;
    legacyTitleAliases?: boolean;
  }): string {
    const rowBlockId = generateId();
    const rowBlock = new Y.Map<any>();
    setSysFields(rowBlock, rowBlockId, "affine:paragraph");
    rowBlock.set("sys:parent", parsed.databaseBlockId);
    rowBlock.set("sys:children", new Y.Array<string>());
    rowBlock.set("prop:type", "text");
    setDatabaseRowCreationMetadata(rowBlock, parsed.creatorId);
    if (parsed.linkedDocId) {
      rowBlock.set("prop:text", makeLinkedDocText(parsed.linkedDocId));
    } else {
      const titleValue = resolveDatabaseTitleValue(parsed.cells, parsed.lookup, parsed.legacyTitleAliases);
      rowBlock.set("prop:text", makeText(titleValue));
    }
    parsed.blocks.set(rowBlockId, rowBlock);

    const dbChildren = ensureChildrenArray(parsed.dbBlock);
    dbChildren.push([rowBlockId]);

    const rowCells = ensureDatabaseRowCells(parsed.cellsMap, rowBlockId);
    const cellColumnIds = new Set<string>();
    for (const [key, value] of Object.entries(parsed.cells)) {
      const col = findDatabaseColumn(key, parsed.lookup);
      if (!col) {
        if (isTitleAliasKey(key)) {
          continue;
        }
        throw new Error(`Column '${key}' not found. Available columns: ${availableDatabaseColumns(parsed.lookup)}`);
      }
      if (cellColumnIds.has(col.id)) throw new Error(`Column '${col.id}' was supplied more than once.`);
      cellColumnIds.add(col.id);
      writeDatabaseCellValue(rowCells, col, value, true, parsed.hasAttachmentSource);
    }

    return rowBlockId;
  }

  function getDatabaseRowBlock(
    ctx: DatabaseDocContext,
    databaseBlockId: string,
    rowBlockId: string,
  ): Y.Map<any> {
    const rowBlock = findBlockById(ctx.blocks, rowBlockId);
    if (!rowBlock) {
      throw new Error(`Row block '${rowBlockId}' not found`);
    }
    // Native AFFiNE derives hierarchy from sys:children. A stale sys:parent
    // can survive a move and must not grant access through the old database.
    if (!ctx.rowIds.has(rowBlockId)) {
      throw new Error(`Row block '${rowBlockId}' does not belong to database '${databaseBlockId}'`);
    }
    if (rowBlock.get("sys:flavour") !== "affine:paragraph") {
      throw new Error(`Row block '${rowBlockId}' is not a database row paragraph`);
    }
    return rowBlock;
  }

  function databaseArrayValues(value: unknown): unknown[] {
    if (value instanceof Y.Array) {
      const entries: unknown[] = [];
      value.forEach(entry => {
        entries.push(entry);
      });
      return entries;
    }
    if (Array.isArray(value)) {
      return value;
    }
    return [];
  }

  function databaseRecordValue(value: unknown, key: string): unknown {
    if (value instanceof Y.Map) {
      return value.get(key);
    }
    if (value && typeof value === "object" && Object.hasOwn(value, key)) {
      return (value as Record<string, unknown>)[key];
    }
    return undefined;
  }

  /** Find or create a select option for a column, mutating the column's data in place */
  function resolveSelectOptionId(
    col: DatabaseColumnDef,
    valueText: string,
    createOption: boolean = true,
  ): string {
    // Try exact match first
    const matches = col.options.filter(o => o.value === valueText);
    if (matches.length > 1) throw new Error(`Column "${col.name}": option label "${valueText}" is ambiguous.`);
    if (matches.length === 1) return matches[0].id;
    if (!createOption) {
      throw new Error(`Column "${col.name}": option "${valueText}" not found`);
    }
    // Create new option
    const newId = generateId();
    const colorIdx = col.options.length % SELECT_COLORS.length;
    const newOpt = { id: newId, value: valueText, color: SELECT_COLORS[colorIdx] };
    let data = databaseRecordValue(col.raw, "data");
    if (data === undefined && col.raw instanceof Y.Map) {
      data = createDefaultDatabaseColumnData(col.type);
      col.raw.set("data", data);
    }
    const options = databaseRecordValue(data, "options");
    if (options instanceof Y.Array) {
      options.push([new Y.Map(Object.entries(newOpt))]);
    } else {
      const nextOptions = [...databaseArrayValues(options), newOpt];
      if (data instanceof Y.Map) {
        data.set("options", nextOptions);
      } else {
        const existingData = data && typeof data === "object" && !Array.isArray(data)
          && !(data instanceof Y.AbstractType) ? data : {};
        const nextData = { ...existingData, options: nextOptions };
        if (col.raw instanceof Y.Map) {
          col.raw.set("data", nextData);
        } else {
          const replacement = { ...col.raw, data: nextData };
          col.source.delete(col.sourceIndex, 1);
          col.source.insert(col.sourceIndex, [replacement]);
          col.raw = replacement;
        }
      }
    }
    col.options.push(newOpt);
    return newId;
  }

  function decodeDatabaseCellValue(
    col: DatabaseColumnDef,
    cellEntry: unknown,
  ): Record<string, unknown> {
    const rawValue = cellEntry instanceof Y.Map ? cellEntry.get("value") : (cellEntry as any)?.value;
    const base: Record<string, unknown> = {
      columnId: col.id,
      type: col.type,
    };

    switch (col.type) {
      case "rich-text":
      case "title":
        return {
          ...base,
          value: richTextValueToString(rawValue) || null,
          deltas: richTextValueToDeltas(rawValue) ?? [],
        };
      case "select": {
        const optionId = asStringOrNull(rawValue);
        const option = col.options.find(entry => entry.id === optionId) || null;
        return {
          ...base,
          value: option?.value ?? optionId ?? null,
          optionId: optionId ?? null,
        };
      }
      case "multi-select": {
        const optionIds = databaseArrayValues(rawValue).map(entry => String(entry));
        const values = optionIds.map(optionId => col.options.find(entry => entry.id === optionId)?.value ?? optionId);
        return {
          ...base,
          value: values,
          optionIds,
        };
      }
      case "number": {
        const numericValue = typeof rawValue === "number" ? rawValue : Number(rawValue);
        return {
          ...base,
          value: Number.isFinite(numericValue) ? numericValue : null,
        };
      }
      case "checkbox":
        return { ...base, value: typeof rawValue === "boolean" ? rawValue : !!rawValue };
      case "date": {
        const numericValue = typeof rawValue === "number" ? rawValue : Number(rawValue);
        return {
          ...base,
          value: Number.isFinite(numericValue) ? numericValue : null,
        };
      }
      case "link":
        return { ...base, value: rawValue == null ? null : String(rawValue) };
      case "attachment":
        try {
          return { ...base, value: decodeDatabaseAttachments(rawValue, col.name) };
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return { ...base, value: null, warning: error.message };
        }
      default:
        return {
          ...base,
          value: typeof rawValue === "string" || rawValue instanceof Y.Text || Array.isArray(rawValue)
            ? richTextValueToString(rawValue)
            : rawValue ?? null,
        };
    }
  }

  function writeDatabaseCellValue(
    rowCells: Y.Map<any>,
    col: DatabaseColumnDef,
    value: unknown,
    createOption: boolean,
    hasAttachmentSource: (sourceId: string) => boolean,
  ) {
    const cellValue = new Y.Map<any>();
    cellValue.set("columnId", col.id);
    switch (col.type) {
      case "rich-text":
      case "title":
        cellValue.set("value", makeText(normalizeDatabaseRichTextValue(value)));
        break;
      case "number": {
        const num = typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN;
        if (!Number.isFinite(num)) {
          throw new Error(`Column "${col.name}": expected a number, got ${JSON.stringify(value)}`);
        }
        // Repair number columns created without property data (older server
        // versions): AFFiNE renders their cells blank until `data` exists.
        if (col.raw instanceof Y.Map && col.raw.get("data") === undefined) {
          col.raw.set("data", createDefaultDatabaseColumnData("number"));
        }
        cellValue.set("value", num);
        break;
      }
      case "checkbox": {
        const checkbox = typeof value === "string" ? value.trim().toLowerCase() : value;
        if (checkbox === true || checkbox === 1 || checkbox === "true" || checkbox === "1" || checkbox === "yes") {
          cellValue.set("value", true);
        } else if (checkbox === false || checkbox === 0 || checkbox === "false" || checkbox === "0" || checkbox === "no") {
          cellValue.set("value", false);
        } else {
          throw new Error(`Column "${col.name}": expected true or false.`);
        }
        break;
      }
      case "select": {
        if (value !== null && (typeof value !== "string" || !value.trim())) {
          throw new Error(`Column "${col.name}": expected an option label or null to clear.`);
        }
        cellValue.set("value", value === null ? null : resolveSelectOptionId(col, value, createOption));
        break;
      }
      case "multi-select": {
        const labels = Array.isArray(value) ? value : [value];
        if (!labels.every(label => typeof label === "string" && label.trim()) || new Set(labels).size !== labels.length) {
          throw new Error(`Column "${col.name}": expected unique, nonblank option labels.`);
        }
        const optionIds = new Y.Array<string>();
        optionIds.push(labels.map(label => resolveSelectOptionId(col, label, createOption)));
        cellValue.set("value", optionIds);
        break;
      }
      case "date": {
        try {
          const timestamp = typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : value;
          cellValue.set("value", normalizeDatabaseSyncValue("date", timestamp, false));
        } catch {
          throw new Error(`Column "${col.name}": expected a timestamp-compatible value, got ${JSON.stringify(value)}`);
        }
        break;
      }
      case "link":
        if (value != null && typeof value !== "string") throw new Error(`Column "${col.name}": expected a link string.`);
        cellValue.set("value", value ?? "");
        break;
      case "attachment": {
        const attachments = normalizeDatabaseAttachmentValue(value, col.name);
        if (attachments.some(attachment => !hasAttachmentSource(attachment.sourceId))) {
          throw new Error(`Column "${col.name}": attachment sourceId must reference an attachment or image block in the same document.`);
        }
        let order: string | null = null;
        const storedAttachments = Object.fromEntries(attachments.map(attachment => {
          order = generateFractionalIndexingKeyBetween(order, null);
          return [attachment.sourceId, {
            id: attachment.sourceId,
            name: attachment.name,
            order,
            ...(attachment.mimeType === undefined ? {} : { mime: attachment.mimeType }),
            ...(attachment.size === undefined ? {} : { size: attachment.size }),
          }];
        }));
        cellValue.set("value", storedAttachments);
        break;
      }
      case "created-by":
      case "created-time":
        throw new Error(`Column "${col.name}" is computed and cannot be written.`);
      default:
        if (typeof value === "string") {
          cellValue.set("value", makeText(value));
        } else {
          cellValue.set("value", value);
        }
    }
    rowCells.set(col.id, cellValue);
  }

  async function loadDatabaseDocContext(
    workspaceId: string,
    docId: string,
    databaseBlockId: string,
  ): Promise<DatabaseDocContext> {
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);

      const snapshot = await loadDoc(socket, workspaceId, docId);
      if (!snapshot.missing) {
        throw new Error("Document not found");
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));

      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const dbBlock = findBlockById(blocks, databaseBlockId);
      if (!dbBlock) {
        throw new Error(`Database block '${databaseBlockId}' not found`);
      }
      const dbFlavour = dbBlock.get("sys:flavour");
      if (dbFlavour !== "affine:database") {
        throw new Error(`Block '${databaseBlockId}' is not a database (flavour: ${dbFlavour})`);
      }

      const cellsMap = dbBlock.get("prop:cells") as Y.Map<any>;
      if (!(cellsMap instanceof Y.Map)) {
        throw new Error("Database block has no cells map");
      }

      const lookup = buildDatabaseColumnLookup(readColumnDefs(dbBlock));
      return {
        socket,
        doc,
        pendingUpdate,
        blocks,
        dbBlock,
        cellsMap,
        rowIds: new Set(getDatabaseRowIds(dbBlock)),
        ...lookup,
      };
    } catch (error) {
      doc.destroy();
      socket.disconnect();
      throw error;
    }
  }

  type DatabaseRowContext = {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
  };

  type DatabaseRowValues = { cells: Record<string, unknown>; linkedDocId?: string };

  async function addDatabaseRows(parsed: DatabaseRowContext, rows: DatabaseRowValues[]) {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const ctx = await loadDatabaseDocContext(workspaceId, parsed.docId, parsed.databaseBlockId);
    try {
      const creatorId = await fetchCurrentUserId(gql);
      const hasAttachmentSource = databaseAttachmentSourceCheck(ctx.blocks);
      const rowBlockIds = rows.map((row, index) => addDatabaseRowToBlock({
        blocks: ctx.blocks,
        dbBlock: ctx.dbBlock,
        cellsMap: ctx.cellsMap,
        databaseBlockId: parsed.databaseBlockId,
        // Rebuild after rows that may have created new select options.
        lookup: index === 0 ? ctx : buildDatabaseColumnLookup(readColumnDefs(ctx.dbBlock)),
        cells: row.cells,
        linkedDocId: row.linkedDocId,
        creatorId,
        hasAttachmentSource,
      }));
      const delta = ctx.pendingUpdate.finish();
      await pushPageDocUpdate(ctx.socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));
      return rowBlockIds;
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  }

  const databaseBatchCellsDescription = "Map column names or IDs to values. Use title for the row title. Rich text accepts strings or deltas. Attachment cells accept one { sourceId, name, mimeType?, size? } object or an array with unique sourceIds. Each sourceId must already belong to an attachment or image block in this document. Keep that block while the cell refers to the file. Use [] to clear a cell. AFFiNE may discard size metadata. A LinkedPage delta inserts a space with reference.type=LinkedPage and the target pageId. Selects accept option labels.";

  const addDatabaseRowHandler = async (parsed: DatabaseRowContext & DatabaseRowValues) => {
    const [rowBlockId] = await addDatabaseRows(parsed, [parsed]);
    return text({
      added: true,
      rowBlockId,
      databaseBlockId: parsed.databaseBlockId,
      cellCount: Object.keys(parsed.cells).length,
      linkedDocId: parsed.linkedDocId || null,
    });
  };
  server.registerTool(
    "add_database_row",
    {
      title: "Add Database Row",
      description: "Add a row to an AFFiNE database block. Provide cell values mapped by column name or column ID. Title column text is stored on the row paragraph block. Select columns auto-create options by label. Attachment cells accept one or more uploaded AFFiNE blob references.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        cells: z.record(z.unknown()).describe(databaseBatchCellsDescription),
        linkedDocId: z.string().optional().describe("Link this row to an existing doc by ID. The row will open the linked doc in center peek when clicked."),
      },
    },
    addDatabaseRowHandler as any
  );

  const addDatabaseRowsHandler = async (parsed: DatabaseRowContext & { rows: DatabaseRowValues[] }) => {
    const rowBlockIds = await addDatabaseRows(parsed, parsed.rows);
    return text({ added: rowBlockIds.length, rowBlockIds, databaseBlockId: parsed.databaseBlockId });
  };
  server.registerTool(
    "add_database_rows",
    {
      title: "Add Database Rows",
      description: "Add 1–200 database rows atomically in one write. An invalid row rejects the whole call. Returns row block IDs in input order.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        rows: z.array(z.object({
          cells: z.record(z.unknown()).describe(databaseBatchCellsDescription),
          linkedDocId: z.string().optional().describe("Link this row to an existing doc by ID."),
        })).min(1).max(200),
      },
    },
    addDatabaseRowsHandler as any
  );

  const deleteDatabaseRowHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
    rowBlockId: string;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const ctx = await loadDatabaseDocContext(workspaceId, parsed.docId, parsed.databaseBlockId);
    try {
      getDatabaseRowBlock(ctx, parsed.databaseBlockId, parsed.rowBlockId);
      const descendantBlockIds = collectDescendantBlockIds(ctx.blocks, [parsed.rowBlockId]);
      const removed = new Set(descendantBlockIds);
      if (removed.has(parsed.databaseBlockId) || descendantBlockIds.some(id =>
        ["affine:page", "affine:surface", "affine:note"].includes(findBlockById(ctx.blocks, id)?.get("sys:flavour")))) {
        throw new Error("Cannot delete a database row that references its database or a document root or note.");
      }
      if (getDatabaseRowIds(ctx.dbBlock).filter(id => id === parsed.rowBlockId).length !== 1) {
        throw new Error("Cannot delete a database row with duplicate child references.");
      }
      for (const [id, block] of ctx.blocks) {
        if (removed.has(id) || !(block instanceof Y.Map)) continue;
        for (const childId of childIdsFrom(block.get("sys:children"))) {
          if (removed.has(childId) && (id !== parsed.databaseBlockId || childId !== parsed.rowBlockId)) {
            throw new Error(`Cannot delete database row subtree: another parent references block '${childId}'.`);
          }
        }
      }
      const verifyAttachments = protectDatabaseAttachmentSources(ctx.blocks, descendantBlockIds);
      ctx.cellsMap.delete(parsed.rowBlockId);
      for (const blockId of descendantBlockIds) {
        ctx.blocks.delete(blockId);
      }
      // A legacy sys:children entry can contain several row IDs. Remove
      // only references to deleted blocks, keeping siblings in that entry.
      removeDeletedBlockReferences(ctx.blocks, removed);
      pruneDeletedCanvasOwnership(ctx.blocks, descendantBlockIds);
      verifyAttachments?.();

      const delta = ctx.pendingUpdate.finish();
      await pushPageDocUpdate(ctx.socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      return text({
        deleted: true,
        rowBlockId: parsed.rowBlockId,
        databaseBlockId: parsed.databaseBlockId,
      });
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  };
  server.registerTool(
    "delete_database_row",
    {
      title: "Delete Database Row",
      description: "Delete a row from an AFFiNE database block.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        rowBlockId: z.string().min(1).describe("Row paragraph block ID to delete"),
      },
    },
    deleteDatabaseRowHandler as any
  );

  const readDatabaseCellsHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
    rowBlockIds?: string[];
    columns?: string[];
    compact?: boolean;
    where?: DatabaseWhere[];
    sort?: DatabaseSort[];
    limit?: number;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const ctx = await loadDatabaseDocContext(workspaceId, parsed.docId, parsed.databaseBlockId);
    try {
      const requestedRows = parsed.rowBlockIds?.length
        ? parsed.rowBlockIds
        : getDatabaseRowIds(ctx.dbBlock);

      const requestedColumns = parsed.columns?.length
        ? parsed.columns.map(columnKey => {
            const col = findDatabaseColumn(columnKey, ctx);
            if (!col) {
              throw new Error(`Column '${columnKey}' not found. Available columns: ${availableDatabaseColumns(ctx)}`);
            }
            return col;
          })
        : ctx.columnDefs;
      const requestedColumnIds = new Set(requestedColumns.map(col => col.id));
      const queryColumn = (key: string) => {
        const col = findDatabaseColumn(key, ctx);
        if (!col) throw new Error(`Column '${key}' not found. Available columns: ${availableDatabaseColumns(ctx)}`);
        return col;
      };
      const filters = (parsed.where ?? []).map(filter => ({ filter, col: queryColumn(filter.column) }));
      const sorting = (parsed.sort ?? []).map(sort => ({ ...sort, col: queryColumn(sort.column) }));
      const neededColumnIds = new Set([...requestedColumnIds, ...filters.map(item => item.col.id), ...sorting.map(item => item.col.id)]);
      if (sorting.some(({ col }) => col.type === "attachment")) {
        throw new Error("Database attachment columns do not support sorting.");
      }
      // Validate operands even for an empty database or a missing cell.
      for (const { filter, col } of filters) {
        if (col.type === "attachment" && filter.op !== "empty") {
          throw new Error("Database attachment columns only support the empty filter.");
        }
        if ((col.type === "date" || col.type === "created-time") && !["empty", "contains"].includes(filter.op)) {
          for (const operand of filter.op === "in" ? filter.value as unknown[] : [filter.value]) {
            compareValue("2000-01-01T00:00:00.000Z", operand, true);
          }
        }
      }

      let rows = requestedRows.map(rowBlockId => {
        const rowBlock = getDatabaseRowBlock(ctx, parsed.databaseBlockId, rowBlockId);
        const titleValue = rowBlock.get("prop:text");
        const title = richTextValueToString(titleValue) || null;
        const rowCells = ctx.cellsMap.get(rowBlockId);
        const cells: Record<string, Record<string, unknown>> = Object.create(null);

        for (const col of ctx.columnDefs) {
          if (ctx.titleCol && col.id === ctx.titleCol.id) {
            continue;
          }
          if (!neededColumnIds.has(col.id)) {
            continue;
          }
          // Native computed columns read row metadata, even when stored cells are
          // absent or stale (for example after changing a column's type in AFFiNE).
          if (col.type === "created-by" || col.type === "created-time") {
            const rawValue = rowBlock.get(col.type === "created-by"
              ? "prop:meta:createdBy"
              : "prop:meta:createdAt");
            const value = col.type === "created-by"
              ? (typeof rawValue === "string" && rawValue.trim().length > 0 ? rawValue : null)
              : (typeof rawValue === "number" && Number.isFinite(rawValue) ? rawValue : null);
            cells[col.id] = { columnId: col.id, type: col.type, value };
            continue;
          }
          const cellEntry = databaseRecordValue(rowCells, col.id);
          if (cellEntry === undefined) {
            continue;
          }
          cells[col.id] = decodeDatabaseCellValue(col, cellEntry);
        }

        return {
          rowBlockId,
          title,
          titleDeltas: richTextValueToDeltas(titleValue) ?? [],
          linkedDocId: readLinkedDocId(rowBlock),
          cells,
        };
      });

      const rowValue = (row: typeof rows[number], col: DatabaseColumnDef) => {
        if (col.id === ctx.titleCol?.id) return row.title;
        if (col.type === "created-time" || col.type === "created-by") {
          return displayCell(row.cells[col.id]);
        }
        const rawCells = ctx.cellsMap.get(row.rowBlockId);
        const entry = databaseRecordValue(rawCells, col.id);
        const rawValue = databaseRecordValue(entry, "value");
        return displayCell(row.cells[col.id], rawValue);
      };
      if (filters.length) rows = rows.filter(row => filters.every(({ filter, col }) =>
        !row.cells[col.id]?.warning &&
        matchesDatabaseFilter(rowValue(row, col), filter, col.type === "date" || col.type === "created-time")));
      if (sorting.length) rows.sort((left, right) => {
        for (const { col, dir } of sorting) {
          const a = rowValue(left, col), b = rowValue(right, col);
          // Missing values sort last in both directions. Equal keys keep native row order.
          if (a === b) continue;
          if (a === null) return 1;
          if (b === null) return -1;
          const order = typeof a === "number" && typeof b === "number" ? a - b
            : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
          if (order) return dir === "desc" ? -order : order;
        }
        return 0;
      });
      if (parsed.limit !== undefined) rows = rows.slice(0, parsed.limit);
      const outputColumns = (parsed.compact ? [...new Set(requestedColumns)] : ctx.columnDefs)
        .filter(col => requestedColumnIds.has(col.id) && col.id !== ctx.titleCol?.id)
        .map(col => ({ col, key: databaseColumnOutputKey(col, ctx) }));
      if (parsed.compact) {
        return text({ rows: rows.map(row => {
          const cells = Object.fromEntries(outputColumns
            .filter(({ col }) => Object.hasOwn(row.cells, col.id))
            .map(({ col, key }) => {
              const cell = row.cells[col.id];
              const value = rowValue(row, col);
              const display = cell.warning ? { value, warning: cell.warning }
                : hasReferences(cell.deltas) ? { value, deltas: cell.deltas } : value;
              return [key, display];
            }));
          return {
            rowBlockId: row.rowBlockId, title: row.title,
            ...(row.linkedDocId ? { linkedDocId: row.linkedDocId } : {}),
            ...(hasReferences(row.titleDeltas) ? { titleDeltas: row.titleDeltas } : {}),
            cells,
          };
        }) });
      }
      // Query-only columns never leak into the selected output.
      return text({ rows: rows.map(row => ({
        ...row, cells: Object.fromEntries(outputColumns
          .filter(({ col }) => Object.hasOwn(row.cells, col.id))
          .map(({ col, key }) => [key, row.cells[col.id]])),
      })) });
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  };
  server.registerTool(
    "read_database_cells",
    {
      title: "Read Database Cells",
      description: "Read database rows with optional compact display values, ANDed filters, sorting and a limit. Defaults are unchanged. Rich-text titles and cells include both plain values and formatting-preserving deltas.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        rowBlockIds: z.array(z.string().min(1)).optional().describe("Optional row block ID filter. Omit to return all rows."),
        columns: z.array(z.string().min(1)).optional().describe("Optional column name or ID filter. Use IDs for ambiguous names. Filtering and sorting may use unselected columns."),
        compact: z.boolean().optional().describe("Return rowBlockId, title, optional linkedDocId and cell display values (select labels, UTC ISO dates, numbers, text, and attachment references). Cell keys are column names when unambiguous and column IDs otherwise. Only reference-bearing titles keep titleDeltas; reference cells use {value, deltas}. Malformed attachment cells use {value: null, warning}."),
        where: z.array(z.object({
          column: z.string().min(1),
          op: z.enum(["eq", "ne", "in", "lt", "lte", "gt", "gte", "contains", "empty"]),
          value: z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(z.union([z.string(), z.number().finite(), z.boolean(), z.null()]))]).optional(),
        }).strict().superRefine((filter, ctx) => {
          if (filter.op === "empty") {
            if (filter.value !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "empty does not accept value" });
          } else if (filter.value === undefined || (filter.op === "in" ? !Array.isArray(filter.value) : Array.isArray(filter.value))) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: "in requires an array value; other operators require a scalar value" });
          }
        })).max(100).optional().describe("ANDed display-value filters by column name or ID. Text is case-sensitive; in tests scalar membership (or any multi-select label); contains tests substring or multi-select label. empty takes no value and is the only attachment filter. ISO YYYY-MM-DD date comparisons use UTC days; timestamps compare instants. Missing values match empty and eq null."),
        sort: z.array(z.object({ column: z.string().min(1), dir: z.enum(["asc", "desc"]) }).strict()).max(100).optional().describe("Sort by display values in order; stable ties and missing values last in both directions. Attachment columns cannot be sorted."),
        limit: z.number().int().min(1).max(10000).optional().describe("Maximum rows after filtering and sorting."),
      },
    },
    readDatabaseCellsHandler as any
  );

  const readDatabaseColumnsHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const ctx = await loadDatabaseDocContext(workspaceId, parsed.docId, parsed.databaseBlockId);
    try {
      const columns = ctx.columnDefs.map(col => ({
        id: col.id,
        name: col.name || null,
        type: col.type,
        options: col.options,
      }));

      return text({
        databaseBlockId: parsed.databaseBlockId,
        title: richTextValueToString(ctx.dbBlock.get("prop:title")) || null,
        rowCount: getDatabaseRowIds(ctx.dbBlock).length,
        columnCount: columns.length,
        titleColumnId: ctx.titleCol?.id || null,
        columns,
        views: readDatabaseViewDefs(ctx.dbBlock, ctx),
      });
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  };
  server.registerTool(
    "read_database_columns",
    {
      title: "Read Database Columns",
      description: "Read schema metadata for an AFFiNE database block, including columns, select options, and view column mappings. Useful for empty databases before any rows exist.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
      },
    },
    readDatabaseColumnsHandler as any
  );

  type DatabaseRowEdit = DatabaseRowValues & { rowBlockId: string };

  function applyDatabaseRowEdit(
    ctx: DatabaseDocContext,
    databaseBlockId: string,
    row: DatabaseRowEdit,
    createOption: boolean,
    hasAttachmentSource: (sourceId: string) => boolean,
    legacyTitleAliases = true,
  ) {
    const rowBlock = getDatabaseRowBlock(ctx, databaseBlockId, row.rowBlockId);
    let rowCells: Y.Map<any> | undefined;
    let titleValue: string | TextDelta[] | null = null;
    const cellColumnIds = new Set<string>();

    for (const [key, value] of Object.entries(row.cells)) {
      const col = findDatabaseColumn(key, ctx);
      if (!col) {
        if (legacyTitleAliases && isTitleAliasKey(key)) {
          titleValue = normalizeDatabaseRichTextValue(value);
          continue;
        }
        throw new Error(`Column '${key}' not found. Available columns: ${availableDatabaseColumns(ctx)}`);
      }

      if (cellColumnIds.has(col.id)) throw new Error(`Column '${col.id}' was supplied more than once.`);
      cellColumnIds.add(col.id);
      rowCells ??= ensureDatabaseRowCells(ctx.cellsMap, row.rowBlockId);
      writeDatabaseCellValue(rowCells, col, value, createOption, hasAttachmentSource);
      if (legacyTitleAliases ? isDatabaseTitleColumn(col, ctx) : col.type === "title") {
        titleValue = normalizeDatabaseRichTextValue(value);
      }
    }

    if (row.linkedDocId) {
      rowBlock.set("prop:text", makeLinkedDocText(row.linkedDocId));
    } else if (titleValue !== null) {
      rowBlock.set("prop:text", makeText(titleValue));
    }
  }

  async function updateDatabaseRows(parsed: DatabaseRowContext & { createOption?: boolean }, rows: DatabaseRowEdit[]) {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const rowBlockIds = rows.map(row => row.rowBlockId);
    if (new Set(rowBlockIds).size !== rowBlockIds.length) throw new Error("Duplicate row block IDs.");
    const ctx = await loadDatabaseDocContext(workspaceId, parsed.docId, parsed.databaseBlockId);
    try {
      // Use a private snapshot so rows share newly created select options.
      // An invalid row discards the snapshot without writing.
      const createOption = parsed.createOption ?? true;
      const hasAttachmentSource = databaseAttachmentSourceCheck(ctx.blocks);
      ctx.doc.transact(() => {
        for (const row of rows) {
          applyDatabaseRowEdit(ctx, parsed.databaseBlockId, row, createOption, hasAttachmentSource);
        }
      });
      if (ctx.pendingUpdate.hasChanges) {
        const delta = ctx.pendingUpdate.finish();
        await pushPageDocUpdate(ctx.socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));
      }
      return rowBlockIds;
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  }

  function requireDatabaseSyncColumn(ctx: DatabaseColumnLookup, key: string): DatabaseColumnDef {
    const column = findDatabaseColumn(key, ctx);
    if (!column) throw new Error(`Column '${key}' not found. Available columns: ${availableDatabaseColumns(ctx)}.`);
    return column;
  }

  function databaseSyncCellHasNativeValue(col: DatabaseColumnDef, raw: unknown): boolean {
    switch (col.type) {
      case "number":
      case "date": {
        const number = typeof raw === "number" || typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
        return Number.isFinite(number) && (col.type !== "date" || new Date(number).getTime() === number);
      }
      case "checkbox":
        return typeof raw === "boolean";
      case "select":
        return typeof raw === "string" && col.options.filter(option => option.id === raw).length === 1;
      case "multi-select": {
        if (!(raw instanceof Y.Array) && !Array.isArray(raw)) return false;
        const ids = databaseArrayValues(raw);
        return new Set(ids).size === ids.length &&
          ids.every(id => typeof id === "string" && col.options.filter(option => option.id === id).length === 1);
      }
      case "link":
        return typeof raw === "string";
      case "rich-text":
      case "title": {
        const deltas = richTextValueToDeltas(raw);
        return deltas !== null && (!Array.isArray(raw) || raw.length === deltas.length);
      }
      default:
        return true;
    }
  }

  function readDatabaseSyncCell(ctx: DatabaseDocContext, rowId: string, col: DatabaseColumnDef) {
    if (col.type === "title") {
      const raw = findBlockById(ctx.blocks, rowId)?.get("prop:text");
      if (raw != null && !databaseSyncCellHasNativeValue(col, raw)) return { value: undefined, invalid: true };
      return { value: richTextValueToString(raw), deltas: richTextValueToDeltas(raw) ?? [] };
    }
    const rowCells = ctx.cellsMap.get(rowId);
    const entry = databaseRecordValue(rowCells, col.id);
    const raw = databaseRecordValue(entry, "value");
    if (entry === undefined || raw == null) return { value: undefined };
    if (!databaseSyncCellHasNativeValue(col, raw)) return { value: undefined, invalid: true };
    const { value, warning, deltas } = decodeDatabaseCellValue(col, entry);
    if (warning) throw new Error(`Could not read row '${rowId}', column '${col.id}': ${String(warning)}`);
    return { value, deltas };
  }

  function databaseSyncCellMatches(ctx: DatabaseDocContext, rowId: string, col: DatabaseColumnDef, expected: unknown) {
    const { value, deltas, invalid } = readDatabaseSyncCell(ctx, rowId, col);
    if (invalid) return false;
    if (col.type === "rich-text" || col.type === "title") {
      if (Array.isArray(expected)) return isDeepStrictEqual(deltas ?? [], expected);
      return (value ?? "") === expected;
    }
    return isDeepStrictEqual(value, expected);
  }

  function databaseSyncKey(value: unknown): string {
    if (!(typeof value === "string" && value.trim()) && !(typeof value === "number" && Number.isFinite(value))) {
      throw new Error("Each supplied external key must be nonblank text or a finite number.");
    }
    return String(value);
  }

  function readDatabaseSyncKey(ctx: DatabaseDocContext, row: Y.Map<any>, rowId: string, col: DatabaseColumnDef): unknown {
    const raw = col.type === "title" ? row.get("prop:text")
      : databaseRecordValue(databaseRecordValue(ctx.cellsMap.get(rowId), col.id), "value");
    if (raw == null) return undefined;
    try {
      switch (col.type) {
        case "number":
          return normalizeDatabaseNumericKey(raw);
        case "link":
          if (typeof raw === "string") return raw;
          break;
        case "select": {
          const options = col.options.filter(option => option.id === raw);
          if (options.length === 1 && options[0].value.trim()) return options[0].value;
          break;
        }
        case "rich-text":
        case "title": {
          const deltas = richTextValueToDeltas(raw);
          if (deltas && (!Array.isArray(raw) || deltas.length === raw.length)) {
            return deltas.map(delta => delta.insert).join("");
          }
          break;
        }
      }
    } catch {
      // A malformed stored key cannot be matched safely.
    }
    throw new Error(`Invalid stored external key on row '${rowId}', column '${col.id}'. Repair the key before syncing.`);
  }

  function canonicalDatabaseSyncDeltas(value: unknown[]): TextDelta[] {
    const document = new Y.Doc();
    try {
      const textValue = makeText(normalizeDatabaseRichTextValue(value));
      document.getMap("canonical").set("cell", textValue);
      return richTextValueToDeltas(textValue) ?? [];
    } finally {
      document.destroy();
    }
  }

  function indexDatabaseSyncRows(ctx: DatabaseDocContext, databaseBlockId: string, keyColumn: DatabaseColumnDef): Map<string, string> {
    const index = new Map<string, string>();
    const rowIds = getDatabaseRowIds(ctx.dbBlock);
    if (rowIds.length !== ctx.rowIds.size) throw new Error("Database has duplicate row block IDs.");
    for (const rowId of rowIds) {
      const row = getDatabaseRowBlock(ctx, databaseBlockId, rowId);
      const value = readDatabaseSyncKey(ctx, row, rowId, keyColumn);
      // Existing rows without an external key are outside the managed batch.
      if (value == null || typeof value === "string" && !value.trim()) continue;
      const key = databaseSyncKey(value);
      if (index.has(key)) throw new Error(`Existing rows '${index.get(key)}' and '${rowId}' have duplicate external keys in column '${keyColumn.id}'.`);
      index.set(key, rowId);
    }
    return index;
  }

  function databaseCsvRows(ctx: DatabaseDocContext, csv: string, spreadsheetEscaped?: boolean) {
    const [header, ...records] = parseDatabaseCsv(csv);
    if (!header || !records.length) throw new Error("CSV requires a header and at least one data row.");
    const decode = spreadsheetEscaped ? unescapeDatabaseCsvText : (value: string) => value;
    const columns = header.map(key => requireDatabaseSyncColumn(ctx, decode(key)));
    if (new Set(columns.map(col => col.id)).size !== columns.length) throw new Error("Duplicate CSV columns.");
    return records.map((record, index) => {
      if (record.length !== columns.length) throw new Error(`CSV record ${index + 2} has ${record.length} fields; expected ${columns.length}.`);
      return Object.fromEntries(record.flatMap((value, field) => value === "" ? [] : [[columns[field].id, decode(value)]]));
    });
  }

  async function upsertDatabaseSyncRows(input: DatabaseSyncInput) {
    const { docId, databaseBlockId } = input;
    const workspaceId = input.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const fromCsv = "csv" in input;
    const dryRun = input.dryRun !== false;
    const ctx = await loadDatabaseDocContext(workspaceId, docId, databaseBlockId);
    try {
      const keyColumn = requireDatabaseSyncColumn(ctx, input.keyColumn);
      if (!["title", "rich-text", "number", "select", "link"].includes(keyColumn.type)) {
        throw new Error(`External key column '${keyColumn.id}' must be title, rich-text, number, select, or link.`);
      }
      const source = "csv" in input ? databaseCsvRows(ctx, input.csv, input.spreadsheetEscaped) : input.rows;
      const existing = indexDatabaseSyncRows(ctx, databaseBlockId, keyColumn);
      const incoming = new Set<string>();
      const plans = source.map((row, index) => {
        const normalized: Record<string, unknown> = Object.create(null);
        const changed: Record<string, unknown> = Object.create(null);
        const entries = Object.entries(row);
        if (entries.length > MAX_DATABASE_SYNC_COLUMNS) throw new Error(`Row ${index + 1} has more than 200 columns.`);
        for (const [name, value] of entries) {
          const col = requireDatabaseSyncColumn(ctx, name);
          if (Object.hasOwn(normalized, col.id)) throw new Error(`Row ${index + 1} specifies column '${col.id}' more than once.`);
          try {
            const numericKey = col.id === keyColumn.id && col.type === "number";
            if (numericKey && !fromCsv && typeof value !== "number") {
              throw new Error("Expected a number in the external key column.");
            }
            let cell = numericKey ? normalizeDatabaseNumericKey(value) : normalizeDatabaseSyncValue(col.type, value, fromCsv);
            if ((col.type === "rich-text" || col.type === "title") && Array.isArray(cell)) {
              cell = canonicalDatabaseSyncDeltas(cell);
            }
            if (col.type === "attachment") cell = normalizeDatabaseAttachmentValue(cell, col.name);
            if (col.type === "select" || col.type === "multi-select") {
              for (const label of Array.isArray(cell) ? cell : [cell]) {
                if (col.options.filter(option => option.value === label).length > 1) {
                  throw new Error(`Ambiguous select option in column '${col.id}'.`);
                }
              }
            }
            normalized[col.id] = cell;
          } catch (error) {
            throw new Error(`Row ${index + 1}, column '${col.id}': ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const key = databaseSyncKey(normalized[keyColumn.id]);
        if (incoming.has(key)) throw new Error(`Duplicate external key in input row ${index + 1}.`);
        incoming.add(key);
        const rowId = existing.get(key);
        for (const [id, value] of Object.entries(normalized)) {
          const column = requireDatabaseSyncColumn(ctx, id);
          if (!rowId || !databaseSyncCellMatches(ctx, rowId, column, value)) changed[id] = value;
        }
        const action = !rowId ? "create" : Object.keys(changed).length ? "update" : "unchanged";
        return { key, action, rowId, changed, normalized };
      });

      const creates = plans.some(plan => plan.action === "create");
      const creatorId = !dryRun && creates ? await fetchCurrentUserId(gql) : "database-sync-preview";
      const hasAttachmentSource = databaseAttachmentSourceCheck(ctx.blocks);
      // Plan against the same private snapshot used to build the one update.
      // Previews also validate native values and placement without writing.
      ctx.doc.transact(() => {
        for (const plan of plans) {
          if (plan.action === "create") {
            plan.rowId = addDatabaseRowToBlock({
              blocks: ctx.blocks, dbBlock: ctx.dbBlock, cellsMap: ctx.cellsMap, databaseBlockId,
              lookup: ctx, cells: plan.changed, creatorId, hasAttachmentSource, legacyTitleAliases: false,
            });
          } else if (plan.action === "update" && plan.rowId) {
            // Sync inputs already resolve to concrete column IDs. A regular
            // cell named Title must not replace the native row paragraph.
            applyDatabaseRowEdit(ctx, databaseBlockId, { rowBlockId: plan.rowId, cells: plan.changed }, true, hasAttachmentSource, false);
          }
        }
      });

      if (!dryRun && ctx.pendingUpdate.hasChanges) {
        const delta = ctx.pendingUpdate.finish();
        await pushPageDocUpdate(ctx.socket, workspaceId, docId, Buffer.from(delta).toString("base64"), { requireAcknowledgement: true });
        let saved: DatabaseDocContext | undefined;
        try {
          const savedContext = await loadDatabaseDocContext(workspaceId, docId, databaseBlockId);
          saved = savedContext;
          const indexed = indexDatabaseSyncRows(savedContext, databaseBlockId, requireDatabaseSyncColumn(savedContext, keyColumn.id));
          for (const plan of plans) {
            const rowId = plan.rowId;
            if (!rowId || indexed.get(plan.key) !== rowId ||
                !Object.entries(plan.normalized).every(([id, value]) =>
                  databaseSyncCellMatches(savedContext, rowId, requireDatabaseSyncColumn(savedContext, id), value))) {
              throw new Error("Readback did not match the requested rows.");
            }
          }
        } catch {
          throw new ToolFailure("Database rows were submitted but could not be verified.", "database_sync_unverified",
            "Read the database before retrying. Another writer may have changed the rows.");
        } finally {
          saved?.doc.destroy();
          saved?.socket.disconnect();
        }
      }

      return {
        docId, databaseBlockId, keyColumnId: keyColumn.id, dryRun,
        created: plans.filter(plan => plan.action === "create").length,
        updated: plans.filter(plan => plan.action === "update").length,
        unchanged: plans.filter(plan => plan.action === "unchanged").length,
        rows: plans.map(plan => ({
          key: plan.key, action: plan.action,
          ...(!dryRun || plan.action !== "create" ? { rowBlockId: plan.rowId } : {}),
          changedColumns: Object.keys(plan.changed),
        })),
      };
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  }

  async function exportDatabaseSyncCsv(input: DatabaseCsvExportInput) {
    const { docId, databaseBlockId } = input;
    const workspaceId = input.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required.");
    const ctx = await loadDatabaseDocContext(workspaceId, docId, databaseBlockId);
    try {
      // Computed and unsupported columns cannot be imported back.
      const supported = new Set(DATABASE_COLUMN_TYPE_VALUES);
      const columns = input.columns
        ? input.columns.map(column => requireDatabaseSyncColumn(ctx, column))
        : ctx.columnDefs.filter(col => supported.has(col.type as typeof DATABASE_COLUMN_TYPE_VALUES[number]));
      if (!columns.length || columns.length > MAX_DATABASE_SYNC_COLUMNS ||
          new Set(columns.map(col => col.id)).size !== columns.length ||
          columns.some(col => !supported.has(col.type as typeof DATABASE_COLUMN_TYPE_VALUES[number]))) {
        throw new Error("Export requires 1–200 distinct writable columns.");
      }
      const rowIds = getDatabaseRowIds(ctx.dbBlock);
      if (rowIds.length !== ctx.rowIds.size) throw new Error("Database has duplicate row block IDs.");
      if (rowIds.length > MAX_DATABASE_SYNC_ROWS) throw new Error("CSV export has more than 200 rows.");
      const columnIds = columns.map(col => col.id);
      const rows = rowIds.map(rowId => {
        getDatabaseRowBlock(ctx, databaseBlockId, rowId);
        return columns.map(col => {
          const { value, invalid } = readDatabaseSyncCell(ctx, rowId, col);
          if (invalid) throw new Error(`Invalid stored value on row '${rowId}', column '${col.id}'. Repair the cell before exporting.`);
          return col.type === "date" && typeof value === "number" && Number.isFinite(new Date(value).getTime())
            ? new Date(value).toISOString() : value;
        });
      });
      return { docId, databaseBlockId, columns: columnIds, rowCount: rows.length, csv: formatDatabaseCsv([columnIds, ...rows]) };
    } finally {
      ctx.doc.destroy();
      ctx.socket.disconnect();
    }
  }

  registerDatabaseSyncTools(server, { upsert: upsertDatabaseSyncRows, exportCsv: exportDatabaseSyncCsv });

  const updateDatabaseRowHandler = async (parsed: DatabaseRowContext & DatabaseRowEdit & { createOption?: boolean }) => {
    await updateDatabaseRows(parsed, [parsed]);
    return text({
      updated: true,
      rowBlockId: parsed.rowBlockId,
      cellCount: Object.keys(parsed.cells).length,
    });
  };
  server.registerTool(
    "update_database_row",
    {
      title: "Update Database Row",
      description: "Batch update multiple cells on an existing AFFiNE database row. Include `title` in the cells map to update the Kanban row title. Attachment cells accept one or more uploaded AFFiNE blob references; pass [] to clear them. Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        rowBlockId: z.string().min(1).describe("Row paragraph block ID"),
        cells: z.record(z.unknown()).describe(databaseBatchCellsDescription),
        createOption: z.boolean().optional().describe("For select and multi-select columns, create the option label if it does not exist (default true)"),
        linkedDocId: z.string().optional().describe("Link this row to an existing doc by ID. The row will open the linked doc in center peek when clicked."),
      },
    },
    withWriteResponse("update_database_row", updateDatabaseRowHandler) as any
  );

  const updateDatabaseRowsHandler = async (parsed: DatabaseRowContext & { rows: DatabaseRowEdit[]; createOption?: boolean }) => {
    const rowBlockIds = await updateDatabaseRows(parsed, parsed.rows);
    return text({ updated: rowBlockIds.length, rowBlockIds });
  };
  server.registerTool(
    "update_database_rows",
    {
      title: "Update Database Rows",
      description: "Update 1–200 distinct rows in one database atomically. An invalid row rejects the whole call.",
      inputSchema: {
        return: z.enum(["full", "after", "minimal"]).optional().describe("Full and after return the update count, row IDs and revision. Minimal returns ok, rowBlockIds and revision."),
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        databaseBlockId: z.string().min(1),
        rows: z.array(z.object({
          rowBlockId: z.string().min(1),
          cells: z.record(z.unknown()).describe(databaseBatchCellsDescription),
          linkedDocId: z.string().optional().describe("Link the row to an existing document by ID."),
        }).strict()).min(1).max(200),
        createOption: z.boolean().optional().describe("Create missing select or multi-select options (default true)."),
      },
    },
    withWriteResponse("update_database_rows", updateDatabaseRowsHandler) as any
  );

  const composeDatabaseFromIntentCore = async (parsed: {
    workspaceId?: string;
    docId: string;
    intent: DatabaseIntent;
    title?: string;
    seedRows?: DatabaseIntentSeedRow[];
    columns?: DatabaseIntentColumnSpec[];
    placement?: AppendPlacement;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required");
    }
    const custom = parsed.intent === "table";
    if (custom && !parsed.columns?.length) throw new Error('intent "table" requires a non-empty columns list');
    if (custom) {
      // Cell lookup trims and case-folds names; reserve the implicit Title with
      // that same policy so every requested column has an unambiguous identity.
      const names = new Set(["title"]);
      for (const column of parsed.columns!) {
        const name = column.name.trim().toLowerCase();
        if (names.has(name)) throw new Error(`Column '${column.name}' already exists in the table schema.`);
        names.add(name);
      }
    }

    const preset = buildDatabaseIntentPreset(parsed.intent);
    const title = (parsed.title ?? preset.title).trim() || preset.title;
    const starterRows = Array.isArray(parsed.seedRows) ? parsed.seedRows : preset.starterRows;
    const creatorId = starterRows.length > 0 ? await fetchCurrentUserId(gql) : undefined;
    const normalized = normalizeAppendBlockInput({
      workspaceId,
      docId: parsed.docId,
      type: "data_view",
      viewMode: custom ? "table" : "kanban",
      text: title,
      placement: parsed.placement,
    });
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) throw new Error(`Document '${parsed.docId}' not found`);
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks");
      const context = resolveInsertContext(blocks, normalized);
      const creation = createBlock(normalized, blocks, context.parentBlock.get("sys:flavour"));
      const dbBlock = creation.block;
      blocks.set(creation.blockId, dbBlock);
      context.children.insert(context.insertIndex, [creation.blockId]);
      const cellsMap = dbBlock.get("prop:cells") as Y.Map<any>;

      // Build the complete database in this request-local document. A bad column
      // or a late invalid seed row must not leave a persisted, half-built block.
      const warnings: string[] = [];

      if (!custom) {
        const statusLookup = buildDatabaseColumnLookup(readColumnDefs(dbBlock));
        const statusColumn = findDatabaseColumn("status", statusLookup);
        if (statusColumn?.raw instanceof Y.Map) {
          replaceSelectColumnOptions(statusColumn.raw, preset.statusOptions);
        } else {
          warnings.push("Status column was not found after database creation.");
        }
      }

      const addedColumnIds: string[] = [];
      for (const columnSpec of custom ? parsed.columns! : preset.extraColumns) {
        addedColumnIds.push(addDatabaseColumnToBlock(dbBlock, columnSpec));
      }

      const viewEntries = dbBlock.get("prop:views");
      if (viewEntries instanceof Y.Array) {
        const primaryView = viewEntries.get(0);
        if (primaryView instanceof Y.Map) {
          primaryView.set("name", custom ? title : preset.viewName);
        }
      }

      const rowBlockIds: string[] = [];
      if (creatorId !== undefined) {
        const hasAttachmentSource = databaseAttachmentSourceCheck(blocks);
        for (const rowInput of starterRows) {
          rowBlockIds.push(addDatabaseRowToBlock({
            blocks,
            dbBlock,
            cellsMap,
            databaseBlockId: creation.blockId,
            lookup: buildDatabaseColumnLookup(readColumnDefs(dbBlock)),
            cells: rowInput,
            creatorId,
            hasAttachmentSource,
          }));
        }
      }

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      const finalLookup = buildDatabaseColumnLookup(readColumnDefs(dbBlock));
      const finalViews = readDatabaseViewDefs(dbBlock, finalLookup);
      const columnSummary = finalLookup.columnDefs.map(column => ({
        id: column.id,
        name: column.name || null,
        type: column.type,
        options: column.options,
      }));

      return {
        workspaceId,
        docId: parsed.docId,
        intent: parsed.intent,
        title,
        databaseBlockId: creation.blockId,
        primaryViewId: finalViews[0]?.id || null,
        viewIds: finalViews.map(view => view.id),
        columnIds: finalLookup.columnDefs.map(column => column.id),
        rowBlockIds: getDatabaseRowIds(dbBlock),
        columns: columnSummary,
        views: finalViews,
        warnings: mergeWarnings(warnings),
        lossy: false,
        stats: {
          columnCount: columnSummary.length,
          viewCount: finalViews.length,
          rowCount: getDatabaseRowIds(dbBlock).length,
          addedColumnCount: addedColumnIds.length,
          seededRowCount: rowBlockIds.length,
        },
      };
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "compose_database_from_intent",
    {
      title: "Compose Database From Intent",
      description: "Create a useful AFFiNE database/data-view from declarative intent. Supports task_board and issue_tracker presets (kanban) and intent \"table\": a table view with a Title column plus your own `columns` and optional `seedRows`, all in one call. Columns and seed rows are validated together before a single content write; invalid input leaves the document unchanged.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        intent: DatabaseIntent.describe("Declarative database intent to compose."),
        title: z.string().optional().describe("Optional database title. Defaults to the intent preset title."),
        seedRows: z.array(z.record(z.unknown())).optional().describe("Optional starter rows keyed by column name (`title` for the title column). Each attachment sourceId must belong to an attachment or image block in this document. If omitted, the preset starter rows are used."),
        columns: z.array(z.object({
          name: z.string().trim().min(1),
          type: z.enum(["rich-text", "select", "multi-select", "number", "checkbox", "link", "date", "attachment"]),
          options: z.array(z.string()).optional(),
          width: z.number().optional(),
        })).optional().describe('Required for intent "table": columns to add after the automatic Title column.'),
        placement: z.object({
          parentId: z.string().optional(),
          afterBlockId: z.string().optional(),
          beforeBlockId: z.string().optional(),
          index: z.number().int().min(0).optional(),
        }).optional().describe("Optional insertion target/position"),
      },
    },
    async (parsed: {
      workspaceId?: string;
      docId: string;
      intent: DatabaseIntent;
      title?: string;
      seedRows?: DatabaseIntentSeedRow[];
      columns?: DatabaseIntentColumnSpec[];
      placement?: AppendPlacement;
    }) => text(await composeDatabaseFromIntentCore(parsed)) as any
  );

  // Existing database column, option and view column mutations.
  registerDatabaseMutationTools(server, {
    docId: DocId,
    async mutate(params, edit) {
      const workspaceId = params.workspaceId || defaults.workspaceId;
      if (!workspaceId) throw new Error("workspaceId is required.");
      const ctx = await loadDatabaseDocContext(workspaceId, params.docId, params.databaseBlockId);
      try {
        const result = ctx.doc.transact(() => edit(ctx.dbBlock));
        if (ctx.pendingUpdate.hasChanges) {
          const delta = ctx.pendingUpdate.finish();
          await pushPageDocUpdate(ctx.socket, workspaceId, params.docId, Buffer.from(delta).toString("base64"));
        }
        const payload = { ok: true, blockId: params.databaseBlockId, ...result };
        return { ...text(payload), structuredContent: payload };
      } finally {
        ctx.doc.destroy();
        ctx.socket.disconnect();
      }
    },
  });

  // ADD DATABASE COLUMN
  const addDatabaseColumnHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
    name: string;
    type: string;
    options?: string[];
    width?: number;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);

      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) throw new Error("Document not found");
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));

      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;

      const dbBlock = findBlockById(blocks, parsed.databaseBlockId);
      if (!dbBlock) throw new Error(`Database block '${parsed.databaseBlockId}' not found`);
      if (dbBlock.get("sys:flavour") !== "affine:database") {
        throw new Error("Block is not a database");
      }

      const columns = dbBlock.get("prop:columns");
      if (!(columns instanceof Y.Array)) throw new Error("Database has no columns array");

      const existingDefs = readColumnDefs(dbBlock);
      buildDatabaseColumnLookup(existingDefs);
      if (existingDefs.some(c => c.id === parsed.name)) {
        throw new Error(`Column name '${parsed.name}' matches another column's ID.`);
      }
      if (existingDefs.some(c => c.name.trim().toLowerCase() === parsed.name.toLowerCase())) {
        throw new Error(`Column '${parsed.name}' already exists`);
      }
      if (parsed.type === "title" && existingDefs.some(c => c.type === "title")) {
        throw new Error("Database already has a title column");
      }

      const columnId = generateId();
      columns.push([createDatabaseColumnDefinition({
        id: columnId,
        name: parsed.name,
        type: parsed.type || "rich-text",
        width: parsed.width || 200,
        options: parsed.options,
      })]);

      // Also add the column to all existing views so it's visible
      const views = dbBlock.get("prop:views");
      if (views instanceof Y.Array) {
        const width = parsed.width || 200;
        const plainViewColumn = { id: columnId, hide: false, width };
        for (let viewIndex = 0; viewIndex < views.length; viewIndex += 1) {
          const view = views.get(viewIndex);
          if (view instanceof Y.Map) {
            const viewColumns = view.get("columns");
            if (viewColumns instanceof Y.Array) {
              const viewCol = new Y.Map<any>();
              viewCol.set("id", columnId);
              viewCol.set("hide", false);
              viewCol.set("width", width);
              viewColumns.push([viewCol]);
            } else if (Array.isArray(viewColumns)) {
              view.set("columns", [...viewColumns, plainViewColumn]);
            } else {
              const createdColumns = new Y.Array<any>();
              const viewCol = new Y.Map<any>();
              viewCol.set("id", columnId);
              viewCol.set("hide", false);
              viewCol.set("width", width);
              createdColumns.push([viewCol]);
              view.set("columns", createdColumns);
            }
            if (parsed.type === "title") {
              const header = view.get("header");
              if (header instanceof Y.Map) {
                header.set("titleColumn", columnId);
              } else {
                view.set("header", {
                  ...(header && typeof header === "object" ? header : {}),
                  titleColumn: columnId,
                });
              }
            }
            continue;
          }

          if (view && typeof view === "object") {
            const plainView = view as Record<string, any>;
            const plainColumns = databaseArrayValues(plainView.columns).map(entry =>
              entry instanceof Y.Map ? entry.toJSON() : entry
            );
            const header = plainView.header instanceof Y.Map
              ? plainView.header.toJSON()
              : plainView.header && typeof plainView.header === "object"
                ? plainView.header
                : {};
            const updatedView = {
              ...plainView,
              columns: [...plainColumns, plainViewColumn],
              ...(parsed.type === "title"
                ? { header: { ...header, titleColumn: columnId } }
                : {}),
            };
            views.delete(viewIndex, 1);
            views.insert(viewIndex, [updatedView]);
          }
        }
      }

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      return text({
        added: true,
        columnId,
        name: parsed.name,
        type: parsed.type || "rich-text",
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "add_database_column",
    {
      title: "Add Database Column",
      description: "Add a column to an existing AFFiNE database block. Supports title, rich-text, select, multi-select, number, checkbox, link, and date types. A title addition is rejected when the current database snapshot already has a title column.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        name: z.string().trim().min(1).describe("Column display name"),
        type: z.enum(DATABASE_COLUMN_TYPE_VALUES).default("rich-text").describe("Column type, including attachment"),
        options: z.array(z.string()).optional().describe("Predefined options for select/multi-select columns"),
        width: z.number().optional().describe("Column width in pixels (default 200)"),
      },
    },
    addDatabaseColumnHandler as any
  );

  // ADD DATABASE VIEW (mosi local patch, 2026-11-07: upstream lacks view creation for existing databases)
  const addDatabaseViewHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    databaseBlockId: string;
    name?: string;
    mode: string;
    groupBy?: string;
  }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);

      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, parsed.docId);
      if (!snapshot.missing) throw new Error("Document not found");
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));

      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;

      const dbBlock = findBlockById(blocks, parsed.databaseBlockId);
      if (!dbBlock) throw new Error(`Database block '${parsed.databaseBlockId}' not found`);
      if (dbBlock.get("sys:flavour") !== "affine:database") {
        throw new Error("Block is not a database");
      }

      const mode = parsed.mode === "kanban" ? "kanban" : "table";
      const views = dbBlock.get("prop:views");
      if (!(views instanceof Y.Array)) throw new Error("Database has no views array");

      const existingNames: string[] = [];
      for (let i = 0; i < views.length; i += 1) {
        const v = views.get(i);
        const n = v instanceof Y.Map ? v.get("name") : v?.name;
        if (n) existingNames.push(String(n));
      }
      const viewName = (parsed.name || "").trim() || (mode === "kanban" ? "Kanban View" : "Table View");
      if (existingNames.includes(viewName)) {
        throw new Error(`View '${viewName}' already exists`);
      }

      const columnDefs = readColumnDefs(dbBlock);
      const columnLookup = buildDatabaseColumnLookup(columnDefs);
      // Align with native AFFiNE behavior: preset databases carry a title column
      // definition, while manually created databases (append_block) have none —
      // native views on those use { titleColumn: null, iconColumn: null }.
      const titleCol = columnDefs.find(c => c.type === "title");
      const storedColumns = dbBlock.get("prop:columns");
      if (columnDefs.length === 0 && !(
        mode === "table" && storedColumns instanceof Y.Array && storedColumns.length === 0
      )) {
        throw new Error("Database has no columns");
      }

      let groupBy: Record<string, unknown> | null = null;
      let groupProperties: unknown[] | null = null;
      if (mode === "kanban") {
        const colName = (parsed.groupBy || "").trim();
        if (!colName) throw new Error("Kanban view requires groupBy (a select/multi-select column name or ID)");
        const target = findDatabaseColumn(colName, columnLookup);
        if (!target) throw new Error(`Column '${colName}' not found`);
        if (target.type !== "select" && target.type !== "multi-select") {
          throw new Error(`Column '${colName}' is type '${target.type}'; kanban groupBy needs select/multi-select`);
        }
        groupBy = { columnId: target.id, name: target.type, type: "groupBy" };
        groupProperties = [];
      }

      const viewColumns = new Y.Array<any>();
      for (const c of columnDefs) {
        const rawWidth = c.raw instanceof Y.Map ? c.raw.get("width") : (c.raw as any)?.width;
        const width = typeof rawWidth === "number" && rawWidth > 0 ? rawWidth : 200;
        const vc = new Y.Map<any>();
        vc.set("id", c.id);
        vc.set("hide", false);
        vc.set("width", width);
        viewColumns.push([vc]);
      }

      const view = new Y.Map<any>();
      const viewId = generateId();
      view.set("id", viewId);
      view.set("name", viewName);
      view.set("mode", mode);
      view.set("columns", viewColumns);
      view.set("filter", { type: "group", op: "and", conditions: [] });
      view.set("groupBy", groupBy);
      if (groupProperties) view.set("groupProperties", groupProperties);
      view.set("sort", null);
      view.set("header", titleCol ? { titleColumn: titleCol.id, iconColumn: "type" } : { titleColumn: null, iconColumn: null });

      views.push([view]);

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(socket, workspaceId, parsed.docId, Buffer.from(delta).toString("base64"));

      return text({
        added: true,
        viewId,
        name: viewName,
        mode,
        groupBy: mode === "kanban" ? (parsed.groupBy || "").trim() || null : null,
        totalViews: views.length,
      });
    } finally {
      socket.disconnect();
    }
  };
  server.registerTool(
    "add_database_view",
    {
      title: "Add Database View",
      description: "Add a new view (table or kanban) to an existing AFFiNE database block. Kanban mode requires groupBy: a select/multi-select column ID or unambiguous name to group cards by. Duplicate view names are rejected.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID containing the database"),
        databaseBlockId: z.string().min(1).describe("Block ID of the affine:database block"),
        name: z.string().optional().describe("View display name. Defaults to 'Table View' / 'Kanban View'"),
        mode: z.enum(["table", "kanban"]).default("table").describe("View mode"),
        groupBy: z.string().optional().describe("Kanban only: column ID or unambiguous name to group cards by (must be select/multi-select)"),
      },
    },
    addDatabaseViewHandler as any
  );

  type SurfaceElementType = "shape" | "connector" | "text" | "group";

  type SurfaceElementFields = {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    shapeType?: "rect" | "ellipse" | "diamond" | "triangle";
    radius?: number;
    filled?: boolean;
    fillColor?: string;
    strokeColor?: string;
    strokeWidth?: number;
    strokeStyle?: "solid" | "dash" | "none";
    text?: string;
    color?: string;
    fontSize?: number;
    fontWeight?: string;
    sourceId?: string;
    targetId?: string;
    sourcePosition?: [number, number];
    targetPosition?: [number, number];
    mode?: number;
    frontEndpointStyle?: string;
    rearEndpointStyle?: string;
    stroke?: string;
    label?: string;
    children?: string[];
    title?: string;
    index?: string;
  };

  type AddSurfaceElementInput = SurfaceElementFields & {
    workspaceId?: string;
    docId: string;
    type: SurfaceElementType;
  };

  type UpdateSurfaceElementInput = SurfaceElementFields & {
    workspaceId?: string;
    docId: string;
    elementId: string;
  };

  type DeleteSurfaceElementInput = {
    workspaceId?: string;
    docId: string;
    elementId: string;
    pruneConnectors?: boolean;
  };

  type ListSurfaceElementsInput = {
    workspaceId?: string;
    docId: string;
    type?: SurfaceElementType;
    elementId?: string;
    compact?: boolean;
  };

  type GetEdgelessCanvasInput = {
    workspaceId?: string;
    docId: string;
    compact?: boolean;
  };

  function resolveSurfaceNewlines(s: string): string {
    return s.replace(/\\n/g, "\n");
  }

  function getSurfaceElementsValueMap(
    blocks: Y.Map<any>,
    options: { create: boolean }
  ): { surfaceId: string; value: Y.Map<any> } | null {
    let surfaceId = findBlockIdByFlavour(blocks, "affine:surface");
    if (!surfaceId) {
      if (!options.create) return null;
      surfaceId = ensureSurfaceBlock(blocks);
    }
    const surface = blocks.get(surfaceId) as Y.Map<any>;
    let elements = surface.get("prop:elements") as Y.Map<any> | undefined;
    if (!(elements instanceof Y.Map)) {
      if (!options.create) return null;
      elements = new Y.Map<any>();
      elements.set("type", "$blocksuite:internal:native$");
      elements.set("value", new Y.Map<any>());
      surface.set("prop:elements", elements);
    }
    let value = elements.get("value") as Y.Map<any> | undefined;
    if (!(value instanceof Y.Map)) {
      if (!options.create) return null;
      value = new Y.Map<any>();
      elements.set("value", value);
    }
    return { surfaceId, value };
  }

  function serializeSurfaceElement(elementId: string, el: Y.Map<any>): Record<string, any> {
    const out: Record<string, any> = { id: elementId };
    for (const [k, v] of el.entries()) {
      if (v instanceof Y.Text) {
        out[k] = v.toString();
      } else if (v instanceof Y.Map) {
        out[k] = v.toJSON();
      } else if (v instanceof Y.Array) {
        out[k] = v.toArray();
      } else {
        out[k] = v;
      }
    }
    const xywh = parseXywhString(out.xywh);
    if (xywh) out.bounds = xywh;
    return out;
  }

  function buildShapeElementData(
    elementId: string,
    seed: number,
    index: string,
    input: SurfaceElementFields
  ): Record<string, any> {
    const x = input.x ?? 0;
    const y = input.y ?? 0;
    const w = input.width ?? 100;
    const h = input.height ?? 100;
    const data: Record<string, any> = {
      type: "shape",
      id: elementId,
      index,
      seed,
      xywh: formatXywhString(x, y, w, h),
      rotate: 0,
      shapeType: input.shapeType ?? "rect",
      shapeStyle: "General",
      radius: input.radius ?? 0,
      filled: input.filled ?? true,
      fillColor: input.fillColor ?? "--affine-palette-shape-yellow",
      strokeWidth: input.strokeWidth ?? 2,
      strokeColor: input.strokeColor ?? "--affine-palette-line-yellow",
      strokeStyle: input.strokeStyle ?? "solid",
      roughness: 1.4,
      // Fixed #000000 matches BlockSuite's shape tool: shape fills don't
      // theme-adapt, so label color stays pinned too. Override for dark fills.
      color: input.color ?? "#000000",
      fontFamily: "blocksuite:surface:Inter",
      fontSize: input.fontSize ?? 20,
      fontStyle: "normal",
      fontWeight: input.fontWeight ?? "600",
      textAlign: "center",
      textHorizontalAlign: "center",
      textVerticalAlign: "center",
      textResizing: 1,
      maxWidth: false,
      padding: [10, 20],
      shadow: null,
    };
    if (input.text) {
      const yText = new Y.Text();
      yText.insert(0, resolveSurfaceNewlines(input.text));
      data.text = yText;
    }
    return data;
  }

  function resolveConnectorEndpointBoundAsBound(
    surfaceValueMap: Y.Map<any> | undefined,
    blocks: Y.Map<any>,
    endpointId: string | undefined
  ): Bound | null {
    if (!endpointId) return null;
    const surfaceEl = surfaceValueMap?.get(endpointId);
    if (surfaceEl instanceof Y.Map) {
      const xywh = parseXywhString(surfaceEl.get("xywh"));
      if (xywh) return { x: xywh.x, y: xywh.y, w: xywh.width, h: xywh.height };
    }
    const block = blocks.get(endpointId);
    if (block instanceof Y.Map) {
      const xywh = parseXywhString(block.get("prop:xywh"));
      if (xywh) return { x: xywh.x, y: xywh.y, w: xywh.width, h: xywh.height };
    }
    return null;
  }

  function resolveChildBound(
    surfaceValueMap: Y.Map<any> | undefined,
    blocks: Y.Map<any>,
    id: string
  ): { kind: "surface" | "block" | "missing"; bound: Bound | null } {
    const surfaceEl = surfaceValueMap?.get(id);
    if (surfaceEl instanceof Y.Map) {
      const bound = resolveConnectorEndpointBoundAsBound(surfaceValueMap, blocks, id);
      return {
        kind: "surface",
        bound: bound ?? (surfaceValueMap && surfaceEl.get("type") === "group" ? resolveUnpositionedGroupBound(surfaceValueMap, blocks, id) : null),
      };
    }
    const block = blocks.get(id);
    if (block instanceof Y.Map && groupChildBlockFlavours.has(block.get("sys:flavour"))) {
      const xywh = parseXywhString(block.get("prop:xywh"));
      return {
        kind: "block",
        bound: xywh ? { x: xywh.x, y: xywh.y, w: xywh.width, h: xywh.height } : null,
      };
    }
    return { kind: "missing", bound: null };
  }

  /** Native groups without their own xywh take their bounds from their members. */
  function resolveUnpositionedGroupBound(
    surfaceValueMap: Y.Map<any>,
    blocks: Y.Map<any>,
    id: string,
  ): Bound | null {
    const pending = [id];
    const visited = new Set<string>();
    const bounds: Bound[] = [];
    while (pending.length > 0) {
      const childId = pending.pop()!;
      if (visited.has(childId)) continue;
      visited.add(childId);
      const child = surfaceValueMap.get(childId);
      const members = child instanceof Y.Map && child.get("type") === "group" ? child.get("children") : null;
      if (members instanceof Y.Map && members.size > 0) {
        for (const memberId of members.keys()) pending.push(memberId);
      } else {
        const bound = resolveConnectorEndpointBoundAsBound(surfaceValueMap, blocks, childId);
        if (bound) bounds.push(bound);
      }
    }
    return encloseBounds(bounds, { padding: 0, titleBand: 0 });
  }

  function buildConnectorElementData(
    elementId: string,
    seed: number,
    index: string,
    input: SurfaceElementFields
  ): Record<string, any> {
    const source: Record<string, any> = {};
    if (input.sourceId) {
      source.id = input.sourceId;
      if (input.sourcePosition) source.position = input.sourcePosition;
    } else if (input.sourcePosition) {
      source.position = input.sourcePosition;
    }
    const target: Record<string, any> = {};
    if (input.targetId) {
      target.id = input.targetId;
      if (input.targetPosition) target.position = input.targetPosition;
    } else if (input.targetPosition) {
      target.position = input.targetPosition;
    }
    const data: Record<string, any> = {
      type: "connector",
      id: elementId,
      index,
      seed,
      mode: input.mode ?? 2,
      // Theme-adaptive token so connectors stay legible in dark mode.
      stroke: input.stroke ?? "--affine-text-primary-color",
      strokeWidth: input.strokeWidth ?? 2,
      strokeStyle: input.strokeStyle ?? "solid",
      roughness: 1.4,
      frontEndpointStyle: input.frontEndpointStyle ?? "None",
      rearEndpointStyle: input.rearEndpointStyle ?? "Arrow",
      source,
      target,
      labelDisplay: true,
      labelOffset: { distance: 0.5, anchor: "center" },
      labelStyle: {
        color: "--affine-text-primary-color",
        fontFamily: "blocksuite:surface:Inter",
        fontSize: 16,
        fontStyle: "normal",
        fontWeight: "400",
        textAlign: "center",
      },
      labelConstraints: { hasMaxWidth: true, maxWidth: 280 },
    };
    const label = input.label ?? input.text;
    if (label) data.text = new Y.Text(resolveSurfaceNewlines(label));
    return data;
  }

  function buildTextElementData(
    elementId: string,
    seed: number,
    index: string,
    input: SurfaceElementFields
  ): Record<string, any> {
    const x = input.x ?? 0;
    const y = input.y ?? 0;
    const w = input.width ?? 200;
    const h = input.height ?? 30;
    const yText = new Y.Text();
    if (input.text) yText.insert(0, resolveSurfaceNewlines(input.text));
    return {
      type: "text",
      id: elementId,
      index,
      seed,
      xywh: formatXywhString(x, y, w, h),
      rotate: 0,
      text: yText,
      color: input.color ?? "--affine-text-primary-color",
      fontFamily: "blocksuite:surface:Inter",
      fontSize: input.fontSize ?? 16,
      fontStyle: "normal",
      fontWeight: input.fontWeight ?? "400",
      textAlign: "center",
      hasMaxWidth: false,
    };
  }

  function buildGroupElementData(
    elementId: string,
    seed: number,
    index: string,
    input: SurfaceElementFields
  ): Record<string, any> {
    const childMap = new Y.Map<boolean>();
    for (const childId of input.children ?? []) {
      childMap.set(childId, true);
    }
    const yTitle = new Y.Text();
    if (input.title) yTitle.insert(0, input.title);
    return {
      type: "group",
      id: elementId,
      index,
      seed,
      children: childMap,
      title: yTitle,
    };
  }

  function nextSurfaceElementIndex(valueMap: Y.Map<any>): string {
    const blocks = valueMap.doc?.getMap("blocks");
    if (blocks?.size) return nextCanvasBlockIndex(blocks);
    let maxIndex: string | null = null;
    for (const [, el] of valueMap.entries()) {
      if (!(el instanceof Y.Map)) continue;
      const idx = el.get("index");
      if (typeof idx !== "string") continue;
      if (maxIndex === null || idx > maxIndex) maxIndex = idx;
    }
    return generateKeyBetween(maxIndex, null);
  }

  function buildSurfaceElementData(
    type: SurfaceElementType,
    index: string,
    input: SurfaceElementFields
  ): { elementId: string; data: Record<string, any> } {
    if (type === "shape" || type === "text") assertCanvasGeometry(input);
    assertNativeSurfaceStyle(type, input);
    const elementId = generateId();
    const seed = secureRandomInt31();
    switch (type) {
      case "shape":
        return { elementId, data: buildShapeElementData(elementId, seed, index, input) };
      case "connector":
        return { elementId, data: buildConnectorElementData(elementId, seed, index, input) };
      case "text":
        return { elementId, data: buildTextElementData(elementId, seed, index, input) };
      case "group":
        return { elementId, data: buildGroupElementData(elementId, seed, index, input) };
    }
  }

  function writeSurfaceElement(
    valueMap: Y.Map<any>,
    elementId: string,
    data: Record<string, any>
  ): void {
    const el = new Y.Map<any>();
    for (const [k, v] of Object.entries(data)) {
      el.set(k, v);
    }
    valueMap.set(elementId, el);
  }

  /** Builds one element in the open surface map; shared by the single and batch add tools. */
  function addSurfaceElementTo(
    ctx: { value: Y.Map<any> },
    blocks: Y.Map<any>,
    params: SurfaceElementFields & { type: SurfaceElementType }
  ) {
    if (params.index !== undefined && !isValidSurfaceIndex(params.index)) {
      throw new Error("index must be a valid BlockSuite fractional-index key.");
    }
    if (params.type === "connector") {
      // AFFiNE v0.27.4 connector.ts Connection requires an ID or position;
      // an empty endpoint is not the native free-endpoint representation.
      if (!params.sourceId && params.sourcePosition === undefined) {
        throw new Error("Connector source requires sourceId or sourcePosition.");
      }
      if (!params.targetId && params.targetPosition === undefined) {
        throw new Error("Connector target requires targetId or targetPosition.");
      }
      assertConnectorEndpointsExist(ctx.value, blocks, params);
    }
    if (params.type === "group") {
      assertGroupChildrenExist(ctx.value, blocks, params.children);
    }
    const index = params.index ?? nextSurfaceElementIndex(ctx.value);

    // Mirror updateSurfaceElementHandler: report inapplicable gated fields
    // in `ignored` instead of silently dropping them at the per-type builder.
    const ignored: string[] = [];
    for (const [field, applicable] of Object.entries(FIELD_APPLICABILITY)) {
      if (params[field as keyof SurfaceElementFields] === undefined) continue;
      if (!applicable.includes(params.type)) ignored.push(field);
    }

    const { elementId, data } = buildSurfaceElementData(params.type, index, params);
    if (params.type === "connector") {
      const srcBounds = resolveConnectorEndpointBoundAsBound(ctx.value, blocks, params.sourceId);
      const tgtBounds = resolveConnectorEndpointBoundAsBound(ctx.value, blocks, params.targetId);

      // Auto-snap to the four tangent-carrying sides when the caller only
      // supplied ids — the renderer needs tangents to draw arrow heads.
      if (srcBounds && tgtBounds && !params.sourcePosition && !params.targetPosition) {
        const natural = pickConnectorSides(srcBounds, tgtBounds);
        data.source = { ...(data.source as any), position: SIDE_TO_NORMALIZED_POSITION[natural.from] };
        data.target = { ...(data.target as any), position: SIDE_TO_NORMALIZED_POSITION[natural.to] };
      }

      const label = params.label ?? params.text;
      if (label) {
        const midpoint = connectorLabelAnchor(ctx.value, blocks, data.source, data.target);
        data.labelXYWH = estimateConnectorLabelXYWH(resolveSurfaceNewlines(label), 16, midpoint, 280);
      }
    }
    writeSurfaceElement(ctx.value, elementId, data);
    return { elementId, type: params.type, ignored };
  }

  const listSurfaceElementsHandler = async (params: ListSurfaceElementsInput) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        return text({
          docId: params.docId,
          exists: false,
          surfaceBlockId: null,
          count: 0,
          elements: [],
        });
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const ctx = getSurfaceElementsValueMap(blocks, { create: false });
      if (!ctx) {
        return text({
          docId: params.docId,
          exists: true,
          surfaceBlockId: null,
          count: 0,
          elements: [],
        });
      }
      const elements: Record<string, any>[] = [];
      for (const [id, value] of ctx.value.entries()) {
        const entryId = String(id);
        if (params.elementId && entryId !== params.elementId) continue;
        if (!(value instanceof Y.Map)) continue;
        const serialized = serializeSurfaceElement(entryId, value);
        if (params.type && serialized.type !== params.type) continue;
        elements.push(serialized);
      }
      const sorted = sortByFractionalIndex(elements);
      return text({
        docId: params.docId,
        exists: true,
        surfaceBlockId: ctx.surfaceId,
        count: sorted.length,
        elements: params.compact ? sorted.map(compactSurfaceElement) : sorted,
      });
    } finally {
      socket.disconnect();
    }
  };

  // Also parsed by scripts/verify-surface-element-gating.mjs — adding a styling
  // field to surfaceElementFieldSchemas without a row here fails that gate.
  // Per-type rows mirror blocksuite's @field decorators (toeverything/blocksuite@5cb5cb6
  // packages/affine/model/src/elements/{connector,shape}.ts).
  const FIELD_APPLICABILITY: Readonly<Record<string, ReadonlyArray<SurfaceElementType>>> = {
    shapeType:          ["shape"],
    radius:             ["shape"],
    filled:             ["shape"],
    fillColor:          ["shape"],
    strokeColor:        ["shape"],                  // connectors use top-level `stroke`
    strokeWidth:        ["shape", "connector"],
    strokeStyle:        ["shape", "connector"],
    color:              ["shape", "text"],          // connectors use labelStyle.*
    fontSize:           ["shape", "text"],
    fontWeight:         ["shape", "text"],
    stroke:             ["connector"],
    mode:               ["connector"],
    frontEndpointStyle: ["connector"],
    rearEndpointStyle:  ["connector"],
  };

  function assertCanvasGeometry({ x, y, width, height }: Pick<SurfaceElementFields, "x" | "y" | "width" | "height">): void {
    for (const [field, value] of Object.entries({ x, y })) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`Canvas ${field} must be finite.`);
      }
    }
    for (const [field, value] of Object.entries({ width, height })) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
        throw new Error(`Canvas ${field} must be finite and positive.`);
      }
    }
  }

  function canvasBoundsBeforeEdit(
    element: Y.Map<any>, field: string, geometry: Pick<SurfaceElementFields, "x" | "y" | "width" | "height">,
    fallback: NonNullable<ReturnType<typeof parseXywhString>>,
  ) {
    const bounds = parseXywhString(element.get(field));
    if (bounds) return bounds;
    if (element.has(field) && [geometry.x, geometry.y, geometry.width, geometry.height].some(value => value === undefined)) {
      throw new RangeError("Stored canvas bounds are invalid. Provide x, y, width and height to replace them.");
    }
    return fallback;
  }

  function assertNativeSurfaceStyle(type: unknown, style: SurfaceElementFields): void {
    if ((type === "shape" || type === "text") && style.fontSize !== undefined &&
        (!Number.isFinite(style.fontSize) || style.fontSize <= 0)) {
      throw new RangeError("Canvas fontSize must be finite and positive.");
    }
    if ((type === "shape" || type === "connector") && style.strokeWidth !== undefined &&
        (!Number.isFinite(style.strokeWidth) || style.strokeWidth < 0)) {
      throw new RangeError("Canvas strokeWidth must be finite and non-negative.");
    }
    if (type === "shape" && style.radius !== undefined && (!Number.isFinite(style.radius) || style.radius < 0)) {
      throw new RangeError("Canvas radius must be finite and non-negative.");
    }
    if (type === "connector" && style.mode !== undefined && ![0, 1, 2].includes(style.mode)) {
      throw new RangeError("Canvas connector mode must be 0, 1 or 2.");
    }
  }

  function assertConnectorEndpointsExist(
    valueMap: Y.Map<any>,
    blocks: Y.Map<any>,
    params: Pick<SurfaceElementFields, "sourceId" | "targetId" | "sourcePosition" | "targetPosition">
  ): void {
    for (const field of ["sourceId", "targetId"] as const) {
      const id = params[field];
      if (id && !(valueMap.get(id) instanceof Y.Map) && !(blocks.get(id) instanceof Y.Map)) {
        throw new Error(`Connector ${field} '${id}' was not found in the surface or document blocks.`);
      }
    }
    for (const end of ["source", "target"] as const) {
      const position = params[`${end}Position`];
      if (position?.some(value => !Number.isFinite(value))) {
        throw new Error(`Connector ${end}Position must use finite coordinates.`);
      }
      if (params[`${end}Id`] && position?.some(value => value < 0 || value > 1)) {
        throw new Error(`Connector ${end}Position must be within [0, 1] for a bound endpoint.`);
      }
    }
  }

  type SurfaceConnectorEndpoint = { id?: string; position?: [number, number] };

  function readConnectorEndpoint(raw: any): SurfaceConnectorEndpoint {
    const id = raw instanceof Y.Map ? raw.get("id") : raw?.id;
    const stored = raw instanceof Y.Map ? raw.get("position") : raw?.position;
    const position = stored instanceof Y.Array ? stored.toArray() : stored;
    return {
      ...(typeof id === "string" && id ? { id } : {}),
      ...(Array.isArray(position) && position.length === 2 && position.every(Number.isFinite)
        ? { position: [position[0], position[1]] as [number, number] } : {}),
    };
  }

  function mergeConnectorEndpoint(
    previous: SurfaceConnectorEndpoint, id: string | undefined, position: [number, number] | undefined,
  ): SurfaceConnectorEndpoint {
    const nextId = id === undefined ? previous.id : id;
    const nextPosition = position ?? (nextId && previous.id ? previous.position : undefined);
    return { ...(nextId ? { id: nextId } : {}), ...(nextPosition ? { position: nextPosition } : {}) };
  }

  function connectorLabelAnchor(
    values: Y.Map<any>, blocks: Y.Map<any>, source: SurfaceConnectorEndpoint, target: SurfaceConnectorEndpoint, distance = 0.5,
  ) {
    const locate = ({ id, position }: SurfaceConnectorEndpoint) => {
      if (!id) return position ? { x: position[0], y: position[1] } : null;
      const bounds = resolveChildBound(values, blocks, id).bound;
      if (!bounds) return null;
      const [x, y] = position ?? [0.5, 0.5];
      return { x: bounds.x + bounds.w * x, y: bounds.y + bounds.h * y };
    };
    const left = locate(source), right = locate(target);
    return left && right ? {
      x: (1 - distance) * left.x + distance * right.x,
      y: (1 - distance) * left.y + distance * right.y,
    } : left ?? right;
  }

  function connectorLabelDistance(element: Y.Map<any>): number {
    const offset = element.get("labelOffset");
    const distance = offset instanceof Y.Map ? offset.get("distance") : offset?.distance;
    return typeof distance === "number" && Number.isFinite(distance) ? Math.max(0, Math.min(1, distance)) : 0.5;
  }

  function refreshConnectorLabel(
    values: Y.Map<any>, blocks: Y.Map<any>, element: Y.Map<any>,
    before: ReturnType<typeof connectorLabelAnchor>, editedText: boolean,
  ): boolean {
    const label = asBlockText(element.get("text"));
    const stored = element.get("labelXYWH");
    if (!label) {
      if (!editedText || !element.has("labelXYWH")) return false;
      element.delete("labelXYWH");
      return true;
    }
    const after = connectorLabelAnchor(values, blocks,
      readConnectorEndpoint(element.get("source")), readConnectorEndpoint(element.get("target")), connectorLabelDistance(element));
    const prior = Array.isArray(stored) && stored.length === 4 && stored.every(Number.isFinite) && stored[2] > 0 && stored[3] > 0
      ? stored as [number, number, number, number] : null;
    if (!prior && !after) return false;
    const offsetX = before && after ? after.x - before.x : 0;
    const offsetY = before && after ? after.y - before.y : 0;
    const priorCenter = prior ? { x: prior[0] + prior[2] / 2 + offsetX, y: prior[1] + prior[3] / 2 + offsetY } : after;
    const next = prior && !editedText
      ? [prior[0] + offsetX, prior[1] + offsetY, prior[2], prior[3]]
      : estimateConnectorLabelXYWH(label, 16, priorCenter, 280);
    if (!next.every(Number.isFinite)) throw new RangeError("Canvas connector label bounds must be finite.");
    if (isDeepStrictEqual(next, stored)) return false;
    element.set("labelXYWH", next);
    return true;
  }

  // AFFiNE v0.27.4 model/src/blocks/* and model/src/utils/helper.ts:
  // native GfxCompatible blocks, including defineEmbedModel subclasses.
  const groupChildBlockFlavours = new Set([
    "affine:note", "affine:frame", "affine:edgeless-text", "affine:image",
    "affine:attachment", "affine:bookmark", "affine:latex",
    "affine:embed-figma", "affine:embed-github", "affine:embed-html", "affine:embed-iframe",
    "affine:embed-linked-doc", "affine:embed-loom", "affine:embed-synced-doc", "affine:embed-youtube",
  ]);

  function assertGroupChildrenExist(
    valueMap: Y.Map<any>,
    blocks: Y.Map<any>,
    children: string[] | undefined,
    groupId?: string,
  ): void {
    const mindmapNodes = new Set<string>();
    if (children?.length) {
      for (const value of valueMap.values()) {
        if (!(value instanceof Y.Map) || value.get("type") !== "mindmap") continue;
        const nodes = value.get("children");
        if (nodes instanceof Y.Map) {
          for (const id of nodes.keys()) mindmapNodes.add(id);
        }
      }
    }
    for (const childId of children ?? []) {
      if (childId === groupId) throw new Error("A group cannot contain itself.");
      if (mindmapNodes.has(childId)) {
        throw new Error(`Group child '${childId}' is owned by a mindmap; group the mindmap itself instead.`);
      }
      if (valueMap.get(childId) instanceof Y.Map) continue;
      const block = blocks.get(childId);
      if (!(block instanceof Y.Map) || !groupChildBlockFlavours.has(block.get("sys:flavour"))) {
        throw new Error(`Group child '${childId}' was not found or is not an eligible canvas block.`);
      }
    }
    if (groupId !== undefined && canvasChildrenReachOwner(valueMap, blocks, children ?? [], groupId)) {
      throw new Error("Group children would create a cycle.");
    }
  }

  // Mirrors BlockSuite's canSafeAddToContainer for frame and group memberships.
  function canvasChildrenReachOwner(
    valueMap: Y.Map<any> | undefined,
    blocks: Y.Map<any>,
    childIds: string[],
    ownerId: string,
  ): boolean {
    const pending = [...childIds];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (id === ownerId) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      const element = valueMap?.get(id);
      if (element instanceof Y.Map) {
        const members = element.get("children");
        if (members instanceof Y.Map) pending.push(...members.keys());
      } else {
        const block = blocks.get(id);
        if (!(block instanceof Y.Map)) continue;
        pending.push(...childIdsFrom(block.get("sys:children")));
        const members = block.get("prop:childElementIds");
        if (members instanceof Y.Map) pending.push(...members.keys());
        else if (members && (
          Object.getPrototypeOf(members) === Object.prototype || Object.getPrototypeOf(members) === null
        )) pending.push(...Object.keys(members));
      }
    }
    return false;
  }

  /** Applies one partial update to an element of the open surface map; shared by the single and batch update tools. */
  function updateSurfaceElementIn(valueMap: Y.Map<any>, blocks: Y.Map<any>, params: SurfaceElementFields & { elementId: string }) {
    const el = valueMap.get(params.elementId);
    if (!(el instanceof Y.Map)) {
      throw new Error(`Surface element '${params.elementId}' not found.`);
    }

    const elementType = el.get("type");
    assertNativeSurfaceStyle(elementType, params);
    if (params.index !== undefined && !isValidSurfaceIndex(params.index)) {
      throw new Error("index must be a valid BlockSuite fractional-index key.");
    }
    if (elementType === "connector") {
      if (params.sourceId === "" && params.sourcePosition === undefined) {
        throw new Error("Connector source requires sourceId or sourcePosition.");
      }
      if (params.targetId === "" && params.targetPosition === undefined) {
        throw new Error("Connector target requires targetId or targetPosition.");
      }
    }
    const previousEndpoints = {
      source: readConnectorEndpoint(el.get("source")),
      target: readConnectorEndpoint(el.get("target")),
    };
    const sourceChanged = params.sourceId !== undefined || params.sourcePosition !== undefined;
    const targetChanged = params.targetId !== undefined || params.targetPosition !== undefined;
    const nextSource = sourceChanged
      ? mergeConnectorEndpoint(previousEndpoints.source, params.sourceId, params.sourcePosition) : previousEndpoints.source;
    const nextTarget = targetChanged
      ? mergeConnectorEndpoint(previousEndpoints.target, params.targetId, params.targetPosition) : previousEndpoints.target;
    if (elementType === "connector") {
      assertConnectorEndpointsExist(valueMap, blocks, {
        ...(sourceChanged ? { sourceId: nextSource.id, sourcePosition: nextSource.position } : {}),
        ...(targetChanged ? { targetId: nextTarget.id, targetPosition: nextTarget.position } : {}),
      });
    }
    if (elementType === "group") {
      assertGroupChildrenExist(valueMap, blocks, params.children, params.elementId);
    }
    const changed: string[] = [];
    const ignored: string[] = [];

    const geomProvided =
      params.x !== undefined ||
      params.y !== undefined ||
      params.width !== undefined ||
      params.height !== undefined;
    if (geomProvided) {
      if (elementType === "shape" || elementType === "text") {
        assertCanvasGeometry(params);
        const current = canvasBoundsBeforeEdit(el, "xywh", params, { x: 0, y: 0, width: 100, height: 100 });
        const nx = params.x ?? current.x;
        const ny = params.y ?? current.y;
        const nw = params.width ?? current.width;
        const nh = params.height ?? current.height;
        el.set("xywh", formatXywhString(nx, ny, nw, nh));
        changed.push("xywh");
      } else {
        if (params.x !== undefined) ignored.push("x");
        if (params.y !== undefined) ignored.push("y");
        if (params.width !== undefined) ignored.push("width");
        if (params.height !== undefined) ignored.push("height");
      }
    }

    const setYText = (key: string, value: string) => {
      const yText = new Y.Text();
      yText.insert(0, resolveSurfaceNewlines(value));
      el.set(key, yText);
      changed.push(key);
    };

    if (params.text !== undefined && elementType !== "connector") {
      if (elementType === "shape" || elementType === "text") setYText("text", params.text);
      else ignored.push("text");
    }
    if (elementType === "connector") {
      const label = params.label ?? params.text;
      if (label !== undefined) setYText("text", label);
    } else if (params.label !== undefined) {
      ignored.push("label");
    }
    if (params.title !== undefined) {
      if (elementType === "group") {
        setYText("title", params.title);
      } else {
        ignored.push("title");
      }
    }

    for (const [field, applicable] of Object.entries(FIELD_APPLICABILITY)) {
      const key = field as keyof SurfaceElementFields;
      if (params[key] === undefined) continue;
      if (applicable.includes(elementType as SurfaceElementType)) {
        el.set(field, params[key]);
        changed.push(field);
      } else {
        ignored.push(field);
      }
    }

    if (params.index !== undefined) {
      el.set("index", params.index);
      changed.push("index");
    }

    if (sourceChanged) {
      if (elementType === "connector") {
        el.set("source", nextSource);
        changed.push("source");
      } else {
        if (params.sourceId !== undefined) ignored.push("sourceId");
        if (params.sourcePosition !== undefined) ignored.push("sourcePosition");
      }
    }
    if (targetChanged) {
      if (elementType === "connector") {
        el.set("target", nextTarget);
        changed.push("target");
      } else {
        if (params.targetId !== undefined) ignored.push("targetId");
        if (params.targetPosition !== undefined) ignored.push("targetPosition");
      }
    }
    if (params.children !== undefined) {
      if (elementType === "group") {
        const childMap = new Y.Map<boolean>();
        for (const childId of params.children) childMap.set(childId, true);
        el.set("children", childMap);
        changed.push("children");
      } else {
        ignored.push("children");
      }
    }

    return { elementId: params.elementId, type: typeof elementType === "string" ? elementType : null, changed, ignored };
  }

  /**
   * Loads a document's surface, runs `edit`, and pushes one delta only if it reports a change.
   * Atomic: `edit` throwing means nothing is pushed.
   */
  async function editSurface<T>(
    params: { workspaceId?: string; docId: string },
    create: boolean,
    edit: (ctx: { surfaceId: string; value: Y.Map<any> }, blocks: Y.Map<any>) => { changed: boolean; result: T },
    missingSurfaceMessage = "Document has no surface elements."
  ): Promise<T & { surfaceBlockId: string }> {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing && !create) throw new Error(`Document '${params.docId}' not found or has no content.`);
      if (snapshot.missing) Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const ctx = getSurfaceElementsValueMap(blocks, { create });
      if (!ctx) throw new Error(missingSurfaceMessage);
      const { changed, result } = edit(ctx, blocks);
      if (changed) {
        await pushPageDocUpdate(socket, workspaceId, params.docId, Buffer.from(pendingUpdate.finish()).toString("base64"));
      }
      return { ...result, surfaceBlockId: ctx.surfaceId };
    } finally {
      socket.disconnect();
    }
  }

  const addSurfaceElements = (params: {
    workspaceId?: string;
    docId: string;
    elements: Array<BatchItem & SurfaceElementFields & { type: SurfaceElementType }>;
  }) =>
    editSurface(params, true, (ctx, blocks) => {
      const elements = addBatch(params.elements, item => addSurfaceElementTo(ctx, blocks, item as any));
      return { changed: true, result: { added: elements.length, elements } };
    });

  const updateSurfaceElements = (
    params: {
      workspaceId?: string;
      docId: string;
      updates: Array<SurfaceElementFields & { elementId: string }>;
    },
    missingSurfaceMessage?: string,
  ) =>
    editSurface(params, false, (ctx, blocks) => {
      // Capture anchors before any shape or endpoint changes. Refresh labels
      // attached to moved shapes too, including shapes inside nested groups.
      const direct = new Map<string, { editedText: boolean; lastEdit: number }>();
      const changedBounds = new Set<string>();
      for (const [index, update] of params.updates.entries()) {
        const element = ctx.value.get(update.elementId);
        if (!(element instanceof Y.Map)) continue;
        const type = element.get("type");
        if ((type === "shape" || type === "text") && [update.x, update.y, update.width, update.height]
          .some(value => value !== undefined) || type === "group" && update.children !== undefined) {
          changedBounds.add(update.elementId);
        }
        const editedText = update.label !== undefined || update.text !== undefined;
        if (type === "connector" && (editedText || [update.sourceId, update.sourcePosition, update.targetId, update.targetPosition]
          .some(value => value !== undefined))) {
          direct.set(update.elementId, { editedText: editedText || (direct.get(update.elementId)?.editedText ?? false), lastEdit: index });
        }
      }
      if (changedBounds.size) {
        const owners = new Map<string, string[]>();
        for (const [id, group] of ctx.value.entries()) {
          if (!(group instanceof Y.Map) || group.get("type") !== "group") continue;
          const children = group.get("children");
          if (!(children instanceof Y.Map)) continue;
          for (const childId of children.keys()) {
            const groups = owners.get(childId);
            if (groups) groups.push(id);
            else owners.set(childId, [id]);
          }
        }
        for (const childId of changedBounds) {
          for (const groupId of owners.get(childId) ?? []) changedBounds.add(groupId);
        }
      }

      const labels: Array<{
        element: Y.Map<any>;
        before: ReturnType<typeof connectorLabelAnchor>;
        editedText: boolean;
        lastEdit?: number;
      }> = [];
      if (changedBounds.size || direct.size) {
        for (const [id, element] of ctx.value.entries()) {
          if (!(element instanceof Y.Map) || element.get("type") !== "connector") continue;
          const change = direct.get(id);
          if (!change && !asBlockText(element.get("text"))) continue;
          const source = readConnectorEndpoint(element.get("source"));
          const target = readConnectorEndpoint(element.get("target"));
          if (!change && !changedBounds.has(source.id ?? "") && !changedBounds.has(target.id ?? "")) continue;
          labels.push({
            element,
            before: connectorLabelAnchor(ctx.value, blocks, source, target, connectorLabelDistance(element)),
            editedText: change?.editedText ?? false,
            lastEdit: change?.lastEdit,
          });
        }
      }
      const updates = params.updates.map(update => updateSurfaceElementIn(ctx.value, blocks, update));
      for (const { element, before, editedText, lastEdit } of labels) {
        const refreshed = refreshConnectorLabel(ctx.value, blocks, element, before, editedText);
        if (refreshed && lastEdit !== undefined) updates[lastEdit].changed.push("labelXYWH");
      }
      const changed = updates.filter(update => update.changed.length > 0).length;
      return { changed: changed > 0, result: { updated: changed, updates } };
    }, missingSurfaceMessage);

  const addSurfaceElementsHandler = async (params: Parameters<typeof addSurfaceElements>[0]) =>
    text(await addSurfaceElements(params));

  const updateSurfaceElementsHandler = async (params: Parameters<typeof updateSurfaceElements>[0]) =>
    text(await updateSurfaceElements(params));

  const addSurfaceElementHandler = async ({ workspaceId, docId, ...element }: AddSurfaceElementInput) => {
    const { elements: [created], surfaceBlockId } = await addSurfaceElements({
      workspaceId,
      docId,
      elements: [element],
    });
    const { elementId, type, ignored } = created!;
    return text({ added: true, elementId, type, surfaceBlockId, ignored });
  };

  const updateSurfaceElementHandler = async ({ workspaceId, docId, ...update }: UpdateSurfaceElementInput) => {
    const { updated, updates: [result] } = await updateSurfaceElements({
      workspaceId,
      docId,
      updates: [update],
    }, "Document has no surface elements to update.");
    return text({ updated: updated > 0, ...result });
  };

  const deleteSurfaceElementHandler = async (params: DeleteSurfaceElementInput) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const ctx = getSurfaceElementsValueMap(blocks, { create: false });
      if (!ctx) {
        return text({
          deleted: false,
          elementId: params.elementId,
          reason: "no-surface",
          prunedConnectors: [],
        });
      }
      const existing = ctx.value.get(params.elementId);
      if (!(existing instanceof Y.Map)) {
        return text({
          deleted: false,
          elementId: params.elementId,
          reason: "not-found",
          prunedConnectors: [],
        });
      }
      // A native mindmap owns its node shapes; deleting only the mindmap would orphan them.
      const deletedNodes: string[] = [];
      if (existing.get("type") === "mindmap") {
        try {
          deletedNodes.push(...deleteNativeMindmap(ctx.value, params.elementId).slice(1));
        } catch {
          ctx.value.delete(params.elementId); // Malformed map: remove the element itself only.
        }
      } else {
        for (const candidate of ctx.value.values()) {
          if (!(candidate instanceof Y.Map) || candidate.get("type") !== "mindmap") continue;
          const children = candidate.get("children");
          if (children instanceof Y.Map && children.has(params.elementId)) {
            throw new Error("Cannot delete a native mindmap node as a surface element. Delete its owning mindmap instead.");
          }
        }
        ctx.value.delete(params.elementId);
      }

      const deletedIds = [params.elementId, ...deletedNodes];
      const prunedConnectors = params.pruneConnectors
        ? pruneBoundSurfaceConnectors(ctx.value, new Set(deletedIds))
        : [];

      pruneDeletedCanvasOwnership(blocks, [...deletedIds, ...prunedConnectors]);

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(
        socket,
        workspaceId,
        params.docId,
        Buffer.from(delta).toString("base64")
      );
      return text({ deleted: true, elementId: params.elementId, deletedNodes, prunedConnectors });
    } finally {
      socket.disconnect();
    }
  };

  const updateFrameChildrenHandler = async (params: {
    workspaceId?: string;
    docId: string;
    blockId: string;
    childElementIds: string[];
    resizeToFit?: boolean;
    padding?: number;
  }) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const frameBlock = blocks.get(params.blockId);
      if (!(frameBlock instanceof Y.Map) || frameBlock.get("sys:flavour") !== "affine:frame") {
        throw new Error(`Frame block '${params.blockId}' not found.`);
      }

      // All-missing is legit here: it's how callers clear ownership.
      const surfaceCtx = getSurfaceElementsValueMap(blocks, { create: false });
      if (canvasChildrenReachOwner(surfaceCtx?.value, blocks, params.childElementIds, params.blockId)) {
        throw new Error("Frame children would create a cycle.");
      }
      const surfaceValueMap = surfaceCtx?.value;
      const ownedIds: string[] = [];
      const missing: string[] = [];
      const kids: Bound[] = [];
      for (const id of params.childElementIds) {
        const resolved = resolveChildBound(surfaceValueMap, blocks, id);
        if (resolved.kind === "missing") {
          missing.push(id);
        } else {
          ownedIds.push(id);
          if (resolved.bound) kids.push(resolved.bound);
        }
      }

      const childMap = new Y.Map<boolean>();
      for (const id of ownedIds) childMap.set(id, true);
      frameBlock.set("prop:childElementIds", childMap);

      // Resize-to-fit is default; skip on all-missing so clear-ownership
      // doesn't collapse the frame to zero.
      const resize = params.resizeToFit !== false;
      const padding = Number.isFinite(params.padding)
        ? Math.max(0, Math.floor(params.padding as number))
        : 40;
      let xywh: { x: number; y: number; width: number; height: number } | null = null;
      if (resize && kids.length > 0) {
        const wrapped = encloseBounds(kids, { padding, titleBand: 60 });
        if (wrapped) {
          xywh = { x: wrapped.x, y: wrapped.y, width: wrapped.w, height: wrapped.h };
          frameBlock.set("prop:xywh", formatXywhString(xywh.x, xywh.y, xywh.width, xywh.height));
        }
      }

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(
        socket,
        workspaceId,
        params.docId,
        Buffer.from(delta).toString("base64")
      );
      return text({
        updated: true,
        blockId: params.blockId,
        flavour: "affine:frame",
        ownedIds,
        missing,
        resized: xywh !== null,
        ...(xywh ? { xywh } : {}),
      });
    } finally {
      socket.disconnect();
    }
  };

  /** Update geometry or background of a note, frame, edgeless-text or image block. */
  const updateEdgelessBlockHandler = async (params: {
    workspaceId?: string;
    docId: string;
    blockId: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    background?: string | { light?: string; dark?: string };
  }) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const block = blocks.get(params.blockId);
      if (!(block instanceof Y.Map)) {
        throw new Error(`Block '${params.blockId}' not found.`);
      }
      const flavour = block.get("sys:flavour");
      if (
        flavour !== "affine:note" &&
        flavour !== "affine:frame" &&
        flavour !== "affine:edgeless-text" &&
        flavour !== "affine:image"
      ) {
        throw new Error(
          `Block '${params.blockId}' has flavour '${String(flavour)}' — update_edgeless_block only mutates note/frame/edgeless-text/image blocks.`
        );
      }

      if (flavour === "affine:image") {
        for (const [field, value] of [
          ["width", params.width],
          ["height", params.height],
        ] as const) {
          if (value === undefined) continue;
          if (!Number.isInteger(value) || value < 1 || value > 10000) {
            throw new Error(
              `image ${field} must be an integer between 1 and 10000 (received ${String(value)}).`,
            );
          }
        }
      }

      const changed: string[] = [];
      const ignored: string[] = [];

      if (params.x !== undefined || params.y !== undefined || params.width !== undefined || params.height !== undefined) {
        assertCanvasGeometry(params);
        const prev = canvasBoundsBeforeEdit(block, "prop:xywh", params, { x: 0, y: 0, width: 0, height: 0 });
        if (flavour === "affine:image") {
          // A page image can store its size in prop:width/height while xywh is
          // still zero or stale, so omitted dimensions fall back to the stored
          // values. Surface images keep xywh precedence.
          const currentParentId = resolveBlockParentId(blocks, params.blockId);
          const currentParentFlavour = currentParentId
            ? findBlockById(blocks, currentParentId)?.get("sys:flavour")
            : undefined;
          const next = resolveImageUpdateGeometry({
            prev,
            storedWidth: Number(block.get("prop:width")),
            storedHeight: Number(block.get("prop:height")),
            preferStored: currentParentFlavour !== "affine:surface",
            x: params.x,
            y: params.y,
            width: params.width,
            height: params.height,
          });
          block.set("prop:xywh", formatXywhString(next.x, next.y, next.width, next.height));
          // Never write a zero back over a stored dimension.
          if (next.propWidth !== undefined) block.set("prop:width", next.propWidth);
          if (next.propHeight !== undefined) block.set("prop:height", next.propHeight);
        } else {
          const next = {
            x: params.x ?? prev.x,
            y: params.y ?? prev.y,
            width: params.width ?? prev.width,
            height: params.height ?? prev.height,
          };
          block.set("prop:xywh", formatXywhString(next.x, next.y, next.width, next.height));
        }
        changed.push("xywh");
      }

      if (params.background !== undefined) {
        if (flavour === "affine:edgeless-text" || flavour === "affine:image") {
          // Neither flavour has a prop:background.
          ignored.push("background");
        } else {
          const bg = params.background;
          if (bg && typeof bg === "object" && !Array.isArray(bg) && ("light" in bg || "dark" in bg)) {
            const bgMap = new Y.Map<any>();
            if (typeof bg.light === "string") bgMap.set("light", bg.light);
            if (typeof bg.dark === "string") bgMap.set("dark", bg.dark);
            block.set("prop:background", bgMap);
          } else {
            block.set("prop:background", bg);
          }
          changed.push("background");
        }
      }

      if (changed.length > 0) {
        const delta = pendingUpdate.finish();
        await pushPageDocUpdate(
          socket,
          workspaceId,
          params.docId,
          Buffer.from(delta).toString("base64")
        );
      }
      return text({ updated: changed.length > 0, blockId: params.blockId, flavour, changed, ignored });
    } finally {
      socket.disconnect();
    }
  };

  function normalizeBlockEdit(params: BlockEditInput): BlockEditInput {
    if (
      params.text === undefined &&
      params.checked === undefined &&
      params.type === undefined &&
      params.style === undefined &&
      params.level === undefined &&
      params.language === undefined &&
      params.preview === undefined &&
      params.calloutIcon === undefined &&
      params.calloutColor === undefined
    ) {
      throw new Error("update_block requires at least one of text, checked, type, style, level, language, preview, calloutIcon, or calloutColor.");
    }
    const language = params.language === undefined
      ? undefined
      : params.language.trim().toLowerCase() || "txt";
    if (language !== undefined && language.length > 64) {
      throw new Error("Code language is too long (max 64 chars).");
    }
    return { ...params, language };
  }

  function applyBlockEdit(blocks: Y.Map<any>, params: BlockEditInput) {
    const { language } = params;
    const block = findBlockById(blocks, params.blockId);
    if (!block) {
      throw new Error(`Block '${params.blockId}' not found.`);
    }

    const currentType = block.get("sys:flavour") === "affine:callout" ? "callout" : editableBlockType(block);
    if (!currentType) {
      throw new Error(
        `Block '${params.blockId}' has flavour '${String(block.get("sys:flavour"))}' — update_block supports paragraph, heading, quote, list, code, and callout blocks.`
      );
    }
    const requestedType = params.type ?? currentType;
    const paragraphTypes = new Set<BlockEditType>(["paragraph", "heading", "quote"]);
    const sameFlavour =
      (paragraphTypes.has(currentType) && paragraphTypes.has(requestedType)) ||
      currentType === requestedType;
    if (!sameFlavour) {
      throw new Error(
        `Cannot change block '${params.blockId}' from '${currentType}' to '${requestedType}' while preserving its id. Only paragraph/heading/quote conversions share one AFFiNE block flavour.`
      );
    }

    if (params.style !== undefined && requestedType !== "list") {
      throw new Error("The 'style' field can only be used with type='list'.");
    }
    if (params.level !== undefined && requestedType !== "heading") {
      throw new Error("The 'level' field can only be used with type='heading'.");
    }
    if (params.checked !== undefined && requestedType !== "list") {
      throw new Error("The 'checked' field can only be used with a todo list block.");
    }
    if (language !== undefined && requestedType !== "code") {
      throw new Error("The 'language' field can only be used with a code block.");
    }
    if (params.preview !== undefined && requestedType !== "code") {
      throw new Error("The 'preview' field can only be used with a code block.");
    }
    if (requestedType !== "callout" && (params.calloutIcon !== undefined || params.calloutColor !== undefined)) {
      throw new Error("The 'calloutIcon' and 'calloutColor' fields can only be used with a callout block.");
    }

    const previous = blockSnapshot(blocks, params.blockId, true);
    const changed: string[] = [];
    const markChanged = (field: string) => {
      if (!changed.includes(field)) changed.push(field);
    };

    if (paragraphTypes.has(requestedType) && (params.type !== undefined || params.level !== undefined)) {
      const rawType = block.get("prop:type");
      const currentHeadingLevel =
        typeof rawType === "string" && /^h([1-6])$/.test(rawType)
          ? Number(rawType.slice(1))
          : 1;
      const nextRawType = requestedType === "heading"
        ? `h${params.level ?? currentHeadingLevel}`
        : requestedType === "quote"
          ? "quote"
          : "text";
      if (rawType !== nextRawType) {
        block.set("prop:type", nextRawType);
        markChanged(params.level !== undefined && requestedType === currentType ? "level" : "type");
      }
    } else if (requestedType === "list") {
      const rawStyle = block.get("prop:type");
      const currentStyle = (APPEND_BLOCK_LIST_STYLE_VALUES as readonly string[]).includes(rawStyle)
        ? rawStyle as AppendBlockListStyle
        : "bulleted";
      const nextStyle = params.style ?? currentStyle;
      if (params.style !== undefined && rawStyle !== nextStyle) {
        block.set("prop:type", nextStyle);
        markChanged("style");
      }
      if (params.checked !== undefined) {
        if (nextStyle !== "todo") {
          throw new Error("The 'checked' field can only be used when list style is 'todo'.");
        }
        if (block.get("prop:checked") !== params.checked) {
          block.set("prop:checked", params.checked);
          markChanged("checked");
        }
      }
    } else if (requestedType === "code") {
      if (language !== undefined && block.get("prop:language") !== language) {
        block.set("prop:language", language);
        markChanged("language");
      }
      if (params.preview !== undefined && block.get("prop:preview") !== params.preview) {
        block.set("prop:preview", params.preview);
        markChanged("preview");
      }
    } else if (requestedType === "callout") {
      const { calloutIcon, calloutColor } = readCalloutAppearance(block);
      if (params.calloutIcon !== undefined && params.calloutIcon !== calloutIcon) {
        for (const key of block.keys()) {
          if (key === "prop:icon" || key.startsWith("prop:icon.")) block.delete(key);
        }
        writeCalloutIcon(block, params.calloutIcon);
        markChanged("calloutIcon");
      }
      if (params.calloutColor !== undefined && params.calloutColor !== calloutColor) {
        block.set("prop:backgroundColorName", params.calloutColor);
        markChanged("calloutColor");
      }
    }

    if (params.text !== undefined) {
      const textBlock = requestedType === "callout" ? firstCalloutParagraph(blocks, block)?.block : block;
      if (textBlock) {
        const rawText = textBlock.get("prop:text");
        const textMatches = typeof params.text === "string"
          ? asBlockText(rawText) === params.text
          : isDeepStrictEqual(richTextValueToDeltas(rawText) ?? [], canonicalTextDeltas(params.text));
        if (!textMatches) {
          textBlock.set("prop:text", makeText(params.text));
          markChanged("text");
        }
      } else {
        const paragraph = createCalloutParagraph(params.text);
        blocks.set(paragraph.blockId, paragraph.block);
        ensureChildrenArray(block).insert(0, [paragraph.blockId]);
        markChanged("text");
      }
      // Versions through v1.7.0 stored the body on the callout itself. Once a
      // replacement is saved in a paragraph, the old text must stop appearing in reads.
      if (requestedType === "callout" && asBlockText(block.get("prop:text")).length > 0) {
        block.delete("prop:text");
        markChanged("text");
      }
    }

    return {
      updated: changed.length > 0,
      blockId: params.blockId,
      changed,
      previous,
      block: blockSnapshot(blocks, params.blockId, true),
    };
  }

  const updateBlocksHandler = async (params: {
    workspaceId?: string;
    docId: string;
    expectedRevision?: string;
  } & (BlockEditInput | { updates: BlockEditInput[] })) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }
    const edits = ("updates" in params ? params.updates : [params]).map(normalizeBlockEdit);
    const blockIds = new Set<string>();
    for (const edit of edits) {
      if (blockIds.has(edit.blockId)) throw new Error(`Duplicate block id '${edit.blockId}'.`);
      blockIds.add(edit.blockId);
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    const doc = new Y.Doc();
    const workspaceDoc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
      if (workspaceSnapshot.missing) {
        Y.applyUpdate(workspaceDoc, Buffer.from(workspaceSnapshot.missing, "base64"));
      }
      const registered = isDocumentRegistered(workspaceDoc, params.docId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (snapshot.missing) Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      if (params.expectedRevision !== undefined) {
        const currentRevision = snapshot.missing ? documentRevision(doc, registered) : null;
        if (currentRevision !== params.expectedRevision &&
            !(snapshot.missing && matchesLegacyDocumentRevision(doc, registered, params.expectedRevision))) {
          return staleDocumentRevision(workspaceId, params.docId, params.expectedRevision, currentRevision);
        }
      }
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }

      const blocks = doc.getMap("blocks") as Y.Map<any>;
      if (edits.length > 1) {
        const textEdits = edits.filter(edit => edit.text !== undefined);
        const textEditIds = new Set(textEdits.map(edit => edit.blockId));
        for (const edit of textEdits) {
          const block = findBlockById(blocks, edit.blockId);
          if (block?.get("sys:flavour") !== "affine:callout") continue;
          const child = firstCalloutParagraph(blocks, block);
          if (child && textEditIds.has(child.id)) {
            throw new Error(`Edits '${edit.blockId}' and '${child.id}' both replace the same callout paragraph text.`);
          }
        }
      }
      const pendingUpdate = captureDocUpdate(doc);
      const results = doc.transact(() => edits.map(edit => applyBlockEdit(blocks, edit)));
      const updated = results.filter(result => result.updated).length;
      // Hash the state used for this edit so a later external edit cannot be folded into the token.
      const revision = updated > 0
        ? documentMutationRevision(doc, registered)
        : documentRevision(doc, registered);
      if (updated > 0) {
        const delta = pendingUpdate.finish();
        await pushPageDocUpdate(socket, workspaceId, params.docId, Buffer.from(delta).toString("base64"), {
          requireAcknowledgement: true,
        });
      }

      return "updates" in params
        ? text({ updated, results, revision })
        : text({ ...results[0]!, revision });
    } finally {
      doc.destroy();
      workspaceDoc.destroy();
      socket.disconnect();
    }
  };

  // Native table structure tools.
  registerTableMutationTools(server, {
    docId: DocId,
    delta: TextDeltaInput,
    width: z.number().finite().min(TABLE_COLUMN_MIN_WIDTH).max(TABLE_COLUMN_MAX_WIDTH),
    generateId,
    makeCellText: makeTableCellText,
    async mutate(params, edit) {
      const workspaceId = params.workspaceId || defaults.workspaceId;
      if (!workspaceId) throw new Error("workspaceId is required.");
      const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
      const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
      const doc = new Y.Doc();
      try {
        await joinWorkspace(socket, workspaceId);
        const snapshot = await loadDoc(socket, workspaceId, params.docId);
        if (!snapshot.missing) throw new Error(`Document '${params.docId}' not found.`);
        Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
        const block = findBlockById(doc.getMap("blocks"), params.blockId);
        if (!block) throw new Error(`Block '${params.blockId}' not found.`);
        const flavour = block.get("sys:flavour");
        if (flavour !== "affine:table") {
          throw new Error(`Block '${params.blockId}' has flavour '${String(flavour)}' — this tool only mutates affine:table blocks.`);
        }
        const pending = captureDocUpdate(doc);
        const result = doc.transact(() => edit(block));
        await pushPageDocUpdate(socket, workspaceId, params.docId, Buffer.from(pending.finish()).toString("base64"));
        const payload = { blockId: params.blockId, ...result };
        return { ...text(payload), structuredContent: payload };
      } finally {
        doc.destroy();
        socket.disconnect();
      }
    },
  });

  const editBlockTextHandler = async (params: {
    workspaceId?: string;
    docId: string;
    blockId: string;
    edits: BlockTextEdit[];
  }) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId is required");
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) throw new Error(`Document '${params.docId}' not found or has no content.`);
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const block = findBlockById(doc.getMap("blocks"), params.blockId);
      if (!block) throw new Error(`Block '${params.blockId}' not found.`);
      if (!editableBlockType(block)) {
        throw new Error("edit_block_text supports paragraph, heading, quote, list, and code blocks.");
      }
      const value = block.get("prop:text");
      const pendingUpdate = captureDocUpdate(doc);
      const blockText = value instanceof Y.Text ? value : new Y.Text();
      if (!(value instanceof Y.Text)) {
        doc.transact(() => {
          block.set("prop:text", blockText);
          blockText.applyDelta(richTextValueToDeltas(value) ?? []);
        });
      }
      let changed = false;
      for (const [index, edit] of params.edits.entries()) {
        const applied = doc.transact(() => applyBlockTextEdit(blockText, edit, index));
        changed ||= applied;
      }
      if (changed) {
        const delta = pendingUpdate.finish();
        await pushPageDocUpdate(socket, workspaceId, params.docId, Buffer.from(delta).toString("base64"));
      }
      return text({ updated: changed, blockId: params.blockId });
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "edit_block_text",
    {
      title: "Edit Block Text",
      description: "Replace exact, unique text spans in an existing paragraph, heading, quote, list, or code block. Edits apply in order and preserve surrounding formatting and references.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        blockId: z.string().min(1),
        edits: z.array(z.object({
          old_str: z.string().min(1).describe("Literal text that must occur exactly once after earlier edits."),
          new_str: RichTextInput.describe("Replacement text inherits the first matched character's attributes. Pass deltas to set attributes explicitly."),
        }).strict()).min(1).max(200),
      },
    },
    editBlockTextHandler as any
  );

  const updateTableCellHandler = async (params: UpdateTableCellInput) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }
    if (!Number.isInteger(params.row) || params.row < 0) {
      throw new Error("row must be a non-negative integer.");
    }
    if (!Number.isInteger(params.column) || params.column < 0) {
      throw new Error("column must be a non-negative integer.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const block = findBlockById(blocks, params.blockId);
      if (!block) {
        throw new Error(`Block '${params.blockId}' not found.`);
      }
      const flavour = block.get("sys:flavour");
      if (flavour !== "affine:table") {
        throw new Error(
          `Block '${params.blockId}' has flavour '${String(flavour)}' — update_table_cell only mutates affine:table blocks.`
        );
      }

      writableTableLayout(block);
      const table = extractTableData(block);
      if (!table) {
        throw new Error(`Table block '${params.blockId}' has no readable row/column layout.`);
      }
      if (params.row >= table.rowIds.length) {
        throw new Error(
          `Table row ${params.row} is out of range (row count: ${table.rowIds.length}).`
        );
      }
      if (params.column >= table.columnIds.length) {
        throw new Error(
          `Table column ${params.column} is out of range (column count: ${table.columnIds.length}).`
        );
      }

      const rowId = table.rowIds[params.row];
      const columnId = table.columnIds[params.column];
      const previousText = table.tableData[params.row][params.column];
      const previousDeltas = table.tableCellDeltas[params.row][params.column];
      const isHeader = params.row === 0;
      const nextText = makeTableCellText(params.text, isHeader);
      const nextDeltas = canonicalDeltas(params.text, isHeader);
      const changed = typeof params.text === "string"
        ? previousText !== params.text
        : !isDeepStrictEqual(previousDeltas, nextDeltas);

      if (changed) {
        writeTableCellText(block, rowId, columnId, nextText, table.storage);
        const delta = pendingUpdate.finish();
        await pushPageDocUpdate(
          socket,
          workspaceId,
          params.docId,
          Buffer.from(delta).toString("base64")
        );
      }

      return text({
        updated: changed,
        blockId: params.blockId,
        row: params.row,
        column: params.column,
        rowId,
        columnId,
        previous: {
          text: previousText,
          deltas: previousDeltas,
        },
        cell: {
          text: changed ? richTextValueToString(nextText) : previousText,
          deltas: changed ? nextDeltas : previousDeltas,
        },
      });
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };

  /** Apply an ordered width snapshot to an existing native AFFiNE table. */
  const updateTableColumnWidthsHandler = async (
    params: UpdateTableColumnWidthsInput,
  ) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const block = findBlockById(blocks, params.blockId);
      if (!block) {
        throw new Error(`Block '${params.blockId}' not found.`);
      }
      const flavour = block.get("sys:flavour");
      if (flavour !== "affine:table") {
        throw new Error(
          `Block '${params.blockId}' has flavour '${String(flavour)}' — update_table_column_widths only mutates affine:table blocks.`
        );
      }

      writableTableLayout(block);
      const table = extractTableData(block);
      if (!table) {
        throw new Error(`Table block '${params.blockId}' has no readable row/column layout.`);
      }
      if (params.widths.length !== table.columnIds.length) {
        throw new Error(
          `widths length must match table column count (${table.columnIds.length}).`
        );
      }

      const changedColumns: Array<{
        column: number;
        columnId: string;
        previousWidth: number | null;
        width: number | null;
      }> = [];
      params.widths.forEach((width, column) => {
        const previousWidth = table.columnWidths[column];
        if (previousWidth === width) return;
        const columnId = table.columnIds[column];
        writeTableColumnWidth(block, columnId, width, table.storage);
        changedColumns.push({ column, columnId, previousWidth, width });
      });

      if (changedColumns.length > 0) {
        const delta = pendingUpdate.finish();
        await pushPageDocUpdate(
          socket,
          workspaceId,
          params.docId,
          Buffer.from(delta).toString("base64")
        );
      }

      return text({
        updated: changedColumns.length > 0,
        blockId: params.blockId,
        rowCount: table.rowIds.length,
        columnCount: table.columnIds.length,
        columnIds: table.columnIds,
        changedColumns,
        previous: {
          widths: table.columnWidths,
          totalWidth: totalTableColumnWidth(table.columnWidths),
        },
        table: {
          widths: params.widths,
          totalWidth: totalTableColumnWidth(params.widths),
        },
      });
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };

  /** Move a block to a new placement without changing its id. */
  const moveBlockHandler = async (params: {
    workspaceId?: string;
    docId: string;
    blockId: string;
    placement: AppendPlacement;
  }) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }
    const placement = normalizePlacement(params.placement);
    if (!placement) {
      throw new Error("move_block requires a placement target.");
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const block = findBlockById(blocks, params.blockId);
      if (!block) {
        throw new Error(`Block '${params.blockId}' not found.`);
      }

      const flavour = block.get("sys:flavour");
      if (flavour === "affine:page" || flavour === "affine:surface") {
        throw new Error(`Refusing to move document root block '${params.blockId}'.`);
      }

      const descendants = new Set(collectDescendantBlockIds(blocks, [params.blockId]));
      const verifyAttachments = protectDatabaseAttachmentSources(blocks, descendants);
      const targetIds = [placement.parentId, placement.afterBlockId, placement.beforeBlockId]
        .filter((value): value is string => typeof value === "string");
      const cyclicTarget = targetIds.find(id => descendants.has(id));
      if (cyclicTarget) {
        throw new Error(`Cannot move block '${params.blockId}' into or relative to its own descendant '${cyclicTarget}'.`);
      }

      const fromParentId = blockMutationParent(blocks, params.blockId, descendants, true);
      const fromParent = fromParentId ? findBlockById(blocks, fromParentId) : null;
      const fromChildren = fromParent?.get("sys:children");
      const fromIndex = fromChildren instanceof Y.Array
        ? indexOfChild(fromChildren, params.blockId)
        : -1;
      const resolvedPlacement: AppendPlacement =
        placement.index !== undefined && !placement.parentId
          ? { ...placement, parentId: fromParentId ?? undefined }
          : placement;
      if (placement.index !== undefined && !resolvedPlacement.parentId) {
        throw new Error(
          `Block '${params.blockId}' has no parent; supply placement.parentId with placement.index.`
        );
      }

      removeDeletedBlockReferences(blocks, new Set([params.blockId]));
      const moveType: AppendBlockCanonicalType = flavour === "affine:note"
        ? "note"
        : flavour === "affine:frame"
          ? "frame"
          : flavour === "affine:edgeless-text"
            ? "edgeless_text"
            : flavour === "affine:image"
              ? "image"
              : "paragraph";
      const target = resolveInsertContext(blocks, {
        placement: resolvedPlacement,
        strict: true,
        type: moveType,
      });
      // moveType covers placement rules only. Many non-text flavours use
      // the paragraph fallback there but cannot serve as database rows.
      if (target.parentBlock.get("sys:flavour") === "affine:database") {
        if (flavour !== "affine:paragraph") throw new Error("Database rows must be paragraph blocks.");
        const existing = target.parentBlock.get("prop:cells");
        if (fromParentId !== target.parentId && existing instanceof Y.Map && existing.has(params.blockId)) {
          throw new Error("Cannot move into a database with existing cells for the same row ID.");
        }
      }
      if (fromParentId !== target.parentId) detachDatabaseRow(fromParent, params.blockId);
      target.children.insert(target.insertIndex, [params.blockId]);
      block.set("sys:parent", null);
      const pageImageSize = resolvePageImageSize({
        placed: parseXywhString(block.get("prop:xywh")),
        fromFlavour: fromParent?.get("sys:flavour"),
        toFlavour: target.parentBlock.get("sys:flavour"),
        isImage: flavour === "affine:image",
      });
      if (pageImageSize) {
        block.set("prop:width", pageImageSize.width);
        block.set("prop:height", pageImageSize.height);
      }
      const preferStored = fromParent?.get("sys:flavour") !== "affine:surface";
      applySurfaceImageDefaultSize(block, target.parentBlock.get("sys:flavour"), preferStored);
      verifyAttachments?.();

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(
        socket,
        workspaceId,
        params.docId,
        Buffer.from(delta).toString("base64")
      );
      return text({
        moved: true,
        blockId: params.blockId,
        fromParentId,
        toParentId: target.parentId,
        fromIndex,
        toIndex: target.insertIndex,
        block: blockSnapshot(blocks, params.blockId),
      });
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };

  const deleteBlockHandler = async (params: {
    workspaceId?: string;
    docId: string;
    blockId: string;
    deleteChildren?: boolean;
    pruneConnectors?: boolean;
  }) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        throw new Error(`Document '${params.docId}' not found or has no content.`);
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const pendingUpdate = captureDocUpdate(doc);
      const blocks = doc.getMap("blocks") as Y.Map<any>;
      const block = blocks.get(params.blockId);
      if (!(block instanceof Y.Map)) {
        return text({
          deleted: false,
          blockId: params.blockId,
          reason: "not-found",
          deletedIds: [],
          deletedBlock: null,
          deletedBlocks: [],
          prunedConnectors: [],
        });
      }

      const flavour = block.get("sys:flavour");
      if (flavour === "affine:page") {
        throw new Error(`Refusing to delete page-root block '${params.blockId}' — use delete_doc for whole-doc removal.`);
      }

      const deleteRecursive = params.deleteChildren !== false;
      const descendants = collectDescendantBlockIds(blocks, [params.blockId]);
      const candidateIds = deleteRecursive ? descendants : [params.blockId];
      if (candidateIds.some(id => {
        const candidate = blocks.get(id);
        return candidate instanceof Y.Map && candidate.get("sys:flavour") === "affine:page";
      })) {
        throw new Error("Refusing to delete a block with a descendant reference to the page root.");
      }
      const parentId = blockMutationParent(blocks, params.blockId, new Set(candidateIds), false);
      detachDatabaseRow(parentId ? findBlockById(blocks, parentId) : null, params.blockId);
      const deletedBlocks = candidateIds
        .map(id => blockSnapshot(blocks, id))
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      const deletedBlock = deletedBlocks.find(entry => entry.id === params.blockId) ?? null;
      const deletedIds = candidateIds.filter(id => blocks.get(id) instanceof Y.Map).reverse();
      const verifyAttachments = protectDatabaseAttachmentSources(blocks, descendants);
      for (const id of deletedIds) blocks.delete(id);
      const deletedIdSet = new Set(deletedIds);
      removeDeletedBlockReferences(blocks, deletedIdSet);

      // Mirror delete_surface_element's pruneConnectors semantics.
      const ctx = params.pruneConnectors ? getSurfaceElementsValueMap(blocks, { create: false }) : null;
      const prunedConnectors = ctx ? pruneBoundSurfaceConnectors(ctx.value, deletedIdSet) : [];

      pruneDeletedCanvasOwnership(blocks, [...deletedIds, ...prunedConnectors]);
      verifyAttachments?.();

      const delta = pendingUpdate.finish();
      await pushPageDocUpdate(
        socket,
        workspaceId,
        params.docId,
        Buffer.from(delta).toString("base64")
      );
      return text({
        deleted: true,
        blockId: params.blockId,
        deletedIds,
        deletedBlock,
        deletedBlocks,
        prunedConnectors,
      });
    } finally {
      doc.destroy();
      socket.disconnect();
    }
  };

  /** Read edgeless blocks and surface elements with parsed bounds. */
  const getEdgelessCanvasHandler = async (params: GetEdgelessCanvasInput) => {
    const workspaceId = params.workspaceId || defaults.workspaceId;
    if (!workspaceId) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const doc = new Y.Doc();
      const snapshot = await loadDoc(socket, workspaceId, params.docId);
      if (!snapshot.missing) {
        return text({
          docId: params.docId,
          exists: false,
          surfaceBlockId: null,
          edgelessBlocks: [],
          surfaceElements: [],
          bounds: null,
          elementCounts: { shape: 0, connector: 0, text: 0, group: 0 },
        });
      }
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const blocks = doc.getMap("blocks") as Y.Map<any>;

      const edgelessFlavours = new Set([
        "affine:frame",
        "affine:edgeless-text",
        "affine:note",
        "affine:image",
        "affine:attachment",
      ]);

      // Images and attachments are canvas elements only when AFFiNE attached them to the surface
      // block. Images that live inside a page note stay in the document flow and
      // must not be reported as edgeless blocks.
      const surfaceBlockId = findBlockIdByFlavour(blocks, "affine:surface");
      const surfaceChildIds = new Set<string>(
        surfaceBlockId
          ? childIdsFrom(
              (blocks.get(surfaceBlockId) as Y.Map<any> | undefined)?.get("sys:children"),
            )
          : [],
      );

      const collectNoteText = (rootId: string): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        const pending: string[] = [];
        const root = blocks.get(rootId);
        if (!(root instanceof Y.Map)) return out;
        const pushChildren = (block: Y.Map<any>) => {
          const children = childIdsFrom(block.get("sys:children"));
          for (let index = children.length - 1; index >= 0; index--) {
            pending.push(children[index]);
          }
        };
        pushChildren(root);
        while (pending.length > 0) {
          const id = pending.pop()!;
          if (seen.has(id)) continue;
          seen.add(id);
          const block = blocks.get(id);
          if (!(block instanceof Y.Map)) continue;
          const line = asText(block.get("prop:text"));
          if (line) out.push(line);
          pushChildren(block);
        }
        return out;
      };

      // Structured tree rather than flat-joined text so markdown-seeded notes
      // round-trip with heading/paragraph/list structure intact.
      const maxNoteChildrenDepth = 512;
      const collectNoteChildren = (rootId: string) => {
        const result: Array<Record<string, any>> = [];
        const seen = new Set<string>();
        let truncated = false;
        const visit = (id: string, depth: number): Record<string, any> | null => {
          if (seen.has(id)) return null;
          const b = blocks.get(id);
          if (!(b instanceof Y.Map)) return null;
          const childFlavour = b.get("sys:flavour");
          if (typeof childFlavour !== "string") return null;
          if (depth > maxNoteChildrenDepth) {
            truncated = true;
            return null;
          }
          seen.add(id);
          const entry: Record<string, any> = { id, flavour: childFlavour };
          const t = asText(b.get("prop:text"));
          if (t) entry.text = t;
          const propType = b.get("prop:type");
          if (typeof propType === "string") entry.type = propType;
          const checked = b.get("prop:checked");
          if (typeof checked === "boolean") entry.checked = checked;
          const language = b.get("prop:language");
          if (typeof language === "string" && language.length > 0) entry.language = language;
          const subChildren: Array<Record<string, any>> = [];
          for (const childId of childIdsFrom(b.get("sys:children"))) {
            const c = visit(childId, depth + 1);
            if (c) subChildren.push(c);
          }
          if (subChildren.length) entry.children = subChildren;
          return entry;
        };
        const root = blocks.get(rootId);
        if (root instanceof Y.Map) {
          for (const childId of childIdsFrom(root.get("sys:children"))) {
            const c = visit(childId, 1);
            if (c) result.push(c);
          }
        }
        return { children: result, truncated };
      };

      const edgelessBlocks: Record<string, any>[] = [];
      for (const [id, raw] of blocks.entries()) {
        if (!(raw instanceof Y.Map)) continue;
        const flavour = raw.get("sys:flavour");
        if (typeof flavour !== "string" || !edgelessFlavours.has(flavour)) continue;
        if ((flavour === "affine:image" || flavour === "affine:attachment") && !surfaceChildIds.has(String(id))) continue;
        const xywhRaw = raw.get("prop:xywh");
        const bounds = parseXywhString(xywhRaw);
        const propIndex = raw.get("prop:index");
        const entry: Record<string, any> = {
          id: String(id),
          flavour,
          xywh: typeof xywhRaw === "string" ? xywhRaw : null,
          bounds,
          index: typeof propIndex === "string" ? propIndex : null,
        };
        if (flavour === "affine:frame") {
          entry.presentationIndex = asStringOrNull(raw.get("prop:presentationIndex"));
          entry.title = asText(raw.get("prop:title")) || null;
          const bg = raw.get("prop:background");
          entry.background = bg instanceof Y.Map ? bg.toJSON() : bg ?? null;
          const owned = raw.get("prop:childElementIds");
          entry.childElementIds = owned instanceof Y.Map ? Object.keys(owned.toJSON()) : [];
        } else if (flavour === "affine:edgeless-text") {
          const lines = collectNoteText(String(id));
          entry.text = lines.length ? lines.join("\n") : null;
          entry.color = raw.get("prop:color") ?? null;
        } else if (flavour === "affine:image") {
          entry.sourceId = asStringOrNull(raw.get("prop:sourceId"));
          entry.blobUri = blobUriOrNull(entry.sourceId);
          entry.caption = asText(raw.get("prop:caption")) || null;
          // Canvas images are sized by prop:xywh; keep the stored props only as
          // a fallback so the reported size never contradicts the bounds.
          entry.width = bounds?.width ?? raw.get("prop:width") ?? null;
          entry.height = bounds?.height ?? raw.get("prop:height") ?? null;
        } else if (flavour === "affine:attachment") {
          Object.assign(entry, readAttachmentFields(raw));
        } else if (flavour === "affine:note") {
          const lines = collectNoteText(String(id));
          entry.text = lines.length ? lines.join("\n") : null;
          // `text` is the flat-join legacy view; `children` carries structure.
          const { children, truncated } = collectNoteChildren(String(id));
          entry.children = children;
          if (truncated) entry.childrenTruncated = true;
          entry.displayMode = raw.get("prop:displayMode") ?? null;
          const bg = raw.get("prop:background");
          entry.background = bg instanceof Y.Map ? bg.toJSON() : bg ?? null;
        }
        edgelessBlocks.push(entry);
      }

      const ctx = getSurfaceElementsValueMap(blocks, { create: false });
      const surfaceElements: Record<string, any>[] = [];
      const counts: Record<SurfaceElementType, number> = {
        shape: 0,
        connector: 0,
        text: 0,
        group: 0,
      };
      if (ctx) {
        for (const [elId, val] of ctx.value.entries()) {
          if (!(val instanceof Y.Map)) continue;
          const serialized = serializeSurfaceElement(String(elId), val);
          surfaceElements.push(serialized);
          const t = serialized.type as SurfaceElementType | undefined;
          if (t && Object.hasOwn(counts, t)) counts[t]++;
        }
      }
      const sortedSurfaceElements = sortByFractionalIndex(surfaceElements);

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let hasAny = false;
      const include = (b: { x: number; y: number; width: number; height: number } | null | undefined) => {
        if (!b) return;
        hasAny = true;
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.width);
        maxY = Math.max(maxY, b.y + b.height);
      };
      const sortedEdgelessBlocks = sortByFractionalIndex(edgelessBlocks);
      for (const eb of sortedEdgelessBlocks) include(eb.bounds);
      for (const se of sortedSurfaceElements) include(se.bounds);
      const width = maxX - minX;
      const height = maxY - minY;

      return text({
        docId: params.docId,
        exists: true,
        surfaceBlockId: ctx?.surfaceId ?? surfaceBlockId ?? null,
        edgelessBlocks: sortedEdgelessBlocks,
        surfaceElements: params.compact ? sortedSurfaceElements.map(compactSurfaceElement) : sortedSurfaceElements,
        elementCounts: counts,
        bounds: hasAny && Number.isFinite(width) && Number.isFinite(height)
          ? { minX, minY, maxX, maxY, width, height }
          : null,
      });
    } finally {
      socket.disconnect();
    }
  };

  const surfaceElementFieldSchemas = {
    x: z.number().optional().describe("X position on canvas (shape/text; default 0)."),
    y: z.number().optional().describe("Y position on canvas (shape/text; default 0)."),
    width: z.number().optional().describe("Width (shape default 100, text default 200)."),
    height: z.number().optional().describe("Height (shape default 100, text default 30)."),
    shapeType: z
      .enum(["rect", "ellipse", "diamond", "triangle"])
      .optional()
      .describe("Shape type (default rect). Shape only."),
    radius: z.number().optional().describe("Corner radius for rect (0.1 = rounded). Shape only."),
    filled: z.boolean().optional().describe("Whether shape is filled (default true). Shape only."),
    fillColor: z
      .string()
      .optional()
      .describe("Fill color. Prefer the `--affine-palette-shape-<color>` family (yellow/orange/red/magenta/purple/navy/blue/green/teal/grey/white/black). These are fixed colors — AFFiNE shape colors are not theme-adaptive by design. Shape only."),
    strokeColor: z.string().optional().describe("Stroke color. Prefer the `--affine-palette-line-<color>` family (same color names as fillColor). Fixed colors, not theme-adaptive. Shape only."),
    strokeWidth: z.number().optional().describe("Stroke width (default 2). Shape/connector."),
    strokeStyle: z
      .enum(["solid", "dash", "none"])
      .optional()
      .describe("Stroke style. Shape/connector."),
    text: z
      .string()
      .optional()
      .describe("Text content (shape/text) or connector label. Replaces existing Y.Text on update."),
    color: z.string().optional().describe("Text color. Shape default `#000000` — keep unless the fill is dark, then pass a contrasting hex. Canvas text default `--affine-text-primary-color` (theme-adaptive). Shape/text."),
    fontSize: z
      .number()
      .optional()
      .describe("Font size (shape default 20, text default 16). Shape/text."),
    fontWeight: z
      .string()
      .optional()
      .describe("Font weight (shape default 600, text default 400). Shape/text."),
    sourceId: z.string().optional().describe("Connector source element id. Connector only."),
    targetId: z.string().optional().describe("Connector target element id. Connector only."),
    sourcePosition: z
      .array(z.number())
      .length(2)
      .optional()
      .describe("Source [x,y]: relative [0-1] if sourceId set, absolute otherwise. Connector only."),
    targetPosition: z
      .array(z.number())
      .length(2)
      .optional()
      .describe("Target [x,y]: relative [0-1] if targetId set, absolute otherwise. Connector only. When both source/target are bound by id and neither position is provided, endpoints snap to the BlockSuite side-midpoint facing the other endpoint so connectors flow in a clear direction. Pass [0.5,0] top, [0.5,1] bottom, [0,0.5] left, [1,0.5] right to force a specific side."),
    mode: z
      .number()
      .optional()
      .describe("Connector mode: 0=straight, 1=orthogonal (elbow), 2=curve (default 2). Connector only."),
    frontEndpointStyle: z
      .enum(["None", "Arrow", "Triangle", "Circle", "Diamond"])
      .optional()
      .describe("Front endpoint style (default None). Connector only."),
    rearEndpointStyle: z
      .enum(["None", "Arrow", "Triangle", "Circle", "Diamond"])
      .optional()
      .describe("Rear endpoint style (default Arrow). Connector only."),
    stroke: z.string().optional().describe("Connector stroke color (default '--affine-text-primary-color' — theme-adaptive, near-black in light / near-white in dark). Accepts any CSS color or AFFiNE palette token. Connector only."),
    label: z.string().optional().describe("Connector label (stored as text on the connector). Connector only."),
    children: z.array(z.string()).optional().describe("Existing surface element or native GFX block ids. Group only; self/ancestor references are rejected."),
    title: z.string().optional().describe("Group title. Group only."),
    index: z
      .string()
      .refine(isValidSurfaceIndex, "index must be a valid BlockSuite fractional-index key.")
      .optional()
      .describe(
        "BlockSuite fractional-index string controlling z-order. On add, defaults to a key above every existing element's index (new elements render on top). On update, replaces the stored value — pass a key less than some existing index to send-to-back, or greater to bring-to-front. Use the value returned by list_surface_elements to pick a specific position."
      ),
  } as const;

  server.registerTool(
    "add_surface_element",
    {
      title: "Add Surface Element",
      description:
        "Add a shape, connector, text, or group to the AFFiNE edgeless canvas surface. Shapes support rect/ellipse/diamond/triangle with fill, stroke, and text. Connectors draw arrows between shapes (by id) or between absolute points. Use for building diagrams programmatically. Style fields that don't apply to the chosen element type are reported in the response 'ignored' list (mirrors update_surface_element).",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        type: z.enum(["shape", "connector", "text", "group"]).describe("Element type"),
        ...surfaceElementFieldSchemas,
      },
    },
    addSurfaceElementHandler as any
  );

  server.registerTool(
    "add_surface_elements",
    {
      title: "Add Surface Elements",
      description:
        "Add many shapes, connectors, texts or groups to the edgeless canvas in ONE atomic write. Pass one item for a single element. An item can have a `key`: a local name that LATER connectors may use as sourceId/targetId, so a whole diagram needs one call. Other endpoint ids must exist in the surface or document blocks. Invalid items, duplicate keys or forward references reject the whole call. Returns each element's id in input order.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        elements: z.array(z.object({
          key: z.string().optional().describe("Local name usable as sourceId/targetId by later connectors in this batch."),
          type: z.enum(["shape", "connector", "text", "group"]).describe("Element type"),
          ...surfaceElementFieldSchemas,
        })).min(1).max(200),
      },
    },
    addSurfaceElementsHandler as any
  );

  server.registerTool(
    "update_surface_elements",
    {
      title: "Update Surface Elements",
      description:
        "Partially update many surface elements in ONE atomic write. Pass one item for a single element. A missing element rejects the whole call. Returns per-element changed/ignored lists.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        updates: z.array(z.object({
          elementId: z.string().min(1).describe("Element ID to update"),
          ...surfaceElementFieldSchemas,
        })).min(1).max(200),
      },
    },
    updateSurfaceElementsHandler as any
  );

  server.registerTool(
    "list_surface_elements",
    {
      title: "List Surface Elements",
      description:
        "List all shape/connector/text/group elements on the AFFiNE edgeless canvas surface. Returns raw xywh strings plus parsed {x,y,width,height} bounds, with Y.Text fields serialized to plain strings. Optional filters by element type or id.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        type: z
          .enum(["shape", "connector", "text", "group"])
          .optional()
          .describe("Filter by element type"),
        elementId: z.string().optional().describe("Filter to a single element id"),
        compact: z.boolean().optional().describe("Return only id, type, index, geometry, text and links per element (no style data) to keep large canvases cheap to read."),
      },
    },
    listSurfaceElementsHandler as any
  );

  server.registerTool(
    "update_surface_element",
    {
      title: "Update Surface Element",
      description:
        "Partially update a surface element by id. x/y/width/height merge with the current bounds. A connector position update keeps its bound element. Pass an empty sourceId or targetId with an absolute position to unbind that endpoint. text/label/title replace their Y.Text. Inapplicable fields appear in the ignored list.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        elementId: z.string().min(1).describe("Element ID to update"),
        ...surfaceElementFieldSchemas,
      },
    },
    updateSurfaceElementHandler as any
  );

  server.registerTool(
    "delete_surface_element",
    {
      title: "Delete Surface Element",
      description:
        "Delete a surface element by id. Deleting a native mindmap also deletes all of its node shapes (reported in deletedNodes). Set pruneConnectors=true to also delete any connectors whose source or target referenced the deleted element.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        elementId: z.string().min(1).describe("Element ID to delete"),
        pruneConnectors: z
          .boolean()
          .optional()
          .describe("Also delete connectors referencing this element (default false)"),
      },
    },
    deleteSurfaceElementHandler as any
  );

  server.registerTool(
    "update_frame_children",
    {
      title: "Update Frame Children",
      description:
        "Replace a frame block's contents wholesale. Accepts ids of surface elements (shapes/connectors/groups) AND edgeless blocks (notes/frames/edgeless-text) — all go into BlockSuite's prop:childElementIds map, matching what the editor writes when you drag members into a frame. Dragging the frame drags every owned member. Ids that don't resolve come back under 'missing'. By default the frame is resized to fit its new contents (plus padding + title band); set resizeToFit=false to leave xywh untouched. Pass `[]` to clear ownership (resize is skipped in that case).",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        blockId: z.string().min(1).describe("Frame block id (flavour affine:frame)."),
        childElementIds: z
          .array(z.string())
          .describe("Full list of ids the frame should own/contain. Replaces any existing ownership."),
        resizeToFit: z
          .boolean()
          .optional()
          .describe("If true (default), recompute xywh from the union of resolvable child bounds + padding + title band. Set to false to preserve the frame's current box (useful when you want ownership-only edits or manual positioning)."),
        padding: z
          .number()
          .int()
          .optional()
          .describe("Padding (px) used when resizeToFit is true (default 40). Ignored when resizeToFit=false."),
      },
    },
    updateFrameChildrenHandler as any
  );

  server.registerTool(
    "update_edgeless_block",
    {
      title: "Update Edgeless Block",
      description:
        "Partially update a note/frame/edgeless-text/image block by id. x/y/width/height merge with current prop:xywh (move without resizing, or vice versa). background replaces prop:background (AFFiNE token or `{light, dark}` hex object); edgeless-text and image blocks have no background and report it under `ignored`. Fields that don't apply to the block's flavour come back under `ignored`.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        blockId: z.string().min(1).describe("Block id (flavour affine:note/affine:frame/affine:edgeless-text/affine:image)."),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        background: z
          .union([
            z.string(),
            z.object({ light: z.string().optional(), dark: z.string().optional() }),
          ])
          .optional()
          .describe("Note/frame only. Prefer `--affine-note-background-<color>` or `{light, dark}` hex."),
      },
    },
    updateEdgelessBlockHandler as any
  );

  server.registerTool(
    "update_block",
    {
      title: "Update Block",
      description:
        "Partially update one paragraph, heading, quote, list, code, or callout block while preserving its block id. Omitted fields remain unchanged. Callout text edits target the first child paragraph. Paragraph/heading/quote conversions preserve ids; cross-flavour conversions are rejected. Returns the resulting document revision for the next expectedRevision check. Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        ...BlockEditSchema,
      },
    },
    withWriteResponse("update_block", updateBlocksHandler) as any
  );

  server.registerTool(
    "update_blocks",
    {
      title: "Update Blocks",
      description: "Edit one or more paragraph, heading, quote, list, code, or callout blocks in one document. Each block id must be unique. A callout and its first child paragraph cannot both receive text edits in the same batch. Invalid edits reject the whole batch. Returns per-block results in input order and the resulting revision.",
      inputSchema: {
        return: ReturnMode.describe("full (default), after omits previous block snapshots, minimal returns ok, blockIds, and revision."),
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        updates: z.array(z.object(BlockEditSchema).strict()).min(1).max(200).describe(
          "One to 200 partial edits. Omitted fields stay unchanged."
        ),
      },
    },
    withWriteResponse("update_blocks", updateBlocksHandler) as any
  );

  server.registerTool(
    "update_table_cell",
    {
      title: "Update Table Cell",
      description:
        "Replace one cell in an AFFiNE table by zero-based row and column while preserving rich-text attributes and the table's header bold formatting.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        blockId: z.string().min(1).describe("Table block id (flavour affine:table)."),
        row: z.number().int().min(0).describe("Zero-based table row."),
        column: z.number().int().min(0).describe("Zero-based table column."),
        text: RichTextInput.describe('Replacement cell text as plain text or a delta array. For LinkedPage references, set insert to one ASCII space and pass the pageId in reference attributes; visible labels are resolved by AFFiNE.'),
      },
    },
    updateTableCellHandler as any
  );

  server.registerTool(
    "update_table_column_widths",
    {
      title: "Update Table Column Widths",
      description:
        "Set every column width in an AFFiNE table while preserving rows and cell content. Pass null for a column to restore AFFiNE's automatic width.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        blockId: z.string().min(1).describe("Table block id (flavour affine:table)."),
        widths: z.array(
          z.union([
            z.number().finite().min(TABLE_COLUMN_MIN_WIDTH).max(TABLE_COLUMN_MAX_WIDTH),
            z.null(),
          ])
        ).min(1).describe(
          "Widths in pixels, in current column order. Provide exactly one entry per column; null restores automatic width."
        ),
      },
    },
    updateTableColumnWidthsHandler as any
  );

  server.registerTool(
    "move_block",
    {
      title: "Move Block",
      description:
        "Move an existing block without changing its id. Reuses append_block placement semantics and rejects document-root moves, cycles and shared subtrees. Rows with stored cells can only move within their own database. Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        blockId: z.string().min(1).describe("Block id to move."),
        placement: z.object({
          parentId: z.string().optional(),
          afterBlockId: z.string().optional(),
          beforeBlockId: z.string().optional(),
          index: z.number().int().min(0).optional(),
        }).describe("Destination parent or position, using append_block placement semantics."),
      },
    },
    withWriteResponse("move_block", moveBlockHandler) as any
  );

  server.registerTool(
    "delete_block",
    {
      title: "Delete Block",
      description:
        "Delete a block by id and return snapshots of the removed content. Removes descendants and unlinks from the parent's sys:children by default; set deleteChildren=false to keep descendants orphaned (for re-parenting), or pruneConnectors=true to also drop surface connectors referencing any deleted id. Protects page and surface roots and shared subtrees. Use delete_database_row for rows with stored cells. Set return to after or minimal to reduce response detail; omitted return keeps the full response.",
      inputSchema: {
        return: ReturnMode,
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        blockId: z.string().min(1).describe("Block id to delete."),
        deleteChildren: z.boolean().optional().describe("Also delete descendants (default true)."),
        pruneConnectors: z.boolean().optional().describe("Also delete connectors bound to any deleted id (default false)."),
      },
    },
    withWriteResponse("delete_block", deleteBlockHandler) as any
  );

  server.registerTool(
    "get_edgeless_canvas",
    {
      title: "Get Edgeless Canvas",
      description:
        "Read the full edgeless canvas: all edgeless-positioned blocks (notes, frames, edgeless-text, images, attachments) with their xywh (images and attachments also carry blobUri for get_blob), plus all surface elements (shapes, connectors, text, groups). Includes aggregate bounding box and per-type element counts. Use this when you need to understand canvas layout end-to-end before placing new elements.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Workspace ID (optional if default set)"),
        docId: DocId.describe("Document ID"),
        compact: z.boolean().optional().describe("Return only id, type, index, geometry, text and links per surface element (no style data) to keep large canvases cheap to read."),
      },
    },
    getEdgelessCanvasHandler as any
  );
}
