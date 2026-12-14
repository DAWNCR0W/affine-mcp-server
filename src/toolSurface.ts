import type { ServerConfig } from "./config.js";
import { createAccessPolicy } from "./accessPolicy.js";
import { nativeMode } from "./nativeMcp.js";
import { createToolFilterEnvironment } from "./oauthServicePolicy.js";

export const ALL_TOOLS = [
  "add_database_column",
  "add_database_row",
  "add_database_rows",
  "add_database_view",
  "add_doc_to_collection",
  "add_mindmap_node",
  "add_organize_link",
  "add_surface_element",
  "add_surface_elements",
  "add_table_rows",
  "add_tag_to_doc",
  "analyze_doc_fidelity",
  "append_block",
  "append_markdown",
  "append_semantic_section",
  "audit_workspace",
  "auto_layout_canvas",
  "backup_workspace",
  "cleanup_blobs",
  "clear_doc_property",
  "compose_database_from_intent",
  "create_collection",
  "create_comment",
  "create_custom_property",
  "create_doc",
  "create_doc_from_markdown",
  "create_doc_snapshot",
  "create_folder",
  "create_mindmap",
  "create_semantic_page",
  "create_tag",
  "create_workspace",
  "create_workspace_blueprint",
  "current_user",
  "delete_blob",
  "delete_block",
  "delete_collection",
  "delete_comment",
  "delete_custom_property",
  "delete_database_column",
  "delete_database_row",
  "delete_doc",
  "delete_folder",
  "delete_organize_link",
  "delete_surface_element",
  "delete_table_column",
  "delete_table_row",
  "delete_tag",
  "delete_workspace",
  "edit_block_text",
  "export_database_csv",
  "export_doc_markdown",
  "export_with_fidelity_report",
  "find_blocks",
  "find_doc_by_title",
  "get_blob",
  "get_capabilities",
  "get_collection",
  "get_doc",
  "get_doc_icon",
  "get_doc_revision",
  "get_edgeless_canvas",
  "get_folder_icon",
  "get_mindmap",
  "get_operation_status",
  "get_orphan_docs",
  "get_workspace",
  "import_database_csv",
  "insert_table_column",
  "inspect_template_structure",
  "instantiate_template_native",
  "list_children",
  "list_collections",
  "list_comments",
  "list_doc_properties",
  "list_docs",
  "list_docs_by_tag",
  "list_histories",
  "list_notifications",
  "list_organize_nodes",
  "list_surface_elements",
  "list_tags",
  "list_workspace_tree",
  "list_workspaces",
  "mermaid_to_canvas",
  "move_block",
  "move_doc",
  "move_organize_node",
  "native_capabilities",
  "native_read_document",
  "native_search",
  "patch_doc_markdown",
  "prepare_external_import",
  "preview_doc_changes",
  "publish_doc",
  "read_all_notifications",
  "read_database_cells",
  "read_database_columns",
  "read_doc",
  "remove_doc_from_collection",
  "remove_tag_from_doc",
  "rename_folder",
  "reparent_mindmap_node",
  "replace_doc_with_markdown",
  "replace_section",
  "resolve_comment",
  "restore_doc",
  "restore_workspace_backup",
  "revert_doc_snapshot",
  "revoke_doc",
  "search_docs",
  "search_workspace",
  "semantic_search",
  "set_doc_journal",
  "set_doc_property",
  "set_mindmap_layout",
  "set_mindmap_lock",
  "set_mindmap_style",
  "sign_in",
  "trash_doc",
  "update_block",
  "update_blocks",
  "update_collection",
  "update_collection_rules",
  "update_comment",
  "update_database_column",
  "update_database_row",
  "update_database_rows",
  "update_database_view",
  "update_doc_icon",
  "update_doc_title",
  "update_edgeless_block",
  "update_folder_icon",
  "update_frame_children",
  "update_mindmap_node",
  "update_profile",
  "update_settings",
  "update_surface_element",
  "update_surface_elements",
  "update_table_cell",
  "update_table_column_widths",
  "update_workspace",
  "upload_blob",
  "upsert_database_rows",
  "validate_workspace_backup",
  "verify_doc_changes",
] as const;

