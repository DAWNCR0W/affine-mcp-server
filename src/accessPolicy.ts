import { parseDatabaseCsv, unescapeDatabaseCsvText } from "./databaseSyncCsv.js";
import { parseMarkdownToOperations } from "./markdown/parse.js";
import { normalizeBlockUrl } from "./urlSafety.js";
import { ToolFailure } from "./util/mcp.js";

// Keep the admission list explicit. A new tool can bypass related scopes if it
// reaches another document, uses a global identifier, or calls a different target.
const documentTools = new Set([
  "add_database_column", "add_database_row", "add_database_rows", "add_database_view",
  "add_mindmap_node", "add_surface_element", "add_surface_elements", "add_table_rows",
  "analyze_doc_fidelity", "append_block", "append_markdown", "append_semantic_section",
  "compose_database_from_intent", "delete_block", "delete_database_column",
  "delete_database_row", "delete_doc", "delete_surface_element", "delete_table_column",
  "delete_table_row", "edit_block_text", "export_doc_markdown", "export_with_fidelity_report",
  "find_blocks", "get_doc", "get_doc_icon", "get_doc_revision", "get_edgeless_canvas",
  "get_mindmap", "insert_table_column", "list_comments", "list_surface_elements", "move_block",
  "read_database_cells", "read_database_columns", "read_doc", "reparent_mindmap_node",
  "replace_doc_with_markdown", "restore_doc", "set_mindmap_layout", "set_mindmap_lock",
  "set_mindmap_style", "trash_doc", "update_block", "update_blocks",
  "update_database_column", "update_database_row", "update_database_rows", "update_database_view",
  "update_doc_icon", "update_doc_title", "update_edgeless_block", "update_frame_children",
  "update_mindmap_node", "update_surface_element", "update_surface_elements", "update_table_cell",
  "update_table_column_widths", "preview_doc_changes", "patch_doc_markdown", "replace_section",
  "verify_doc_changes", "upsert_database_rows", "import_database_csv", "export_database_csv",
  "mermaid_to_canvas", "auto_layout_canvas", "create_doc_snapshot", "revert_doc_snapshot",
  "native_read_document",
]);

const documentIdAliases = new Map([
  ["inspect_template_structure", "templateDocId"],
  ["list_histories", "guid"],
]);

const workspaceTools = new Set([
  "add_doc_to_collection", "add_organize_link", "add_tag_to_doc", "backup_workspace", "cleanup_blobs",
  "clear_doc_property", "create_collection", "create_comment", "create_custom_property",
  "create_doc", "create_doc_from_markdown", "create_folder", "create_mindmap",
  "create_semantic_page", "create_tag", "create_workspace_blueprint", "delete_blob",
  "delete_collection", "delete_custom_property", "delete_folder", "delete_organize_link",
  "delete_tag", "find_doc_by_title", "get_blob", "get_collection", "get_folder_icon",
  "get_orphan_docs", "instantiate_template_native", "list_children", "list_collections",
  "list_doc_properties", "list_docs", "list_docs_by_tag", "list_organize_nodes", "list_tags",
  "list_workspace_tree", "move_doc", "move_organize_node", "publish_doc",
  "remove_doc_from_collection", "remove_tag_from_doc", "rename_folder", "restore_workspace_backup", "revoke_doc",
  "search_docs", "set_doc_journal", "set_doc_property", "update_collection",
  "update_collection_rules", "update_folder_icon", "upload_blob",
]);

const workspaceIdAliases = new Set(["delete_workspace", "get_workspace", "update_workspace"]);

const accountTools = new Set([
  "create_workspace", "current_user", "delete_comment", "get_operation_status",
  "list_notifications", "list_workspaces",
  "read_all_notifications", "resolve_comment", "sign_in", "update_comment", "update_profile",
  "update_settings",
]);

const localTools = new Set(["get_capabilities", "prepare_external_import", "validate_workspace_backup"]);
const selectedDocumentTools = new Set(["search_workspace", "native_search", "semantic_search", "audit_workspace"]);
const requiresSelectedDocuments = new Set(["backup_workspace", "semantic_search"]);

// The native endpoint has separately configured credentials and workspace.
// Federated search may use that endpoint as well as ordinary workspace tools.
const nativeTools = new Set(["native_capabilities", "native_read_document", "native_search"]);

const documentReferenceFields = new Set([
  "docId", "docIds", "doc_ids", "documentId", "documentIds", "pageId", "pageIds",
  "templateDocId", "parentDocId", "fromParentDocId", "toParentDocId", "linkedDocId",
  "linkedDocIds", "sourceDocId", "targetDocId", "confirmDocId",
]);

const linkFields = new Set(["url", "href", "link", "sourceUrl", "targetUrl", "pageUrl", "iframeUrl"]);
const markdownFields = new Set(["markdown", "replacementMarkdown", "contentMarkdown"]);

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value !== "." && value !== ".." && !/[\s\u0000-\u001f\u007f/\\,%?#]/u.test(value);
}

