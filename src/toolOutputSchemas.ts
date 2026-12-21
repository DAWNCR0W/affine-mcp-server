import { z, type ZodType } from "zod/v4";

import { OPERATION_STATES, OPERATION_TOOLS } from "./operations.js";
import { type ToolName } from "./toolSurface.js";
import { minimalWriteResponseIdField, TEXT_ALIGN_VALUES, WRITE_RESPONSE_TOOLS } from "./util/responseViews.js";

type FieldKind =
  | "string"
  | "number"
  | "boolean"
  | "nullableString"
  | "nullableNumber"
  | "nullableBoolean"
  | "stringArray"
  | "unknownArray"
  | "blockMatchArray"
  | "blockUpdateResultArray"
  | "workspaceArray"
  | "object"
  | "nullableObject"
  | "icon"
  | "null"
  | "unknown";

type OutputSpec = {
  fields: Record<string, FieldKind>;
  optionalFields?: Record<string, FieldKind>;
  optional?: boolean;
  requiredFields?: string[];
  errorEnvelope?: boolean;
};

/** Builds a top-level tool output specification. */
const spec = (fields: OutputSpec["fields"], optional = false, requiredFields?: string[]): OutputSpec =>
  ({ fields, optional, requiredFields });

/** Builds the shared mutation-receipt fields plus tool-specific fields. */
const receipt = (fields: OutputSpec["fields"], optional = false): OutputSpec =>
  spec({ kind: "string", ok: "boolean", ...fields }, optional, optional ? ["kind", "ok"] : undefined);

/** Marks a tool output as supporting the shared structured error envelope. */
const fallible = (outputSpec: OutputSpec, optionalFields?: OutputSpec["fields"]): OutputSpec =>
  ({ ...outputSpec, optionalFields, errorEnvelope: true });

const documentCreationFailureFields: OutputSpec["fields"] = {
  status: "string",
  requiresManualRepair: "boolean",
  stage: "string",
  contentPersisted: "nullableBoolean",
  metadataPersisted: "nullableBoolean",
  recoveryGuidance: "string",
};

/**
 * Top-level fields advertised for each tool result. Complex AFFiNE payloads are
 * intentionally typed as objects/arrays here while their stable top-level
 * contract remains explicit. Schemas are passthrough so newly-added AFFiNE
 * fields remain backward compatible until they are promoted into this map.
 */