export type ToolName = typeof ALL_TOOLS[number];
export type ToolProfile = "full" | "compact" | "read_only" | "core" | "authoring" | keyof typeof FOCUSED_PROFILES;
type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

const TOOL_GROUPS: Record<ToolName, readonly string[]> = {
  add_mindmap_node: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  create_mindmap: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  get_mindmap: ["docs", "docs.edgeless", "docs.surface", "docs.read", "read"],
  reparent_mindmap_node: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  set_mindmap_layout: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  set_mindmap_lock: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  set_mindmap_style: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  update_mindmap_node: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  delete_database_column: ["docs", "docs.database", "docs.write", "destructive", "write"],
  update_database_column: ["docs", "docs.database", "docs.write", "destructive", "write"],
  update_database_view: ["docs", "docs.database", "docs.write", "write"],
  add_database_column: ["docs", "docs.database", "docs.write", "write"],
  add_database_row: ["docs", "docs.database", "docs.write", "write"],
  add_database_rows: ["docs", "docs.database", "docs.write", "write"],
  add_database_view: ["docs", "docs.database", "docs.write", "write"],
  add_doc_to_collection: ["organize", "organize.collections", "organize.write", "write"],
  add_organize_link: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  add_surface_element: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  update_surface_elements: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  add_surface_elements: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  add_tag_to_doc: ["docs", "docs.tags", "docs.write", "write"],
  analyze_doc_fidelity: ["docs", "docs.read", "docs.export", "read"],
  append_block: ["docs", "docs.write", "write"],
  append_markdown: ["docs", "docs.markdown", "docs.write", "write"],
  append_semantic_section: ["docs", "docs.semantic", "docs.write", "write"],
  cleanup_blobs: ["blobs", "blobs.write", "cleanup", "destructive", "write"],
  clear_doc_property: ["docs", "docs.properties", "docs.write", "write"],
  compose_database_from_intent: ["docs", "docs.database", "docs.intent", "docs.write", "write"],
  create_collection: ["organize", "organize.collections", "organize.write", "write"],
  create_comment: ["comments", "comments.write", "write"],
  create_custom_property: ["docs", "docs.properties", "docs.write", "write"],
  create_doc: ["docs", "docs.write", "write"],
  create_doc_from_markdown: ["docs", "docs.markdown", "docs.write", "write"],
  create_folder: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  create_semantic_page: ["docs", "docs.semantic", "docs.write", "write"],
  create_tag: ["docs", "docs.tags", "docs.write", "write"],
  create_workspace: ["workspaces", "workspaces.write", "admin", "write"],
  create_workspace_blueprint: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  current_user: ["users", "users.read", "read"],
  delete_blob: ["blobs", "blobs.write", "destructive", "write"],
  delete_block: ["docs", "docs.write", "destructive", "write"],
  delete_collection: ["organize", "organize.collections", "organize.write", "destructive", "write"],
  delete_comment: ["comments", "comments.write", "destructive", "write"],
  delete_custom_property: ["docs", "docs.properties", "docs.write", "destructive", "write"],
  delete_database_row: ["docs", "docs.database", "docs.write", "destructive", "write"],
  delete_doc: ["docs", "docs.write", "destructive", "write"],
  delete_folder: ["organize", "organize.folders", "organize.write", "destructive", "experimental", "write"],
  delete_organize_link: ["organize", "organize.folders", "organize.write", "destructive", "experimental", "write"],
  delete_surface_element: ["docs", "docs.edgeless", "docs.surface", "docs.write", "destructive", "write"],
  delete_tag: ["docs", "docs.tags", "docs.write", "destructive", "write"],
  delete_workspace: ["workspaces", "workspaces.write", "admin", "destructive", "write"],
  edit_block_text: ["docs", "docs.write", "write"],
  export_doc_markdown: ["docs", "docs.export", "docs.markdown", "docs.read", "read"],
  export_with_fidelity_report: ["docs", "docs.export", "docs.markdown", "docs.read", "read"],
  find_blocks: ["docs", "docs.read", "read"],
  find_doc_by_title: ["docs", "docs.read", "read"],
  get_capabilities: ["docs", "docs.read", "read"],
  get_collection: ["organize", "organize.collections", "organize.read", "read"],
  get_doc: ["docs", "docs.read", "read"],
  get_doc_revision: ["docs", "docs.read", "read"],
  get_doc_icon: ["docs", "docs.read", "read"],
  get_edgeless_canvas: ["docs", "docs.edgeless", "docs.surface", "docs.read", "read"],
  get_folder_icon: ["organize", "organize.folders", "organize.read", "experimental", "read"],
  get_orphan_docs: ["docs", "docs.tree", "docs.read", "read"],
  get_workspace: ["workspaces", "workspaces.read", "read"],
  inspect_template_structure: ["docs", "docs.template", "docs.read", "read"],
  instantiate_template_native: ["docs", "docs.template", "docs.write", "write"],
  list_children: ["docs", "docs.tree", "docs.read", "read"],
  list_collections: ["organize", "organize.collections", "organize.read", "read"],
  list_comments: ["comments", "comments.read", "read"],
  list_doc_properties: ["docs", "docs.properties", "docs.read", "read"],
  list_docs: ["docs", "docs.read", "read"],
  list_docs_by_tag: ["docs", "docs.tags", "docs.read", "read"],
  list_histories: ["history", "history.read", "read"],
  list_notifications: ["notifications", "notifications.read", "read"],
  list_organize_nodes: ["organize", "organize.folders", "organize.read", "experimental", "read"],
  list_surface_elements: ["docs", "docs.edgeless", "docs.surface", "docs.read", "read"],
  list_tags: ["docs", "docs.tags", "docs.read", "read"],
  list_workspace_tree: ["docs", "docs.tree", "docs.read", "read"],
  list_workspaces: ["workspaces", "workspaces.read", "read"],
  move_block: ["docs", "docs.write", "write"],
  move_doc: ["docs", "docs.tree", "docs.write", "write"],
  move_organize_node: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  publish_doc: ["docs", "docs.share", "docs.write", "write"],
  read_all_notifications: ["notifications", "notifications.write", "write"],
  read_database_cells: ["docs", "docs.database", "docs.read", "read"],
  read_database_columns: ["docs", "docs.database", "docs.read", "read"],
  read_doc: ["docs", "docs.read", "read"],
  remove_doc_from_collection: ["organize", "organize.collections", "organize.write", "write"],
  remove_tag_from_doc: ["docs", "docs.tags", "docs.write", "write"],
  rename_folder: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  replace_doc_with_markdown: ["docs", "docs.markdown", "docs.write", "destructive", "write"],
  resolve_comment: ["comments", "comments.write", "write"],
  restore_doc: ["docs", "docs.write", "write"],
  revoke_doc: ["docs", "docs.share", "docs.write", "destructive", "write"],
  search_docs: ["docs", "docs.read", "read"],
  set_doc_journal: ["docs", "docs.properties", "docs.write", "write"],
  set_doc_property: ["docs", "docs.properties", "docs.write", "write"],
  sign_in: ["users", "users.auth", "auth", "write"],
  trash_doc: ["docs", "docs.write", "write"],
  update_block: ["docs", "docs.write", "write"],
  update_blocks: ["docs", "docs.write", "write"],
  update_collection: ["organize", "organize.collections", "organize.write", "write"],
  update_collection_rules: ["organize", "organize.collections", "organize.write", "write"],
  update_comment: ["comments", "comments.write", "write"],
  update_database_rows: ["docs", "docs.database", "docs.write", "write"],
  update_database_row: ["docs", "docs.database", "docs.write", "write"],
  update_doc_icon: ["docs", "docs.write", "write"],
  update_doc_title: ["docs", "docs.write", "write"],
  update_edgeless_block: ["docs", "docs.edgeless", "docs.write", "write"],
  update_folder_icon: ["organize", "organize.folders", "organize.write", "experimental", "write"],
  update_frame_children: ["docs", "docs.edgeless", "docs.write", "write"],
  update_profile: ["users", "users.write", "admin", "write"],
  update_settings: ["users", "users.write", "admin", "write"],
  update_surface_element: ["docs", "docs.edgeless", "docs.surface", "docs.write", "write"],
  delete_table_column: ["docs", "docs.table", "docs.write", "destructive", "write"],
  delete_table_row: ["docs", "docs.table", "docs.write", "destructive", "write"],
  insert_table_column: ["docs", "docs.table", "docs.write", "write"],
  add_table_rows: ["docs", "docs.table", "docs.write", "write"],
  update_table_cell: ["docs", "docs.table", "docs.write", "write"],
  update_table_column_widths: ["docs", "docs.table", "docs.write", "write"],
  update_workspace: ["workspaces", "workspaces.write", "admin", "write"],
  upload_blob: ["blobs", "blobs.write", "write"],
  get_blob: ["blobs", "blobs.read", "read"],
  native_capabilities: ["native", "read"],
  native_read_document: ["native", "docs", "docs.read", "read"],
  native_search: ["native", "docs", "docs.read", "read"],
  search_workspace: ["docs", "docs.read", "read"],
  preview_doc_changes: ["docs", "docs.read", "read"],
  patch_doc_markdown: ["docs", "docs.write", "write"],
  replace_section: ["docs", "docs.write", "write"],
  verify_doc_changes: ["docs", "docs.read", "read"],
  upsert_database_rows: ["docs.database", "docs", "docs.write", "write"],
  import_database_csv: ["docs.database", "docs", "docs.write", "write"],
  export_database_csv: ["docs.database", "docs", "docs.read", "read"],
  mermaid_to_canvas: ["docs.edgeless", "docs.surface", "docs", "docs.write", "write"],
  auto_layout_canvas: ["docs.edgeless", "docs.surface", "docs", "docs.write", "write"],
  create_doc_snapshot: ["docs", "docs.read", "read"],
  revert_doc_snapshot: ["docs", "docs.write", "write", "destructive"],
  get_operation_status: ["operations", "read"],
  semantic_search: ["docs", "docs.read", "read"],
  audit_workspace: ["docs", "docs.read", "read"],
  backup_workspace: ["portability", "docs", "docs.read", "read"],
  validate_workspace_backup: ["portability", "read"],
  restore_workspace_backup: ["portability", "docs", "docs.write", "write"],
  prepare_external_import: ["portability", "read"],
};