function ordinaryDocumentId(value: unknown, workspaceId: string): value is string {
  return validId(value) && value !== workspaceId && !value.startsWith("db$");
}

function readList(env: NodeJS.ProcessEnv, name: string): string[] | undefined {
  const configured = env[name];
  if (configured === undefined) return;
  const values = configured.split(",").map(value => value.trim());
  if (values.some(value => !value)) {
    throw new Error(name + " must have one or more values with no empty comma-separated entry.");
  }
  return [...new Set(values)];
}

function knownTool(name: string): boolean {
  return localTools.has(name) || documentTools.has(name) || documentIdAliases.has(name)
    || workspaceTools.has(name) || workspaceIdAliases.has(name) || accountTools.has(name)
    || nativeTools.has(name) || selectedDocumentTools.has(name);
}

function workspaceTool(name: string): boolean {
  return documentTools.has(name) || documentIdAliases.has(name)
    || workspaceTools.has(name) || workspaceIdAliases.has(name) || nativeTools.has(name) || selectedDocumentTools.has(name);
}

function deny(): never {
  throw new ToolFailure("This operation is outside the configured AFFiNE access policy.", "access_denied");
}

function parseDocuments(
  env: NodeJS.ProcessEnv,
  allowedWorkspaces: Set<string> | undefined,
  defaultWorkspaceId: string | undefined,
): Map<string, Set<string>> | undefined {
  const values = readList(env, "AFFINE_ALLOWED_DOCUMENTS");
  if (!values) return;
  const soleWorkspace = allowedWorkspaces?.size === 1 ? [...allowedWorkspaces][0] : undefined;
  const implicitWorkspace = soleWorkspace ?? defaultWorkspaceId;
  const result = new Map<string, Set<string>>();
  for (const value of values) {
    const pieces = value.split("/");
    const [workspaceId, docId] = pieces.length === 1
      ? [implicitWorkspace, value]
      : pieces;
    if (pieces.length > 2 || !validId(workspaceId) || !ordinaryDocumentId(docId, workspaceId)
      || (allowedWorkspaces && !allowedWorkspaces.has(workspaceId))) {
      throw new Error("AFFINE_ALLOWED_DOCUMENTS must list ordinary workspaceId/docId pairs in permitted workspaces. A plain document ID requires a single allowed or default workspace.");
    }
    let docs = result.get(workspaceId);
    if (!docs) {
      docs = new Set();
      result.set(workspaceId, docs);
    }
    docs.add(docId);
  }
  return result;
}

function assertReferences(
  name: string, args: Record<string, unknown>, workspaceId: string, baseUrl: URL,
  allowedDocs?: Set<string>,
): void {
  const assertDoc = (docId: unknown) => {
    if (!ordinaryDocumentId(docId, workspaceId) || (allowedDocs && !allowedDocs.has(docId))) deny();
  };
  const assertLink = (link: string) => {
    const raw = link.trim();
    if (/^linkedpage:/i.test(raw)) {
      assertDoc(raw.slice("LinkedPage:".length).trim());
      return;
    }
    if (/^affine:/i.test(raw)) {
      try {
        const canonical = new URL(normalizeBlockUrl(raw, "bookmark"));
        if (canonical.hostname === "doc") {
          assertDoc(decodeURIComponent(canonical.pathname.slice(1)));
        }
      } catch {
        deny();
      }
      return;
    }
    // AFFiNE share URLs and self-hosted subpaths can name a workspace as well.
    // Only complete workspace/document paths count. Ordinary web links remain usable.
    let url: URL;
    try {
      url = new URL(raw, baseUrl);
    } catch {
      return;
    }
    // URL normalizes IDNs, case and default ports, but keeps the DNS root dot.
    const host = (u: URL) => u.hostname.replace(/\.$/, "");
    if (url.protocol !== baseUrl.protocol || url.port !== baseUrl.port || host(url) !== host(baseUrl)) return;
    const workspacePath = /(?:^|\/)(?:workspaces?|share)\/([^/]+)\/([^/]+)\/?$/u.exec(url.pathname);
    if (workspacePath) {
      try {
        if (decodeURIComponent(workspacePath[1]) !== workspaceId) deny();
        assertDoc(decodeURIComponent(workspacePath[2]));
      } catch {
        deny();
      }
    }
  };

  // A restore bundle describes the source workspace. The restore handler
  // validates its contents and remaps native references into the destination.
  const pending: Array<readonly [string, unknown]> = Object.entries(args).filter(([field]) =>
    name !== "restore_workspace_backup" || field !== "bundle",
  );
  while (pending.length) {
    const [field, value] = pending.pop()!;
    if (value == null) continue;
    if (documentReferenceFields.has(field)) {
      for (const id of Array.isArray(value) ? value : [value]) assertDoc(id);
      continue;
    }
    // The current handlers use block IDs for placement. Only document-level
    // placements and rich-text reference attributes need a second scope check.
    if (field === "workspaceId" && value !== workspaceId) deny();
    if (allowedDocs && (field === "iframeUrl" || field === "html" || field === "design")) deny();
    if (typeof value === "string") {
      if (linkFields.has(field)
        || (field === "cellValue" && /^(?:affine:|LinkedPage:|https?:\/\/|\/)/i.test(value.trim()))) {
        assertLink(value);
      }
      if (name === "import_database_csv" && field === "csv") {
        for (const row of parseDatabaseCsv(value).slice(1)) {
          for (const cell of row) pending.push(["cellValue", args.spreadsheetEscaped ? unescapeDatabaseCsvText(cell) : cell]);
        }
      }
      if (markdownFields.has(field)) {
        const { operations } = parseMarkdownToOperations(value);
        pending.push(["operations", operations]);
      }
    } else if (Array.isArray(value)) {
      const itemField = name === "upsert_database_rows" && field === "rows" ? "cells" : "";
      for (const item of value) pending.push([itemField, item]);
    } else if (typeof value === "object") {
      // Cell maps use user-defined column names. A column named docId
      // is data. Its value can still contain a real rich-text reference.
      if (field === "cells") {
        for (const entry of Object.values(value)) pending.push(["cellValue", entry]);
      } else {
        for (const entry of Object.entries(value)) pending.push(entry);
      }
    }
  }
}