const OUTPUT_SPECS = {
  prepare_external_import: fallible(spec({ kind: "string", provider: "string", nextTool: "string", count: "number", warnings: "stringArray" }), { documents: "unknownArray", rows: "unknownArray", keyColumn: "string" }),
  restore_workspace_backup: fallible(spec({ ok: "boolean", status: "string", workspaceId: "string", sourceWorkspaceId: "string", manifestSha256: "string", documentCount: "number", blobCount: "number", documents: "unknownArray", warnings: "stringArray" })),
  validate_workspace_backup: fallible(spec({ ok: "boolean", sourceWorkspaceId: "string", manifestSha256: "string", documentCount: "number", blobCount: "number", sizeBytes: "number" })),
  backup_workspace: fallible(spec({ ok: "boolean", workspaceId: "string", manifestSha256: "string", documentCount: "number", blobCount: "number", sizeBytes: "number", bundle: "object" })),
  audit_workspace: fallible(spec({ workspaceId: "string", coverage: "object", documents: "unknownArray", duplicateTitles: "unknownArray", duplicateContent: "unknownArray", incomingBacklinks: "unknownArray", referenceIssues: "unknownArray", orphanCandidates: "unknownArray", cleanupPlan: "stringArray", warnings: "stringArray" })),
  semantic_search: fallible(spec({ workspaceId: "string", model: "object", coverage: "object", results: "unknownArray", warnings: "stringArray" })),
  get_operation_status: fallible(spec({ operationId: "string", state: "string" }), { tool: "string", startedAt: "string", finishedAt: "string", receipt: "object", recoveryGuidance: "string" }),
  revert_doc_snapshot: fallible(spec({ ok: "boolean", status: "string", workspaceId: "string", docId: "string", snapshotId: "string", revision: "string", snapshotRevision: "string", changed: "boolean" })),
  create_doc_snapshot: fallible(spec({ ok: "boolean", snapshotId: "string", workspaceId: "string", docId: "string", revision: "string", sha256: "string", sizeBytes: "number", expiresAt: "string" })),
  auto_layout_canvas: fallible(spec({ mode: "string", workspaceId: "string", docId: "string", revision: "string", direction: "string", nodes: "unknownArray", edges: "unknownArray", warnings: "stringArray" })),
  mermaid_to_canvas: fallible(spec({ mode: "string", workspaceId: "string", docId: "string", revision: "string", direction: "string", nodes: "unknownArray", edges: "unknownArray", warnings: "stringArray" })),
  export_database_csv: fallible(spec({ docId: "string", databaseBlockId: "string", columns: "stringArray", rowCount: "number", csv: "string" })),
  import_database_csv: fallible(spec({ docId: "string", databaseBlockId: "string", keyColumnId: "string", dryRun: "boolean", created: "number", updated: "number", unchanged: "number", rows: "unknownArray", revision: "string" })),
  upsert_database_rows: fallible(spec({ docId: "string", databaseBlockId: "string", keyColumnId: "string", dryRun: "boolean", created: "number", updated: "number", unchanged: "number", rows: "unknownArray", revision: "string" })),
  verify_doc_changes: fallible(spec({ workspaceId: "string", docId: "string", revision: "string", revisionMatches: "nullableBoolean", verified: "boolean", checks: "unknownArray", warnings: "stringArray" })),
  replace_section: fallible(spec({ workspaceId: "string", docId: "string", revision: "nullableString", changes: "unknownArray", changedCount: "number", warnings: "stringArray", verified: "boolean" })),
  patch_doc_markdown: fallible(spec({ workspaceId: "string", docId: "string", revision: "nullableString", changes: "unknownArray", changedCount: "number", warnings: "stringArray", verified: "boolean" })),
  preview_doc_changes: fallible(spec({ workspaceId: "string", docId: "string", revision: "string", changes: "unknownArray", changedCount: "number", warnings: "stringArray" })),
  search_workspace: fallible(spec({ workspaceId: "string", mode: "string", coverage: "object", results: "unknownArray", warnings: "unknownArray" }), { status: "string", indexStatus: "string" }),
  native_search: fallible(spec({ workspaceId: "string", retrievalMode: "string", hits: "unknownArray" }), { degradedReason: "nullableString", coverage: "object", warnings: "stringArray" }),
  native_read_document: fallible(spec({ workspaceId: "string", docId: "string", markdown: "string" })),
  native_capabilities: fallible(spec({ workspaceId: "string", tools: "unknownArray" })),
  add_mindmap_node: fallible(spec({ nodeId: "string", ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  create_mindmap: fallible(spec({ nodeId: "string", ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  get_mindmap: fallible(spec({ ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray" }), { offset: "number", limit: "number", hasMore: "boolean", nextOffset: "nullableNumber" }),
  reparent_mindmap_node: fallible(spec({ nodeId: "string", ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  set_mindmap_layout: fallible(spec({ ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  set_mindmap_lock: fallible(spec({ ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  set_mindmap_style: fallible(spec({ ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  update_mindmap_node: fallible(spec({ nodeId: "string", ok: "boolean", workspaceId: "string", docId: "string", surfaceBlockId: "string", mindmapId: "string", rootId: "string", layout: "string", layoutType: "number", style: "number", locked: "boolean", lockedBySelf: "boolean", lockedByAncestor: "boolean", nodeCount: "number", nodes: "unknownArray", supportedLayouts: "stringArray", revision: "string" })),
  add_database_column: spec({ added: "boolean", columnId: "string", name: "string", type: "string", revision: "string" }),
  add_database_row: spec({ added: "boolean", rowBlockId: "string", databaseBlockId: "string", cellCount: "number", linkedDocId: "nullableString", revision: "string" }),
  add_database_rows: spec({ added: "number", rowBlockIds: "stringArray", databaseBlockId: "string", revision: "string" }),
  delete_database_column: fallible(spec({ ok: "boolean", blockId: "string", columnId: "string", revision: "string" })),
  update_database_column: fallible(spec({ ok: "boolean", blockId: "string", columnId: "string", revision: "string" })),
  update_database_view: fallible(spec({ ok: "boolean", blockId: "string", viewId: "string", revision: "string" })),
  add_database_view: spec({ added: "boolean", viewId: "string", name: "string", mode: "string", groupBy: "nullableString", totalViews: "number", revision: "string" }),
  add_doc_to_collection: spec({ id: "string", name: "string", rules: "object", allowList: "stringArray" }),
  add_organize_link: spec({ id: "string", parentId: "nullableString", type: "string", data: "string", index: "string" }),
  add_surface_element: spec({ added: "boolean", elementId: "string", type: "string", surfaceBlockId: "string", ignored: "stringArray", revision: "string" }),
  update_surface_elements: spec({ updated: "number", updates: "unknownArray", surfaceBlockId: "string", revision: "string" }),
  add_surface_elements: spec({ added: "number", elements: "unknownArray", surfaceBlockId: "string", revision: "string" }),
  add_tag_to_doc: spec({ workspaceId: "string", docId: "string", tag: "string", added: "boolean", tags: "stringArray", docMetaSynced: "boolean", warning: "nullableString" }),
  analyze_doc_fidelity: spec({ docId: "string", exists: "boolean", unsupportedBlocks: "unknownArray", conditionallyRiskyBlocks: "unknownArray" }),
  append_block: receipt({ workspaceId: "nullableString", docId: "string", appended: "boolean", blockId: "string", flavour: "string", type: "nullableString", blockType: "nullableString", normalizedType: "string", legacyType: "nullableString", revision: "string" }),
  append_markdown: receipt({ workspaceId: "string", docId: "string", appended: "boolean", appendedCount: "number", blockIds: "stringArray", warnings: "stringArray", lossy: "boolean", stats: "object", revision: "string" }),
  append_semantic_section: spec({ workspaceId: "string", docId: "string", noteId: "string", sectionTitle: "string", sectionHeadingId: "string", afterSectionTitle: "nullableString", blockIds: "stringArray", appendedCount: "number", revision: "string" }),
  cleanup_blobs: fallible(receipt({ status: "string", success: "boolean", workspaceId: "string", blobsReleased: "boolean" }, true)),
  clear_doc_property: spec({ workspaceId: "string", docId: "string", propertyId: "string", cleared: "boolean" }),
  compose_database_from_intent: spec({ workspaceId: "string", docId: "string", intent: "string", title: "string", databaseBlockId: "string", primaryViewId: "nullableString", viewIds: "stringArray", columnIds: "stringArray", rowBlockIds: "stringArray", columns: "unknownArray", views: "unknownArray", warnings: "stringArray", lossy: "boolean", stats: "object", revision: "string" }),
  create_collection: spec({ id: "string", name: "string", rules: "object", allowList: "stringArray" }),
  create_comment: receipt({ workspaceId: "string", docId: "string", commentId: "string", id: "string", comment: "object" }),
  create_custom_property: spec({ workspaceId: "string", propertyId: "string", name: "string", type: "string", index: "string", created: "boolean" }),
  create_doc: fallible(receipt({ workspaceId: "string", docId: "string", title: "string", parentDocId: "nullableString", linkedToParent: "boolean", folderId: "nullableString", folderLinked: "boolean", folderNodeId: "nullableString", warnings: "stringArray" }), documentCreationFailureFields),
  create_doc_from_markdown: fallible(receipt({ workspaceId: "string", docId: "string", title: "string", parentDocId: "nullableString", linkedToParent: "boolean", folderId: "nullableString", folderLinked: "boolean", folderNodeId: "nullableString", warnings: "stringArray", lossy: "boolean", stats: "object" }), documentCreationFailureFields),
  create_folder: spec({ id: "string", parentId: "nullableString", type: "string", data: "string", index: "string", storageDocId: "string" }),
  create_semantic_page: fallible(spec({ workspaceId: "string", docId: "string", title: "string", pageType: "string", pageId: "string", noteId: "string", sectionCount: "number", sectionHeadingIds: "stringArray", blockIds: "stringArray", parentLinked: "boolean", warnings: "stringArray" }), documentCreationFailureFields),
  create_tag: spec({ workspaceId: "string", tag: "string", created: "boolean" }),
  create_workspace: fallible(receipt({ workspaceId: "string", id: "string", name: "string", avatar: "string", firstDocId: "string", syncStatus: "string", status: "string", message: "string", url: "string", error: "string", requiresManualRepair: "boolean", recoveryGuidance: "string" }, true)),
  create_workspace_blueprint: spec({ workspaceId: "string", rootFolderId: "string", rootFolderName: "string", childFolders: "unknownArray", childFolderCount: "number", storageDocId: "string" }),
  current_user: spec({ id: "string", name: "string", email: "string", emailVerified: "boolean", avatarUrl: "nullableString", disabled: "boolean" }),
  delete_blob: fallible(receipt({ status: "string", success: "boolean", key: "string", workspaceId: "string", permanently: "boolean", deleted: "boolean" }, true)),
  delete_block: spec({ deleted: "boolean", blockId: "string", reason: "string", deletedIds: "stringArray", deletedBlock: "nullableObject", deletedBlocks: "unknownArray", prunedConnectors: "stringArray", revision: "string" }, true, ["deleted", "blockId", "revision"]),
  delete_collection: spec({ success: "boolean", collectionId: "string" }),
  delete_comment: fallible(receipt({ commentId: "string", id: "string", success: "boolean" })),
  delete_custom_property: spec({ workspaceId: "string", propertyId: "string", name: "string", deleted: "boolean" }),
  delete_database_row: spec({ deleted: "boolean", rowBlockId: "string", databaseBlockId: "string", revision: "string" }),
  delete_doc: fallible(spec({ kind: "string", ok: "boolean", workspaceId: "string", docId: "string", deleted: "boolean", status: "string", contentAbsenceVerified: "boolean", revision: "nullableString" }, true, ["kind", "ok", "workspaceId", "docId", "deleted"])),
  delete_folder: spec({ success: "boolean", deletedIds: "stringArray" }),
  delete_organize_link: spec({ success: "boolean", nodeId: "string" }),
  delete_surface_element: spec({ deleted: "boolean", elementId: "string", reason: "string", deletedNodes: "stringArray", prunedConnectors: "stringArray", revision: "string" }, true, ["deleted", "elementId", "revision"]),
  delete_tag: spec({ workspaceId: "string", tag: "string", tagId: "string", value: "string", deleted: "boolean", affectedDocs: "number", docMetaSynced: "number", warnings: "stringArray" }),
  delete_workspace: fallible(spec({ kind: "string", ok: "boolean", workspaceId: "string", id: "string", deleted: "boolean", success: "boolean", message: "string", error: "string" }, true, ["kind", "ok"])),
  export_doc_markdown: spec({ docId: "string", title: "nullableString", tags: "stringArray", exists: "boolean", markdown: "string", warnings: "stringArray", lossy: "boolean", stats: "object" }),
  export_with_fidelity_report: spec({ docId: "string", exists: "boolean", markdown: "string", fidelity: "object" }),
  find_doc_by_title: spec({ query: "string", caseInsensitive: "boolean", matches: "unknownArray", workspaceDocCount: "number", truncated: "boolean" }),
  get_capabilities: spec({ server: "object", docs: "object" }),
  get_collection: spec({ id: "string", name: "string", rules: "object", allowList: "stringArray" }),
  get_doc: spec({ id: "string", value: "null" }, true),
  get_doc_icon: receipt({ workspaceId: "string", docId: "string", icon: "icon", hasIcon: "boolean" }),
  get_edgeless_canvas: spec({ docId: "string", exists: "boolean", surfaceBlockId: "nullableString", edgelessBlocks: "unknownArray", surfaceElements: "unknownArray", bounds: "nullableObject", elementCounts: "object" }),
  get_folder_icon: receipt({ workspaceId: "string", folderId: "string", icon: "icon", hasIcon: "boolean" }),
  get_orphan_docs: spec({ count: "number", orphans: "unknownArray" }, true),
  get_workspace: fallible(spec({ id: "string", name: "nullableString", avatar: "nullableString", url: "string", profileStatus: "string", public: "boolean", enableAi: "boolean", createdAt: "string", permissions: "object", value: "null", error: "string" }, true)),
  inspect_template_structure: spec({ workspaceId: "string", templateDocId: "string", title: "string", tags: "stringArray", pageId: "nullableString", surfaceId: "nullableString", noteId: "nullableString", rootBlockIds: "stringArray", blockCount: "number", blocks: "unknownArray", nativeCloneSupported: "boolean", fallbackReasons: "stringArray" }),
  instantiate_template_native: fallible(spec({ workspaceId: "string", sourceTemplateDocId: "string", docId: "string", title: "string", mode: "string", nativeCloneSupported: "boolean", linkedToParent: "boolean", preservedTags: "stringArray", replacedVariableCount: "number", unresolvedVariables: "stringArray", warnings: "stringArray", blockCount: "number", rootBlockIds: "stringArray" }, true, ["workspaceId", "docId"]), documentCreationFailureFields),
  list_children: spec({ docId: "string", count: "number", children: "unknownArray" }, true),
  list_collections: spec({ items: "unknownArray" }),
  list_comments: spec({ totalCount: "number", pageInfo: "object", edges: "unknownArray" }),
  list_doc_properties: { ...spec({ workspaceId: "string", docId: "string", definitions: "unknownArray", properties: "unknownArray", orphanValues: "unknownArray" }), optionalFields: { legacy: "object", legacyUnavailable: "boolean" } },
  list_docs: spec({ totalCount: "number", pageInfo: "object", edges: "unknownArray" }),
  list_docs_by_tag: spec({ workspaceId: "string", tag: "string", ignoreCase: "boolean", totalDocs: "number", docs: "unknownArray" }),
  list_histories: spec({ items: "unknownArray" }),
  list_notifications: fallible(spec({ kind: "string", notifications: "unknownArray", pagination: "object", counts: "object", filter: "object" })),
  list_organize_nodes: spec({ workspaceId: "string", storageDocId: "string", nodes: "unknownArray" }),
  list_surface_elements: spec({ docId: "string", exists: "boolean", surfaceBlockId: "nullableString", count: "number", elements: "unknownArray" }),
  list_tags: spec({ workspaceId: "string", totalTags: "number", tags: "unknownArray" }),
  list_workspace_tree: spec({ workspaceId: "string", totalDocs: "number", rootCount: "number", tree: "unknownArray", truncated: "boolean" }, true),
  list_workspaces: fallible(spec({ items: "workspaceArray", error: "string" }, true, ["items"])),
  move_block: spec({ moved: "boolean", blockId: "string", fromParentId: "nullableString", toParentId: "string", fromIndex: "number", toIndex: "number", block: "object", revision: "string" }),
  move_doc: fallible(receipt({ workspaceId: "string", moved: "boolean", docId: "string", toParentDocId: "string", removedFromParent: "boolean" })),
  move_organize_node: spec({ id: "string", parentId: "nullableString", index: "string" }),
  publish_doc: fallible(receipt({ workspaceId: "string", docId: "string", id: "string", public: "boolean", mode: "string" })),
  read_all_notifications: fallible(spec({ kind: "string", success: "boolean", applied: "boolean", status: "string", serverResult: "nullableBoolean", message: "string" })),
  read_database_cells: spec({ rows: "unknownArray" }),
  read_database_columns: spec({ databaseBlockId: "string", title: "nullableString", rowCount: "number", columnCount: "number", titleColumnId: "nullableString", columns: "unknownArray", views: "unknownArray" }),
  get_doc_revision: spec({ docId: "string", revision: "nullableString" }, false, ["docId", "revision"]),
  read_doc: { ...spec({ docId: "string", title: "nullableString", tags: "stringArray", exists: "boolean", revision: "nullableString", blockCount: "number", blocks: "unknownArray", plainText: "string", markdown: "string" }, true, ["docId", "exists", "revision"]), optionalFields: { missingBlockIds: "stringArray", workspaceMetadataAvailable: "boolean", warning: "string" } },
  remove_doc_from_collection: spec({ id: "string", name: "string", rules: "object", allowList: "stringArray" }),
  remove_tag_from_doc: spec({ workspaceId: "string", docId: "string", tag: "string", removed: "boolean", tags: "stringArray", docMetaSynced: "boolean", warning: "nullableString" }),
  rename_folder: spec({ id: "string", name: "string" }),
  replace_doc_with_markdown: receipt({ workspaceId: "string", docId: "string", replaced: "boolean", warnings: "stringArray", lossy: "boolean", stats: "object", revision: "string" }),
  resolve_comment: fallible(receipt({ commentId: "string", id: "string", resolved: "boolean", success: "boolean" })),
  restore_doc: fallible(receipt({ status: "string", workspaceId: "string", docId: "string", title: "nullableString", changed: "boolean", previouslyInTrash: "boolean", inTrash: "boolean", trashDate: "nullableNumber", readBackVerified: "boolean" })),
  revoke_doc: fallible(receipt({ workspaceId: "string", docId: "string", id: "string", public: "boolean" })),
  search_docs: spec({ query: "string", tag: "nullableString", matchMode: "string", sortBy: "string", sortDirection: "string", limit: "number", totalCount: "number", results: "unknownArray", offset: "number", hasMore: "boolean", truncated: "boolean", nextOffset: "nullableNumber" }, true),
  set_doc_journal: spec({ workspaceId: "string", docId: "string", date: "nullableString", updated: "boolean" }),
  set_doc_property: spec({ workspaceId: "string", docId: "string", propertyId: "string", name: "string", type: "string", value: "unknown", stored: "unknown", updated: "boolean" }),
  sign_in: spec({ signedIn: "boolean" }),
  trash_doc: fallible(receipt({ status: "string", workspaceId: "string", docId: "string", title: "nullableString", changed: "boolean", previouslyInTrash: "boolean", inTrash: "boolean", trashDate: "nullableNumber", readBackVerified: "boolean" })),
  edit_block_text: spec({ updated: "boolean", blockId: "string", revision: "string" }),
  find_blocks: spec({ blocks: "blockMatchArray", revision: "nullableString" }),
  update_block: spec({ updated: "boolean", blockId: "string", changed: "stringArray", previous: "object", block: "object", revision: "string" }),
  update_blocks: spec({ updated: "number", results: "blockUpdateResultArray", revision: "string" }),
  update_collection: spec({ id: "string", name: "string", rules: "object", allowList: "stringArray" }),
  update_collection_rules: spec({ workspaceId: "string", collectionId: "string", rules: "object", allowList: "stringArray", matchedDocIds: "stringArray", matchedCount: "number" }),
  update_comment: fallible(receipt({ commentId: "string", id: "string", success: "boolean" })),
  update_database_row: spec({ updated: "boolean", rowBlockId: "string", cellCount: "number", revision: "string" }),
  update_database_rows: spec({ updated: "number", rowBlockIds: "stringArray", revision: "string" }),
  update_doc_icon: receipt({ workspaceId: "string", docId: "string", icon: "icon", cleared: "boolean" }),
  update_doc_title: receipt({ workspaceId: "string", updated: "boolean", docId: "string", title: "string", revision: "nullableString" }),
  update_edgeless_block: spec({ updated: "boolean", blockId: "string", flavour: "string", changed: "stringArray", ignored: "stringArray", revision: "string" }),
  update_folder_icon: receipt({ workspaceId: "string", folderId: "string", icon: "icon", cleared: "boolean" }),
  update_frame_children: spec({ updated: "boolean", blockId: "string", flavour: "string", ownedIds: "stringArray", missing: "stringArray", resized: "boolean", xywh: "object", revision: "string" }, true, ["updated", "blockId", "revision"]),
  update_profile: fallible(spec({ id: "string", name: "string", avatarUrl: "nullableString", error: "string" }, true, ["id"])),
  update_settings: fallible(spec({ success: "boolean", error: "string" }, true, ["success"])),
  update_surface_element: spec({ updated: "boolean", elementId: "string", type: "nullableString", changed: "stringArray", ignored: "stringArray", revision: "string" }),
  delete_table_column: fallible(spec({ ok: "boolean", blockId: "string", index: "number", columnId: "string", revision: "string" })),
  delete_table_row: fallible(spec({ ok: "boolean", blockId: "string", index: "number", rowId: "string", revision: "string" })),
  insert_table_column: fallible(spec({ ok: "boolean", blockId: "string", index: "number", columnId: "string", revision: "string" })),
  add_table_rows: spec({ added: "number", blockId: "string", index: "number", rowIds: "stringArray", rowCount: "number", columnCount: "number", revision: "string" }),
  update_table_cell: spec({ updated: "boolean", blockId: "string", row: "number", column: "number", rowId: "string", columnId: "string", previous: "object", cell: "object", revision: "string" }),
  update_table_column_widths: spec({ updated: "boolean", blockId: "string", rowCount: "number", columnCount: "number", columnIds: "stringArray", changedColumns: "unknownArray", previous: "object", table: "object", revision: "string" }),
  update_workspace: fallible(spec({ kind: "string", ok: "boolean", workspaceId: "string", id: "string", error: "string" }, true, ["kind", "ok"])),
  get_blob: fallible(spec({ workspaceId: "string", key: "string", contentType: "string", size: "number", sha256: "string", path: "string", error: "string" }, true, ["key"])),
  upload_blob: fallible(spec({ id: "string", key: "string", workspaceId: "string", filename: "string", contentType: "string", source: "string", encoding: "string", size: "number", uploadedAt: "string", error: "string" }, true, ["id", "key"])),
} satisfies Record<ToolName, OutputSpec>;

/** Canonical tools whose handlers can return the shared structured error envelope. */
export const TOOLS_WITH_ERROR_OUTPUT = Object.freeze(
  Object.keys(OUTPUT_SPECS) as ToolName[],
);

/** Converts a compact field kind into its runtime Zod schema. */
function fieldSchema(kind: FieldKind): ZodType {
  switch (kind) {
    case "string": return z.string();
    case "number": return z.number();
    case "boolean": return z.boolean();
    case "nullableString": return z.string().nullable();
    case "nullableNumber": return z.number().nullable();
    case "nullableBoolean": return z.boolean().nullable();
    case "stringArray": return z.array(z.string());
    case "unknownArray": return z.array(z.unknown());
    case "blockMatchArray": return z.array(z.object({
      id: z.string(),
      flavour: z.string().nullable(),
      type: z.string().nullable(),
      parentId: z.string().nullable(),
      snippet: z.string().max(160),
      textAlign: z.enum(TEXT_ALIGN_VALUES).optional(),
    }).strict());
    case "blockUpdateResultArray": return z.array(z.object({
      blockId: z.string(),
      updated: z.boolean(),
      changed: z.array(z.string()),
      previous: z.record(z.string(), z.unknown()).optional(),
      block: z.record(z.string(), z.unknown()),
    }).passthrough());
    case "workspaceArray": return z.array(z.object({
      id: z.string(),
      name: z.string().nullable(),
      avatar: z.string().nullable(),
      url: z.string(),
      profileStatus: z.enum(["available", "unavailable", "skipped"]),
    }).passthrough());
    case "object": return z.record(z.string(), z.unknown());
    case "nullableObject": return z.record(z.string(), z.unknown()).nullable();
    case "icon": return z.union([
      z.string(),
      z.object({ type: z.literal("emoji"), unicode: z.string() }),
      z.object({ type: z.enum(["affine-icon", "icon"]), name: z.string(), color: z.string().optional() }),
      z.null(),
    ]);
    case "null": return z.null();
    case "unknown": return z.unknown();
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unhandled FieldKind: ${exhaustive}`);
    }
  }
}

// Zod v4 bundled with Zod 3 retains metadata schemas in a process-wide Map.
// Share the immutable tool schemas so HTTP session churn cannot grow it.
const outputSchemas = new Map<string, ReturnType<typeof createToolOutputSchema>>();
const operationState = z.enum(OPERATION_STATES);
const operationReceipt = z.object({
  operationId: z.string(),
  state: operationState,
  tool: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  receipt: z.record(z.string(), z.unknown()).optional(),
  recoveryGuidance: z.string().optional(),
}).optional();

/** Returns the declared structured-result schema for a canonical MCP tool. */
export function toolOutputSchemaFor(name: string) {
  const cached = outputSchemas.get(name);
  if (cached) return cached;
  const schema = createToolOutputSchema(name);
  if (schema) outputSchemas.set(name, schema);
  return schema;
}

/** Build one stateless schema graph with matching validation and advertised branches. */
function createToolOutputSchema(name: string) {
  if (!Object.hasOwn(OUTPUT_SPECS, name)) return undefined;
  const outputSpec = OUTPUT_SPECS[name as ToolName];
  if (!outputSpec) return undefined;

  const successShape: Record<string, ZodType> = {};
  for (const [field, kind] of Object.entries(outputSpec.fields)) {
    const schema = fieldSchema(kind);
    successShape[field] = outputSpec.optional && !outputSpec.requiredFields?.includes(field) ? schema.optional() : schema;
  }
  for (const [field, kind] of Object.entries(outputSpec.optionalFields || {})) {
    successShape[field] = fieldSchema(kind).optional();
  }
  if (name === "read_doc") successShape.totalBlockCount = z.number().int().nonnegative();
  if (name === "export_doc_markdown") successShape.truncated = z.boolean().optional();
  if (name === "read_database_cells" || name === "export_database_csv") {
    successShape.offset = z.number().int().nonnegative().optional();
    successShape.limit = z.number().int().positive().optional();
    successShape.totalCount = z.number().int().nonnegative().optional();
    successShape.hasMore = z.boolean().optional();
    successShape.nextOffset = z.number().int().nonnegative().nullable().optional();
    successShape.pageRevision = z.string().regex(/^[a-f0-9]{64}$/).optional();
  }
  if (name === "get_operation_status") successShape.state = operationState;
  if (OPERATION_TOOLS.has(name)) successShape.operation = operationReceipt;
  const shape: Record<string, ZodType> = Object.fromEntries(
    Object.entries(successShape).map(([field, schema]) => [field, schema.optional()]),
  );
  shape.ok = z.boolean().optional();
  shape.error ??= z.string().optional();
  shape.code = z.string().optional();
  shape.causeCode = z.string().optional();
  shape.retryable = z.boolean().optional();
  shape.recoveryGuidance = z.string().optional();
  shape.details = z.record(z.string(), z.unknown()).optional();
  if (name === "update_database_row") shape.blockId = z.string().optional();
  const success = z.object({
    ...successShape,
    ok: successShape.ok && !successShape.ok.isOptional() ? z.literal(true) : z.literal(true).optional(),
  }).passthrough();
  const error = z.object({
    ...shape, ok: z.literal(false), error: z.string(), code: z.string(), retryable: z.boolean(),
  }).passthrough();
  let alternatives;
  let advertisedBranches;
  if (name === "get_capabilities") {
    const summary = z.object({
      server: z.object({
        profile: z.string(),
        enabledCount: z.number().int().nonnegative(),
        supportedCount: z.number().int().nonnegative(),
      }).strict(),
    }).strict();
    advertisedBranches = [success, summary, error];
    alternatives = z.union(advertisedBranches);
  } else if (name === "delete_doc") {
    const verifiedDeletion = success.extend({
      status: z.enum(["deleted", "already_absent"]),
      contentAbsenceVerified: z.literal(true),
      revision: z.null(),
    });
    const partialDeletion = success.extend({
      status: z.literal("partial"),
      contentAbsenceVerified: z.literal(false),
      revision: z.never().exactOptional(),
    });
    const deletionError = error.extend({ revision: z.never().exactOptional() });
    advertisedBranches = [verifiedDeletion, partialDeletion, deletionError];
    alternatives = z.union(advertisedBranches);
  } else if (WRITE_RESPONSE_TOOLS.includes(name as typeof WRITE_RESPONSE_TOOLS[number])) {
    const idField = minimalWriteResponseIdField(name);
    const minimal = z.object({
      ok: z.literal(true),
      [idField]: idField === "blockId" ? z.string() : z.array(z.string()),
      revision: z.string(),
      ...(OPERATION_TOOLS.has(name) ? { operation: operationReceipt } : {}),
    }).strict();
    const afterShape: Record<string, ZodType> = { ...successShape, ok: success.shape.ok };
    if (name === "update_block") delete afterShape.previous;
    if (name === "move_block") {
      delete afterShape.fromParentId;
      delete afterShape.fromIndex;
    }
    const after = z.object(afterShape).passthrough();
    advertisedBranches = name === "update_blocks" ? [success, minimal, error] : [success, after, minimal, error];
    alternatives = z.union(advertisedBranches);
  } else {
    advertisedBranches = [success, error];
    alternatives = z.union([success, error]);
  }
  // The SDK requires an object. Zod v4 keeps refinements on that object; metadata
  // advertises the same branches to clients. Root properties already type every field.
  const anyOf = advertisedBranches.map(branch => {
    const json = z.toJSONSchema(branch);
    return name === "get_capabilities" || name === "delete_doc" || WRITE_RESPONSE_TOOLS.includes(name as typeof WRITE_RESPONSE_TOOLS[number])
      ? { required: json.required, properties: json.properties, additionalProperties: json.additionalProperties }
      : { required: json.required, properties: { ok: json.properties?.ok } };
  });
  return z.object(shape).passthrough()
    .refine(value => alternatives.safeParse(value).success, "Expected a complete success result or a structured error")
    .meta({ anyOf });
}