const READ_ONLY_TOOLS = new Set<ToolName>([
  "get_mindmap",
  "analyze_doc_fidelity",
  "current_user",
  "export_doc_markdown",
  "export_with_fidelity_report",
  "find_blocks",
  "find_doc_by_title",
  "get_blob",
  "get_capabilities",
  "get_collection",
  "get_doc",
  "get_doc_revision",
  "get_doc_icon",
  "get_edgeless_canvas",
  "get_folder_icon",
  "get_orphan_docs",
  "get_workspace",
  "inspect_template_structure",
  "list_children",
  "list_collections",
  "list_comments",
  "list_doc_properties",
  "list_docs",
  "list_docs_by_tag",
  "list_histories",
  "list_notifications",
  "list_organize_nodes",
  "list_surface_elements",
  "list_tags",
  "list_workspace_tree",
  "list_workspaces",
  "read_database_cells",
  "read_database_columns",
  "read_doc",
  "search_docs",
  "sign_in",
  "native_capabilities",
  "native_read_document",
  "native_search",
  "search_workspace",
  "preview_doc_changes",
  "verify_doc_changes",
  "export_database_csv",
  "create_doc_snapshot",
  "get_operation_status",
  "semantic_search",
  "audit_workspace",
  "backup_workspace",
  "validate_workspace_backup",
  "prepare_external_import",
]);