export function createAccessPolicy(
  env: NodeJS.ProcessEnv, defaultWorkspaceId?: string, baseUrl?: string,
) {
  // Configuration has already validated the deployment URL. The sentinel
  // lets a standalone policy still recognize relative AFFiNE UI paths.
  const referenceBase = new URL(baseUrl ?? "https://affine.local");
  const workspaces = readList(env, "AFFINE_ALLOWED_WORKSPACES");
  if (workspaces?.some(id => !validId(id))) {
    throw new Error("AFFINE_ALLOWED_WORKSPACES must contain literal AFFiNE workspace IDs.");
  }
  const allowedWorkspaces = workspaces ? new Set(workspaces) : undefined;
  const documents = parseDocuments(env, allowedWorkspaces, defaultWorkspaceId);
  const tools = readList(env, "AFFINE_ALLOWED_TOOLS");
  if (tools?.some(name => !knownTool(name))) {
    throw new Error("AFFINE_ALLOWED_TOOLS contains a tool name that the access policy does not recognize.");
  }
  const allowedTools = tools ? new Set(tools) : undefined;

  function isVisible(name: string): boolean {
    if (allowedTools && !allowedTools.has(name)) return false;
    if (!allowedTools && !allowedWorkspaces && !documents) return true;
    if (localTools.has(name)) return true;
    if (nativeTools.has(name) && (allowedWorkspaces || documents)) {
      if (!defaultWorkspaceId || (allowedWorkspaces && !allowedWorkspaces.has(defaultWorkspaceId))
        || (documents && !documents.has(defaultWorkspaceId))) return false;
    }
    if (documents) return documentTools.has(name) || documentIdAliases.has(name) || selectedDocumentTools.has(name);
    if (allowedWorkspaces) return workspaceTool(name);
    return knownTool(name);
  }

  return {
    isVisible,
    assertAllowed(name: string, value: unknown): void {
      if (!isVisible(name)) deny();
      if ((!allowedWorkspaces && !documents) || localTools.has(name)) return;
      if (!value || typeof value !== "object" || Array.isArray(value)) deny();
      const args = value as Record<string, unknown>;
      const workspaceId = workspaceIdAliases.has(name)
        ? args.id
        : args.workspaceId ?? defaultWorkspaceId;
      if (!validId(workspaceId) || (allowedWorkspaces && !allowedWorkspaces.has(workspaceId))) deny();
      // Native AFFiNE auth is bound to the server's configured default workspace.
      if (nativeTools.has(name) && workspaceId !== defaultWorkspaceId) deny();
      if ((requiresSelectedDocuments.has(name) || (documents && selectedDocumentTools.has(name)))
        && (!Array.isArray(args.docIds) || !args.docIds.length)) deny();
      if (name === "restore_workspace_backup" && args.dryRun === false && args.confirmWorkspaceId !== workspaceId) deny();
      if (!documents) {
        const alias = documentIdAliases.get(name);
        if (alias && !ordinaryDocumentId(args[alias], workspaceId)) deny();
        assertReferences(name, args, workspaceId, referenceBase);
        return;
      }
      const allowedDocs = documents.get(workspaceId);
      if (!allowedDocs) deny();
      if (name === "append_block" && args.sourceId !== undefined) deny();
      if (name === "search_workspace" && args.mode !== undefined &&
        (typeof args.mode !== "string" || !["auto", "scan", "local", "hybrid"].includes(args.mode))) deny();
      if (!selectedDocumentTools.has(name)) {
        const primaryDoc = args[documentIdAliases.get(name) ?? "docId"];
        if (typeof primaryDoc !== "string" || !allowedDocs.has(primaryDoc)) deny();
      }
      assertReferences(name, args, workspaceId, referenceBase, allowedDocs);
    },
  };
}