const CORE_TOOLS = new Set<ToolName>([
  "add_database_column",
  "add_database_row",
  "add_tag_to_doc",
  "append_block",
  "append_markdown",
  "create_doc",
  "create_doc_from_markdown",
  "current_user",
  "export_doc_markdown",
  "find_blocks",
  "find_doc_by_title",
  "get_capabilities",
  "get_doc",
  "get_doc_icon",
  "get_doc_revision",
  "get_workspace",
  "list_children",
  "list_docs",
  "list_docs_by_tag",
  "list_tags",
  "list_workspaces",
  "move_block",
  "read_database_cells",
  "read_database_columns",
  "read_doc",
  "remove_tag_from_doc",
  "restore_doc",
  "search_docs",
  "sign_in",
  "trash_doc",
  "edit_block_text",
  "update_block",
  "update_blocks",
  "update_database_row",
  "update_database_rows",
  "update_doc_icon",
  "update_doc_title",
  "insert_table_column",
  "add_table_rows",
  "update_table_cell",
  "update_table_column_widths",
]);

const AUTHORING_EXCLUDED_GROUPS = new Set([
  "admin",
  "cleanup",
  "destructive",
  "experimental",
]);

const COMPACT_EXCLUDED_TOOLS = new Set<ToolName>([
  "add_database_row",
  "add_surface_element",
  "update_block",
  "update_database_row",
  "update_surface_element",
]);

const IDEMPOTENT_WRITE_TOOLS = new Set<ToolName>([
  "restore_doc",
  "set_doc_journal",
  "trash_doc",
]);

const FOCUSED_PROFILES = {
  essentials: [
    "get_capabilities", "list_docs", "search_workspace", "search_docs",
    "read_doc", "get_doc_revision", "create_doc_from_markdown", "append_markdown",
    "find_blocks", "update_blocks", "export_doc_markdown", "preview_doc_changes",
    "patch_doc_markdown", "verify_doc_changes", "get_operation_status",
  ],
  knowledge: [
    "get_capabilities", "list_docs", "search_workspace", "search_docs",
    "read_doc", "find_blocks", "get_doc_revision", "read_database_cells",
    "get_edgeless_canvas", "export_doc_markdown", "list_comments", "native_capabilities",
    "native_read_document", "native_search", "verify_doc_changes", "semantic_search",
    "audit_workspace",
  ],
  project: [
    "get_capabilities", "list_docs", "search_workspace", "read_doc",
    "find_blocks", "get_doc_revision", "compose_database_from_intent", "read_database_cells",
    "read_database_columns", "add_database_rows", "update_database_rows", "add_database_column",
    "add_database_view", "update_database_view", "list_tags", "add_tag_to_doc",
    "list_comments", "create_comment", "upsert_database_rows", "import_database_csv",
    "export_database_csv", "get_operation_status", "prepare_external_import",
  ],
  canvas: [
    "get_capabilities", "list_docs", "search_workspace", "read_doc",
    "get_doc_revision", "create_doc", "get_edgeless_canvas", "list_surface_elements",
    "add_surface_elements", "update_surface_elements", "update_frame_children", "get_mindmap",
    "create_mindmap", "add_mindmap_node", "update_mindmap_node", "reparent_mindmap_node",
    "set_mindmap_layout", "set_mindmap_style", "set_mindmap_lock", "mermaid_to_canvas",
    "auto_layout_canvas", "get_operation_status",
  ],
  automation: [
    "get_capabilities", "list_docs", "search_workspace", "read_doc",
    "find_blocks", "get_doc_revision", "create_doc_from_markdown", "append_markdown",
    "update_blocks", "export_doc_markdown", "compose_database_from_intent", "read_database_cells",
    "read_database_columns", "add_database_rows", "update_database_rows", "preview_doc_changes",
    "patch_doc_markdown", "replace_section", "verify_doc_changes", "upsert_database_rows",
    "import_database_csv", "export_database_csv", "get_operation_status", "create_doc_snapshot",
    "revert_doc_snapshot", "prepare_external_import", "audit_workspace", "semantic_search",
  ],
  migration: [
    "get_capabilities", "list_docs", "search_workspace", "read_doc",
    "get_doc_revision", "create_doc_from_markdown", "export_with_fidelity_report", "analyze_doc_fidelity",
    "export_doc_markdown", "get_blob", "upload_blob", "list_workspace_tree",
    "import_database_csv", "export_database_csv", "upsert_database_rows", "get_operation_status",
    "prepare_external_import", "audit_workspace", "backup_workspace", "validate_workspace_backup",
    "restore_workspace_backup",
  ],
} as const satisfies Record<string, readonly ToolName[]>;

const KNOWN_PROFILES = new Set<ToolProfile>([
  "full", "compact", "read_only", "core", "authoring",
  ...Object.keys(FOCUSED_PROFILES) as (keyof typeof FOCUSED_PROFILES)[],
]);
const KNOWN_TOOLS = new Set<string>(ALL_TOOLS);
const KNOWN_GROUPS = new Set<string>(Object.values(TOOL_GROUPS).flat());

function parseCsv(raw: string | undefined, normalize = true): string[] {
  return (raw || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => normalize ? value.toLowerCase() : value);
}

export class ToolSurfaceConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid tool surface configuration:\n- ${issues.join("\n- ")}`);
    this.name = "ToolSurfaceConfigError";
    this.issues = issues;
  }
}

export class UnknownToolRegistrationError extends Error {
  constructor(toolName: string) {
    super(
      `Tool "${toolName}" is not present in the canonical tool surface. ` +
      "Add it to ALL_TOOLS, TOOL_GROUPS, and tool-manifest.json before registering it."
    );
    this.name = "UnknownToolRegistrationError";
  }
}

function normalizeProfile(raw: string | undefined): ToolProfile | null {
  const value = (raw || "full").trim().toLowerCase();
  if (KNOWN_PROFILES.has(value as ToolProfile)) {
    return value as ToolProfile;
  }
  return null;
}

function profileAllowsTool(profile: ToolProfile, toolName: ToolName): boolean {
  if (profile === "full") {
    return true;
  }
  if (profile === "compact") {
    return !COMPACT_EXCLUDED_TOOLS.has(toolName);
  }
  if (profile === "read_only") {
    return READ_ONLY_TOOLS.has(toolName);
  }
  if (profile === "core") {
    return CORE_TOOLS.has(toolName);
  }
  if (profile !== "authoring") {
    return (FOCUSED_PROFILES[profile] as readonly ToolName[]).includes(toolName);
  }
  const groups = TOOL_GROUPS[toolName];
  return !groups.some(group => AUTHORING_EXCLUDED_GROUPS.has(group));
}

export function createToolFilter(env: NodeJS.ProcessEnv = process.env) {
  const profile = normalizeProfile(env.AFFINE_TOOL_PROFILE);
  const disabledGroups = new Set(parseCsv(env.AFFINE_DISABLED_GROUPS));
  const disabledTools = new Set(parseCsv(env.AFFINE_DISABLED_TOOLS));
  const issues: string[] = [];

  if (!profile) {
    issues.push(
      `Unknown AFFINE_TOOL_PROFILE "${env.AFFINE_TOOL_PROFILE}". ` +
      `Valid profiles: ${[...KNOWN_PROFILES].join(", ")}`
    );
  }

  for (const group of disabledGroups) {
    if (!KNOWN_GROUPS.has(group)) {
      issues.push(
        `Unknown group "${group}" in AFFINE_DISABLED_GROUPS. Valid groups: ${[...KNOWN_GROUPS].sort().join(", ")}`
      );
    }
  }

  for (const tool of disabledTools) {
    if (!KNOWN_TOOLS.has(tool)) {
      issues.push(`Unknown tool "${tool}" in AFFINE_DISABLED_TOOLS.`);
    }
  }

  if (issues.length > 0) {
    throw new ToolSurfaceConfigError(issues);
  }

  const validatedProfile = profile as ToolProfile;

  function isEnabled(name: string): boolean {
    const toolName = name as ToolName;
    if (!KNOWN_TOOLS.has(toolName)) {
      throw new UnknownToolRegistrationError(name);
    }
    if (disabledTools.has(toolName)) {
      return false;
    }
    const groups = TOOL_GROUPS[toolName];
    if (groups.some(group => disabledGroups.has(group))) {
      return false;
    }
    return profileAllowsTool(validatedProfile, toolName);
  }

  const enabledTools = ALL_TOOLS.filter(toolName => isEnabled(toolName));
  const enabledWriteTools = enabledTools.filter(
    toolName => toolName !== "sign_in" && TOOL_GROUPS[toolName].includes("write"),
  );

  return {
    profile: validatedProfile,
    disabledGroups,
    disabledTools,
    enabledTools,
    enabledWriteTools,
    totalToolCount: ALL_TOOLS.length,
    isEnabled,
  };
}

/** Apply deployment limits once, then intersect the result with each verified caller. */
export function createEffectiveToolFilter(config: ServerConfig, env: NodeJS.ProcessEnv = process.env) {
  const mode = config.mcpMode ?? nativeMode(env);
  const environment = createToolFilterEnvironment(config.authMode, {
    ...env, AFFINE_TOOL_PROFILE: env.AFFINE_TOOL_PROFILE?.trim() || config.toolProfile,
  });
  const filter = createToolFilter(environment);
  const accessPolicy = createAccessPolicy(env, config.defaultWorkspaceId, config.baseUrl);
  function isEnabled(name: string) {
    if (!filter.isEnabled(name) || !accessPolicy.isVisible(name)) return false;
    const native = TOOL_GROUPS[name as ToolName].includes("native");
    return mode === "hybrid" || native === (mode === "native");
  }
  const enabledTools = filter.enabledTools.filter(isEnabled);
  if (mode === "native" && !enabledTools.length) {
    throw new Error("No official tools enabled. Select the knowledge profile and check the access policy.");
  }
  return {
    ...filter, mode, accessPolicy, isEnabled, enabledTools,
    enabledWriteTools: filter.enabledWriteTools.filter(isEnabled),
  };
}

export function toolAnnotationsFor(name: string): ToolAnnotations {
  const toolName = name as ToolName;
  if (!KNOWN_TOOLS.has(toolName)) {
    throw new UnknownToolRegistrationError(name);
  }

  const groups = TOOL_GROUPS[toolName];
  const isReadOnly = groups.includes("read") && !groups.includes("write") && !groups.includes("destructive");
  const isDestructive = groups.includes("destructive");

  return {
    readOnlyHint: isReadOnly,
    destructiveHint: isDestructive,
    idempotentHint: isReadOnly || IDEMPOTENT_WRITE_TOOLS.has(toolName),
    openWorldHint: true,
  };
}

export function knownToolSurfaceGroups(): string[] {
  return [...KNOWN_GROUPS].sort();
}

export function knownToolSurfaceProfiles(): ToolProfile[] {
  return [...KNOWN_PROFILES];
}
