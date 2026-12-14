import { captureDocUpdate, type DocUpdateCapture } from "../util/docUpdate.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import * as Y from "yjs";
import { generateKeyBetween } from "fractional-indexing";
import { isDeepStrictEqual } from "node:util";

import { GraphQLClient } from "../graphqlClient.js";
import { text, toolError, ToolFailure } from "../util/mcp.js";
import { secureRandomString } from "../util/random.js";
import {
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
  pushDocUpdate,
  wsUrlFromGraphQLEndpoint,
  type WorkspaceSocket,
} from "../ws.js";

const WorkspaceId = z.string().min(1, "workspaceId required").describe("AFFiNE workspace id. Omit only when AFFINE_WORKSPACE_ID is configured.");
const DocId = z.string().min(1, "docId required").describe("AFFiNE document id.");
const CollectionId = z.string().min(1, "collectionId required").describe("AFFiNE collection id from list_collections or create_collection.");
const FolderId = z.string().min(1, "folderId required").describe("AFFiNE organize folder node id.");
const OrganizeNodeId = z.string().min(1, "nodeId required").describe("AFFiNE organize node id from list_organize_nodes.");
const FolderName = z.string().trim().min(1, "name required").describe("Non-empty sidebar folder or collection name.");
const CollectionRuleValueSchema = z.string().trim().min(1, "rule value required");
const CollectionRuleValuesSchema = z.array(CollectionRuleValueSchema).min(1, "rule values required");
const CollectionRuleSchema = z.union([
  z.object({ field: z.literal("title"), operator: z.enum(["contains", "equals", "startsWith"]), value: CollectionRuleValueSchema }),
  z.object({ field: z.literal("tag"), operator: z.enum(["contains", "equals"]), value: CollectionRuleValueSchema }),
  z.object({ field: z.literal("docId"), operator: z.literal("equals"), value: CollectionRuleValueSchema }),
  z.object({ field: z.literal("docId"), operator: z.literal("in"), value: CollectionRuleValuesSchema }),
]).describe("Single AFFiNE collection filter rule.");
const CollectionRulesSchema = z.object({
  match: z.enum(["all", "any"]).optional().describe("Whether all filters or any filter must match. Defaults to all."),
  filters: z.array(CollectionRuleSchema).describe("Collection filter rules used to build the allow-list."),
}).describe("AFFiNE collection rule set.");

type CollectionRulesInput = z.infer<typeof CollectionRulesSchema>;

type CollectionInfo = {
  id: string;
  name: string;
  rules: {
    match: "all" | "any";
    filters: CollectionRuleFilter[];
  };
  allowList: string[];
};

type CollectionLookup = {
  index: number;
  native: Y.Map<unknown> | null;
  raw: Record<string, unknown>;
  collection: CollectionInfo;
};

type CollectionMutationPatch = Partial<Pick<CollectionInfo, "name" | "rules" | "allowList">>;

type CollectionRuleField = "title" | "tag" | "docId";
type CollectionRuleOperator = "contains" | "equals" | "startsWith" | "in";
type CollectionRuleFilter = {
  field: CollectionRuleField;
  operator: CollectionRuleOperator;
  value: string | string[];
};

type WorkspaceTagOption = {
  id: string;
  value: string;
};

type WorkspaceDocSummary = {
  id: string;
  title: string | null;
  tags: string[];
};

type OrganizeNodeRecord = {
  id: string;
  parentId: string | null;
  type: "folder" | "doc" | "tag" | "collection";
  data: string;
  index: string;
};

function generateId(length = 21): string {
  const chars = "123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  return secureRandomString(length, chars);
}

function hasSamePrefix(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

const NATIVE_INDEX_RANDOM_SIZE = 32;

function isValidOrganizeIndex(index: string): boolean {
  if (!/^[A-Za-z][0-9A-Za-z]+$/.test(index)) return false;
  try {
    generateKeyBetween(index, null);
    return true;
  } catch {
    return false;
  }
}

// Adapted from AFFiNE's packages/common/infra/src/utils/fractional-indexing.ts
export function generateFractionalIndexingKeyBetween(
  a: string | null,
  b: string | null
): string {
  function postfix(length = NATIVE_INDEX_RANDOM_SIZE): string {
    const chars = "123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    return secureRandomString(length, chars);
  }

  function subkey(key: string | null): string | null {
    if (key === null) {
      return null;
    }
    const suffix = key.slice(-NATIVE_INDEX_RANDOM_SIZE - 1);
    const prefix = key.slice(0, -NATIVE_INDEX_RANDOM_SIZE - 1);
    // Native indexes end in a separator and a random suffix. Plain fractional
    // indexes can also be long, so only strip a valid native suffix.
    return suffix.length === NATIVE_INDEX_RANDOM_SIZE + 1
      && /^0[1-9A-Za-z]+$/.test(suffix) && isValidOrganizeIndex(prefix)
      ? prefix
      : key;
  }

  const aSubkey = subkey(a);
  const bSubkey = subkey(b);

  if (aSubkey === null && bSubkey === null) {
    return generateKeyBetween(null, null) + "0" + postfix();
  }
  if (aSubkey === null && bSubkey !== null) {
    return generateKeyBetween(null, bSubkey) + "0" + postfix();
  }
  if (bSubkey === null && aSubkey !== null) {
    return generateKeyBetween(aSubkey, null) + "0" + postfix();
  }
  if (aSubkey !== null && bSubkey !== null) {
    if (hasSamePrefix(aSubkey, bSubkey) && a !== null && b !== null) {
      return generateKeyBetween(a, b) + "0" + postfix();
    }
    return generateKeyBetween(aSubkey, bSubkey) + "0" + postfix();
  }
  throw new Error("Unreachable fractional indexing state");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  const candidate = value instanceof Y.Map ? value.toJSON() : value;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

function normalizeCollection(value: unknown): CollectionInfo | null {
  const collection = asRecord(value);
  if (!collection) {
    return null;
  }
  if (typeof collection.id !== "string" || typeof collection.name !== "string") {
    return null;
  }
  const allowList = Array.isArray(collection.allowList)
    ? collection.allowList.filter((entry): entry is string => typeof entry === "string")
    : [];
  const rules = normalizeCollectionRules(collection.rules);

  return {
    id: collection.id,
    name: collection.name,
    rules,
    allowList,
  };
}

function normalizeOrganizeNode(value: unknown): OrganizeNodeRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.type !== "string" ||
    typeof raw.data !== "string" ||
    typeof raw.index !== "string"
  ) {
    return null;
  }
  if (!["folder", "doc", "tag", "collection"].includes(raw.type)) {
    return null;
  }
  return {
    id: raw.id,
    parentId:
      raw.parentId === null || typeof raw.parentId === "string" ? (raw.parentId as string | null) : null,
    type: raw.type as OrganizeNodeRecord["type"],
    data: raw.data,
    index: raw.index,
  };
}

function specialWorkspaceDbDocId(workspaceId: string, tableName: string): string {
  return `db$${workspaceId}$${tableName}`;
}

function isDeletedRecord(record: Y.Map<any>): boolean {
  return record.get("$$DELETED") === true || record.size === 0;
}

function ensureRecord(doc: Y.Doc, id: string): Y.Map<any> {
  return doc.getMap(id);
}

function deleteRecord(record: Y.Map<any>, keepId = true): void {
  const keys = Array.from(record.keys());
  for (const key of keys) {
    if (keepId && key === "id") {
      continue;
    }
    record.delete(key);
  }
  record.set("$$DELETED", true);
}

function readCollections(array: Y.Array<any>): CollectionInfo[] {
  const collections: CollectionInfo[] = [];
  for (let i = 0; i < array.length; i += 1) {
    const normalized = normalizeCollection(array.get(i));
    if (normalized) {
      collections.push(normalized);
    }
  }
  return collections;
}

function findCollection(array: Y.Array<any>, id: string): CollectionLookup | null {
  let found: CollectionLookup | null = null;
  for (let i = 0; i < array.length; i += 1) {
    const stored = array.get(i);
    const raw = asRecord(stored);
    const collection = normalizeCollection(raw);
    if (collection?.id === id && raw) {
      if (found) throw new ToolFailure(`Collection '${id}' has conflicting records.`, "collection_identity_conflict");
      found = { index: i, native: stored instanceof Y.Map ? stored : null, raw, collection };
    }
  }
  return found;
}

function readOrganizeNodes(doc: Y.Doc): OrganizeNodeRecord[] {
  const nodes: OrganizeNodeRecord[] = [];
  for (const key of doc.share.keys()) {
    if (!doc.share.has(key)) {
      continue;
    }
    const record = doc.getMap(key);
    if (!(record instanceof Y.Map) || isDeletedRecord(record)) {
      continue;
    }
    const normalized = normalizeOrganizeNode(record.toJSON());
    if (normalized) {
      nodes.push(normalized);
    }
  }
  return nodes;
}

function organizeNodeMap(nodes: OrganizeNodeRecord[]): Map<string, OrganizeNodeRecord> {
  return new Map(nodes.map(node => [node.id, node] as const));
}

/** Find every existing node in a folder subtree once, including malformed cycles. */
export function collectOrganizeSubtreeIds(nodes: OrganizeNodeRecord[], folderId: string): string[] {
  const root = ensureNodeIsFolder(organizeNodeMap(nodes), folderId);
  const childrenByParent = new Map<string, OrganizeNodeRecord[]>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const children = childrenByParent.get(node.parentId);
    if (children) children.push(node);
    else childrenByParent.set(node.parentId, [node]);
  }

  const visited = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    if (node.type === "folder") {
      for (const child of childrenByParent.get(node.id) ?? []) stack.push(child);
    }
  }
  return [...visited];
}

function getYMap(target: Y.Map<any>, key: string): Y.Map<any> | null {
  const value = target.get(key);
  return value instanceof Y.Map ? value : null;
}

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

function getTagArray(target: Y.Map<any>, key = "tags"): Y.Array<string> | null {
  const value = target.get(key);
  return value instanceof Y.Array ? (value as Y.Array<string>) : null;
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
  return options instanceof Y.Array ? options : null;
}

function getWorkspaceTagOptions(meta: Y.Map<any>): WorkspaceTagOption[] {
  const options = getWorkspaceTagOptionsArray(meta);
  if (!options) {
    return [];
  }

  const parsed: WorkspaceTagOption[] = [];
  options.forEach((raw: unknown) => {
    let id: unknown;
    let value: unknown;
    if (raw instanceof Y.Map) {
      id = raw.get("id");
      value = raw.get("value");
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      id = record.id;
      value = record.value;
    }

    if (typeof id !== "string" || typeof value !== "string") {
      return;
    }
    const normalizedId = id.trim();
    const normalizedValue = value.trim();
    if (!normalizedId || !normalizedValue) {
      return;
    }
    parsed.push({ id: normalizedId, value: normalizedValue });
  });
  return parsed;
}

function getWorkspaceTagOptionMaps(meta: Y.Map<any>): {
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
  return { byId, byValueLower };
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

function getWorkspacePageEntries(
  meta: Y.Map<any>,
  tagOptionById: Map<string, WorkspaceTagOption>
): WorkspaceDocSummary[] {
  const pages = meta.get("pages");
  if (!(pages instanceof Y.Array)) {
    return [];
  }

  const entries: WorkspaceDocSummary[] = [];
  pages.forEach((value: unknown) => {
    if (!(value instanceof Y.Map)) {
      return;
    }
    const id = value.get("id");
    if (typeof id !== "string" || id.length === 0) {
      return;
    }
    const title = value.get("title");
    entries.push({
      id,
      title: typeof title === "string" ? title : null,
      tags: resolveTagLabels(getStringArray(getTagArray(value)), tagOptionById),
    });
  });
  return entries;
}

function normalizeCollectionRuleFilter(value: unknown): CollectionRuleFilter | null {
  const filter = asRecord(value);
  if (!filter) {
    return null;
  }
  if (filter.field !== "title" && filter.field !== "tag" && filter.field !== "docId") {
    return null;
  }
  const allowedOperators =
    filter.field === "docId"
      ? ["equals", "in"]
      : filter.field === "title"
        ? ["contains", "equals", "startsWith"]
        : ["contains", "equals"];
  if (!allowedOperators.includes(filter.operator as string)) {
    return null;
  }

  if (filter.operator === "in") {
    if (!Array.isArray(filter.value)) {
      return null;
    }
    const values = filter.value
      .filter((entry): entry is string => typeof entry === "string")
      .map(entry => entry.trim())
      .filter(Boolean);
    if (values.length === 0) {
      return null;
    }
    return {
      field: filter.field,
      operator: "in",
      value: Array.from(new Set(values)),
    };
  }

  if (typeof filter.value !== "string") {
    return null;
  }
  const valueText = filter.value.trim();
  if (!valueText) {
    return null;
  }
  return {
    field: filter.field,
    operator: filter.operator as CollectionRuleOperator,
    value: valueText,
  };
}

function normalizeCollectionRules(value: unknown): CollectionInfo["rules"] {
  const rules = asRecord(value);
  if (!rules) {
    return { match: "all", filters: [] };
  }

  const match = rules.match === "any" ? "any" : "all";
  const filters = Array.isArray(rules.filters)
    ? rules.filters
        .map(normalizeCollectionRuleFilter)
        .filter((entry): entry is CollectionRuleFilter => entry !== null)
    : [];

  return { match, filters };
}

function matchesCollectionRule(doc: WorkspaceDocSummary, filter: CollectionRuleFilter): boolean {
  switch (filter.field) {
    case "title": {
      const lowerTitle = (doc.title ?? "").trim().toLocaleLowerCase();
      const target = filter.value.toString().toLocaleLowerCase();
      if (filter.operator === "contains") {
        return lowerTitle.includes(target);
      }
      if (filter.operator === "startsWith") {
        return lowerTitle.startsWith(target);
      }
      return lowerTitle === target;
    }
    case "tag": {
      const tagValues = doc.tags.map(tag => tag.toLocaleLowerCase());
      const target = filter.value.toString().toLocaleLowerCase();
      if (filter.operator === "contains") {
        return tagValues.some(tag => tag.includes(target));
      }
      return tagValues.some(tag => tag === target);
    }
    case "docId": {
      if (filter.operator === "in") {
        return Array.isArray(filter.value)
          ? filter.value.some(value => value === doc.id)
          : false;
      }
      return doc.id === filter.value;
    }
  }
}

function sortOrganizeNodes(nodes: OrganizeNodeRecord[]): OrganizeNodeRecord[] {
  return [...nodes].sort((left, right) => {
    const parentCompare = (left.parentId ?? "").localeCompare(right.parentId ?? "");
    if (parentCompare !== 0) {
      return parentCompare;
    }
    // Fractional indexes use ASCII digit order, not locale collation.
    if (left.index !== right.index) {
      return left.index < right.index ? -1 : 1;
    }
    return left.id.localeCompare(right.id);
  });
}

function ensureFolderParent(
  nodes: Map<string, OrganizeNodeRecord>,
  parentId: string | null
): void {
  if (parentId === null) {
    return;
  }
  const parent = nodes.get(parentId);
  if (!parent || parent.type !== "folder") {
    throw new Error(`Parent folder '${parentId}' was not found.`);
  }
}

function ensureNodeIsFolder(nodes: Map<string, OrganizeNodeRecord>, nodeId: string): OrganizeNodeRecord {
  const node = nodes.get(nodeId);
  if (!node || node.type !== "folder") {
    throw new Error(`Folder '${nodeId}' was not found.`);
  }
  return node;
}

function isAncestor(
  nodes: Map<string, OrganizeNodeRecord>,
  childId: string,
  ancestorId: string
): boolean {
  if (childId === ancestorId) {
    return true;
  }
  const seen = new Set<string>([childId]);
  let current = childId;
  while (true) {
    const node = nodes.get(current);
    if (!node?.parentId) {
      return false;
    }
    current = node.parentId;
    if (seen.has(current)) {
      return false;
    }
    seen.add(current);
    if (current === ancestorId) {
      return true;
    }
  }
}

function resolveOrganizeIndex(
  nodes: OrganizeNodeRecord[],
  parentId: string | null,
  index?: string,
): string {
  if (index !== undefined) {
    if (!isValidOrganizeIndex(index)) {
      throw new Error("index must be a valid fractional-index key.");
    }
    return index;
  }
  let last: string | null = null;
  for (const node of nodes) {
    if (node.parentId === parentId && (last === null || node.index > last) && isValidOrganizeIndex(node.index)) {
      last = node.index;
    }
  }
  return generateFractionalIndexingKeyBetween(last, null);
}

function stageFolderNode(doc: Y.Doc, name: string, parentId: string | null, index: string) {
  const folder = { id: generateId(), parentId, type: "folder" as const, data: name, index };
  const record = ensureRecord(doc, folder.id);
  for (const [key, value] of Object.entries(folder)) record.set(key, value);
  record.delete("$$DELETED");
  return folder;
}

type OrganizeLinkType = "doc" | "tag" | "collection";

type OrganizeLinkResult = {
  id: string;
  parentId: string;
  type: OrganizeLinkType;
  data: string;
  index: string;
  storageDocId: string;
};

function applyOrganizeSnapshot(snapshot: string | undefined) {
  const doc = new Y.Doc();
  try {
    if (snapshot !== undefined) Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
    if (doc.store.pendingStructs || doc.store.pendingDs) {
      throw new ToolFailure("AFFiNE returned an incomplete organizer snapshot.", "organize_snapshot_unconfirmed");
    }
    return doc;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

async function loadWorkspaceRootDoc(socket: WorkspaceSocket, workspaceId: string) {
  const snapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof snapshot.missing !== "string") {
    throw new ToolFailure(`Workspace root document is unavailable for workspace ${workspaceId}.`, "workspace_root_unavailable");
  }
  const doc = applyOrganizeSnapshot(snapshot.missing);
  return { doc, pendingUpdate: captureDocUpdate(doc) };
}

function collectionArray(doc: Y.Doc): Y.Array<unknown> | undefined {
  const current = doc.getMap("setting").get("collections");
  if (current == null) return undefined;
  if (current instanceof Y.Array) return current;
  throw new ToolFailure("The stored workspace collections have an invalid format.", "collection_storage_invalid");
}

function assertOrganizeTarget(doc: Y.Doc, type: OrganizeLinkType, targetId: string) {
  const meta = doc.getMap("meta");
  const collections = type === "collection" ? collectionArray(doc) : undefined;
  const exists = type === "doc"
    ? getWorkspacePageEntries(meta, new Map()).some(entry => entry.id === targetId)
    : type === "tag"
      ? getWorkspaceTagOptions(meta).some(option => option.id === targetId)
      : Boolean(collections && findCollection(collections, targetId));
  if (!exists) throw new ToolFailure(`Organize ${type} target '${targetId}' was not found in the workspace.`, "organize_target_not_found");
}

async function loadFoldersDoc(socket: WorkspaceSocket, workspaceId: string) {
  const docId = specialWorkspaceDbDocId(workspaceId, "folders");
  const snapshot = await loadDoc(socket, workspaceId, docId);
  const doc = applyOrganizeSnapshot(snapshot.missing);
  return { docId, doc, pendingUpdate: captureDocUpdate(doc) };
}

export async function requireOrganizeFolder(socket: WorkspaceSocket, workspaceId: string, folderId: string): Promise<void> {
  const { doc } = await loadFoldersDoc(socket, workspaceId);
  try {
    ensureNodeIsFolder(organizeNodeMap(readOrganizeNodes(doc)), folderId);
  } finally {
    doc.destroy();
  }
}

async function saveFoldersDoc(
  socket: WorkspaceSocket, workspaceId: string, docId: string, pendingUpdate: DocUpdateCapture,
  affectedId: string, confirm: (doc: Y.Doc) => boolean,
) {
  const update = pendingUpdate.finish();
  try {
    await pushDocUpdate(socket, workspaceId, docId, Buffer.from(update).toString("base64"));
    const snapshot = await loadDoc(socket, workspaceId, docId);
    if (typeof snapshot.missing === "string") {
      const observed = applyOrganizeSnapshot(snapshot.missing);
      try {
        if (confirm(observed)) return;
      } finally {
        observed.destroy();
      }
    }
  } catch {
    // Preserve the affected ID even when AFFiNE does not confirm the write.
  }
  throw new ToolFailure(`Organize node '${affectedId}' could not be verified after writing.`, "organize_write_unconfirmed",
    `Use list_organize_nodes to check node '${affectedId}' before retrying.`);
}

function matchingOrganizeNode(doc: Y.Doc, expected: OrganizeNodeRecord): boolean {
  if (!doc.share.has(expected.id)) return false;
  const record = doc.getMap(expected.id);
  return !isDeletedRecord(record) && isDeepStrictEqual(normalizeOrganizeNode(record.toJSON()), expected);
}

export async function addOrganizeLinkToFolder(
  socket: WorkspaceSocket,
  workspaceId: string,
  {
    folderId,
    type,
    targetId,
    index,
  }: {
    folderId: string;
    type: OrganizeLinkType;
    targetId: string;
    index?: string;
  }
): Promise<OrganizeLinkResult> {
  const { doc: workspaceDoc } = await loadWorkspaceRootDoc(socket, workspaceId);
  try {
    assertOrganizeTarget(workspaceDoc, type, targetId);
  } finally {
    workspaceDoc.destroy();
  }
  const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, workspaceId);
  try {
    const nodes = readOrganizeNodes(doc);
    ensureNodeIsFolder(organizeNodeMap(nodes), folderId);
    const linkId = generateId();
    const nextIndex = resolveOrganizeIndex(nodes, folderId, index);
    const record = ensureRecord(doc, linkId);
    record.set("id", linkId);
    record.set("type", type);
    record.set("data", targetId);
    record.set("parentId", folderId);
    record.set("index", nextIndex);
    record.delete("$$DELETED");
    const link = { id: linkId, parentId: folderId, type, data: targetId, index: nextIndex };
    await saveFoldersDoc(socket, workspaceId, docId, pendingUpdate, linkId, observed => matchingOrganizeNode(observed, link));
    return { ...link, storageDocId: docId };
  } finally {
    doc.destroy();
  }
}

export function registerOrganizeTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: { workspaceId?: string }
) {
  async function getSocketContext() {
    const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    return { socket };
  }

  async function saveWorkspaceRootDoc(
    socket: WorkspaceSocket, workspaceId: string, pendingUpdate: DocUpdateCapture,
    collectionId: string, expected: CollectionInfo | null,
  ) {
    const update = pendingUpdate.finish();
    try {
      await pushDocUpdate(socket, workspaceId, workspaceId, Buffer.from(update).toString("base64"));
    } catch {
      // Check the authoritative collection after an uncertain ACK.
    }
    let observed: Y.Doc | undefined;
    try {
      ({ doc: observed } = await loadWorkspaceRootDoc(socket, workspaceId));
      const collections = collectionArray(observed);
      const found = collections ? findCollection(collections, collectionId)?.collection : undefined;
      if (isDeepStrictEqual(found ?? null, expected)) return;
    } catch {
      // A read failure cannot confirm the organizer action.
    } finally {
      observed?.destroy();
    }
    throw new ToolFailure(`Collection '${collectionId}' could not be verified after writing.`, "collection_write_unconfirmed",
      `Use get_collection to check '${collectionId}' before retrying.`);
  }

  async function mutateCollectionEntry({
    workspaceId,
    collectionId,
    update,
  }: {
    workspaceId: string;
    collectionId: string;
    update: (context: {
      socket: any;
      doc: Y.Doc;
      collection: CollectionInfo;
    }) => CollectionMutationPatch | Promise<CollectionMutationPatch>;
  }): Promise<CollectionInfo> {
    const { socket } = await getSocketContext();
    let rootDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      const { doc, pendingUpdate } = await loadWorkspaceRootDoc(socket, workspaceId);
      rootDoc = doc;
      const current = collectionArray(doc);
      if (!current) {
        throw new Error("Workspace does not contain any collections.");
      }
      const found = findCollection(current, collectionId);
      if (!found) {
        throw new Error(`Collection '${collectionId}' was not found.`);
      }

      const patch = await update({
        socket,
        doc,
        collection: found.collection,
      });
      const next: CollectionInfo = { ...found.collection, ...patch };
      if (isDeepStrictEqual(found.collection, next)) return next;
      const nextValue = { ...found.raw, ...patch };

      doc.transact(() => {
        if (found.native) {
          for (const [key, entry] of Object.entries(patch)) found.native.set(key, entry);
        } else {
          current.delete(found.index, 1);
          current.insert(found.index, [nextValue]);
        }
      });
      await saveWorkspaceRootDoc(socket, workspaceId, pendingUpdate, collectionId, next);
      return next;
    } finally {
      rootDoc?.destroy();
      socket.disconnect();
    }
  }

  async function readLegacyCollectionTitle(
    socket: any,
    workspaceId: string,
    entry: WorkspaceDocSummary,
  ): Promise<string | null> {
    // Keep the existing bounded retry for legacy pages with no visible metadata yet.
    const attempts = entry.tags.length > 0 ? 1 : 5;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const snapshot = await loadDoc(socket, workspaceId, entry.id);
      if (snapshot.missing) {
        const pageDoc = new Y.Doc();
        try {
          Y.applyUpdate(pageDoc, Buffer.from(snapshot.missing, "base64"));
          const title = pageDoc.getMap("meta").get("title");
          if (typeof title === "string" && title.trim().length > 0) {
            return title;
          }
        } finally {
          pageDoc.destroy();
        }
      }
      if (attempt + 1 < attempts) {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    return null;
  }

  async function findCollectionRuleMatches(
    socket: any,
    workspaceId: string,
    doc: Y.Doc,
    rules: CollectionInfo["rules"],
  ): Promise<string[]> {
    if (rules.filters.length === 0) {
      return [];
    }

    const meta = doc.getMap("meta");
    const entries = getWorkspacePageEntries(meta, getWorkspaceTagOptionMaps(meta).byId);
    const titleFilters = rules.filters.filter(filter => filter.field === "title");
    const metadataFilters = rules.filters.filter(filter => filter.field !== "title");
    const allowList: string[] = [];

    for (const entry of entries) {
      const matches = (filters: CollectionRuleFilter[]) => rules.match === "any"
        ? filters.some(filter => matchesCollectionRule(entry, filter))
        : filters.every(filter => matchesCollectionRule(entry, filter));
      const metadataMatches = matches(metadataFilters);
      if (rules.match === "any" && metadataMatches) {
        allowList.push(entry.id);
        continue;
      }
      if (rules.match === "all" && !metadataMatches) {
        continue;
      }
      if (titleFilters.length > 0 && entry.title === null) {
        entry.title = await readLegacyCollectionTitle(socket, workspaceId, entry);
      }
      if (matches(titleFilters)) {
        allowList.push(entry.id);
      }
    }
    return allowList;
  }

  async function createFolderInternal({
    workspaceId,
    name,
    parentId,
    index,
  }: {
    workspaceId: string;
    name: string;
    parentId?: string | null;
    index?: string;
  }) {
    const resolvedParentId = parentId ?? null;
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, workspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, workspaceId);
      const nodes = readOrganizeNodes(doc);
      const nodeMap = organizeNodeMap(nodes);
      ensureFolderParent(nodeMap, resolvedParentId);
      const folderIndex = resolveOrganizeIndex(nodes, resolvedParentId, index);
      const folder = stageFolderNode(doc, name, resolvedParentId, folderIndex);
      await saveFoldersDoc(socket, workspaceId, docId, pendingUpdate, folder.id, observed => matchingOrganizeNode(observed, folder));
      return { ...folder, storageDocId: docId };
    } finally {
      socket.disconnect();
    }
  }

  async function updateCollectionRulesInternal({
    workspaceId,
    collectionId,
    rules,
  }: {
    workspaceId: string;
    collectionId: string;
    rules: CollectionInfo["rules"];
  }) {
    const collection = await mutateCollectionEntry({
      workspaceId,
      collectionId,
      update: async ({ socket, doc }) => {
        const allowList = await findCollectionRuleMatches(socket, workspaceId, doc, rules);
        return { rules, allowList };
      },
    });
    return {
      collection,
      matchedDocIds: collection.allowList,
      matchedCount: collection.allowList.length,
    };
  }

  function requireWorkspaceId(workspaceId?: string): string {
    const resolved = workspaceId || defaults.workspaceId;
    if (!resolved) {
      throw new Error("workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment.");
    }
    return resolved;
  }

  const listCollectionsHandler = async ({ workspaceId }: { workspaceId?: string }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    let rootDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { doc } = await loadWorkspaceRootDoc(socket, resolvedWorkspaceId);
      rootDoc = doc;
      const current = collectionArray(doc);
      const collections = current ? readCollections(current) : [];
      return text([...collections].sort((left, right) => left.name.localeCompare(right.name)));
    } finally {
      rootDoc?.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "list_collections",
    {
      title: "List Collections",
      description: "List AFFiNE sidebar collections and their rules. Use this read-only tool before updating, deleting, or adding documents to a collection.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
      },
    },
    listCollectionsHandler as any
  );

  const getCollectionHandler = async ({ workspaceId, collectionId }: { workspaceId?: string; collectionId: string }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    let rootDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { doc } = await loadWorkspaceRootDoc(socket, resolvedWorkspaceId);
      rootDoc = doc;
      const current = collectionArray(doc);
      const collection = current
        ? findCollection(current, collectionId)?.collection
        : undefined;
      if (!collection) {
        throw new Error(`Collection '${collectionId}' was not found.`);
      }
      return text(collection);
    } finally {
      rootDoc?.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "get_collection",
    {
      title: "Get Collection",
      description: "Read one AFFiNE sidebar collection by id, including rules and allow-list. Use list_collections first when the id is unknown.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
      },
    },
    getCollectionHandler as any
  );

  const createCollectionHandler = async ({
    workspaceId,
    name,
    rules,
  }: {
    workspaceId?: string;
    name: string;
    rules?: CollectionRulesInput;
  }) => {
    const parsedRules = rules === undefined ? undefined : CollectionRulesSchema.parse(rules);
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    let rootDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { doc, pendingUpdate } = await loadWorkspaceRootDoc(socket, resolvedWorkspaceId);
      rootDoc = doc;
      const setting = doc.getMap("setting");
      let current = collectionArray(doc);
      const normalizedRules = normalizeCollectionRules(parsedRules);
      const allowList = await findCollectionRuleMatches(socket, resolvedWorkspaceId, doc, normalizedRules);
      if (!current) {
        current = new Y.Array();
        setting.set("collections", current);
      }

      const collection: CollectionInfo = {
        id: generateId(),
        name,
        rules: normalizedRules,
        allowList,
      };

      current.push([collection]);
      await saveWorkspaceRootDoc(socket, resolvedWorkspaceId, pendingUpdate, collection.id, collection);
      return text(collection);
    } finally {
      rootDoc?.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "create_collection",
    {
      title: "Create Collection",
      description: "Create a new AFFiNE sidebar collection with optional rules. This writes workspace sidebar metadata but does not create documents.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        name: FolderName.describe("Collection name"),
        rules: CollectionRulesSchema.optional().describe("Optional rule set to initialize the collection with."),
      },
    },
    createCollectionHandler as any
  );

  const updateCollectionRulesHandler = async ({
    workspaceId,
    collectionId,
    rules,
  }: {
    workspaceId?: string;
    collectionId: string;
    rules: CollectionRulesInput;
  }) => {
    const parsedRules = CollectionRulesSchema.parse(rules);
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const normalizedRules = normalizeCollectionRules(parsedRules);
    const result = await updateCollectionRulesInternal({
      workspaceId: resolvedWorkspaceId,
      collectionId,
      rules: normalizedRules,
    });
    return text({
      workspaceId: resolvedWorkspaceId,
      collectionId,
      rules: normalizedRules,
      allowList: result.collection.allowList,
      matchedDocIds: result.matchedDocIds,
      matchedCount: result.matchedCount,
    });
  };

  server.registerTool(
    "update_collection_rules",
    {
      title: "Update Collection Rules",
      description: "Replace an AFFiNE collection's rules and rebuild its allow-list from current workspace documents. This can change which docs appear in the collection.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
        rules: CollectionRulesSchema.describe("Rule set used to rebuild the collection allow-list."),
      },
    },
    updateCollectionRulesHandler as any
  );

  const updateCollectionHandler = async ({
    workspaceId,
    collectionId,
    name,
  }: {
    workspaceId?: string;
    collectionId: string;
    name?: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const collection = await mutateCollectionEntry({
      workspaceId: resolvedWorkspaceId,
      collectionId,
      update: ({ collection: previous }) => ({
        name: name ?? previous.name,
      }),
    });
    return text(collection);
  };

  server.registerTool(
    "update_collection",
    {
      title: "Update Collection",
      description: "Rename an existing AFFiNE sidebar collection without changing its rules or allow-list.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
        name: FolderName.optional().describe("Updated collection name"),
      },
    },
    updateCollectionHandler as any
  );

  const deleteCollectionHandler = async ({
    workspaceId,
    collectionId,
  }: {
    workspaceId?: string;
    collectionId: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    let rootDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { doc, pendingUpdate } = await loadWorkspaceRootDoc(socket, resolvedWorkspaceId);
      rootDoc = doc;
      const current = collectionArray(doc);
      if (!current) {
        throw new Error("Workspace does not contain any collections.");
      }
      const found = findCollection(current, collectionId);
      if (!found) {
        throw new Error(`Collection '${collectionId}' was not found.`);
      }
      current.delete(found.index, 1);
      await saveWorkspaceRootDoc(socket, resolvedWorkspaceId, pendingUpdate, collectionId, null);
      return text({ success: true, collectionId });
    } finally {
      rootDoc?.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "delete_collection",
    {
      title: "Delete Collection",
      description: "Delete an AFFiNE sidebar collection. This removes the collection metadata but does not delete the documents it referenced.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
      },
    },
    deleteCollectionHandler as any
  );

  const addDocToCollectionHandler = async ({
    workspaceId,
    collectionId,
    docId,
  }: {
    workspaceId?: string;
    collectionId: string;
    docId: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const collection = await mutateCollectionEntry({
      workspaceId: resolvedWorkspaceId,
      collectionId,
      update: ({ doc, collection: previous }) => {
        assertOrganizeTarget(doc, "doc", docId);
        return { allowList: Array.from(new Set([...previous.allowList, docId])) };
      },
    });
    return text(collection);
  };

  server.registerTool(
    "add_doc_to_collection",
    {
      title: "Add Doc To Collection",
      description: "Add an existing document id to an AFFiNE collection allow-list. Use update_collection_rules instead when membership should be rule-driven.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
        docId: DocId,
      },
    },
    addDocToCollectionHandler as any
  );

  const removeDocFromCollectionHandler = async ({
    workspaceId,
    collectionId,
    docId,
  }: {
    workspaceId?: string;
    collectionId: string;
    docId: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const collection = await mutateCollectionEntry({
      workspaceId: resolvedWorkspaceId,
      collectionId,
      update: ({ collection: previous }) => ({
        allowList: previous.allowList.filter(id => id !== docId),
      }),
    });
    return text(collection);
  };

  server.registerTool(
    "remove_doc_from_collection",
    {
      title: "Remove Doc From Collection",
      description: "Remove a document id from an AFFiNE collection allow-list. This does not delete the document or change collection rules.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        collectionId: CollectionId,
        docId: DocId,
      },
    },
    removeDocFromCollectionHandler as any
  );

  const listOrganizeNodesHandler = async ({ workspaceId }: { workspaceId?: string }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      const nodes = sortOrganizeNodes(readOrganizeNodes(doc));
      return text({
        workspaceId: resolvedWorkspaceId,
        storageDocId: docId,
        nodes,
      });
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "list_organize_nodes",
    {
      title: "List Organize Nodes",
      description: "Experimental: list AFFiNE sidebar organize folder and link nodes from the folders workspace DB. Use this before moving or deleting organize nodes.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
      },
    },
    listOrganizeNodesHandler as any
  );

  const createFolderHandler = async ({
    workspaceId,
    name,
    parentId,
    index,
  }: {
    workspaceId?: string;
    name: string;
    parentId?: string | null;
    index?: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    return text(await createFolderInternal({
      workspaceId: resolvedWorkspaceId,
      name,
      parentId,
      index,
    }));
  };

  server.registerTool(
    "create_folder",
    {
      title: "Create Folder",
      description: "Experimental: create an AFFiNE organize folder node in the sidebar tree. This only changes sidebar organization, not document content.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        name: FolderName.describe("Folder name"),
        parentId: FolderId.nullable().optional().describe("Parent folder id. Omit for root-level folders."),
        index: z.string().optional().describe("Optional fractional index. Defaults to append-after-last."),
      },
    },
    createFolderHandler as any
  );

  const createWorkspaceBlueprintHandler = async ({
    workspaceId,
    rootFolderName,
    childFolderNames,
  }: {
    workspaceId?: string;
    rootFolderName: string;
    childFolderNames?: string[];
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const normalizedChildFolderNames = Array.from(
      new Set((childFolderNames ?? []).map(name => name.trim()).filter(Boolean))
    );

    const { socket } = await getSocketContext();
    let foldersDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      foldersDoc = doc;
      const rootIndex = resolveOrganizeIndex(readOrganizeNodes(doc), null);
      const { root, childFolders } = doc.transact(() => {
        const root = stageFolderNode(doc, rootFolderName, null, rootIndex);
        let lastIndex: string | null = null;
        const children = normalizedChildFolderNames.map(name => {
          lastIndex = generateFractionalIndexingKeyBetween(lastIndex, null);
          return stageFolderNode(doc, name, root.id, lastIndex);
        });
        return { root, childFolders: children };
      });
      const rootFolderId = root.id;

      try {
        await saveFoldersDoc(socket, resolvedWorkspaceId, docId, pendingUpdate, rootFolderId, observed =>
          [root, ...childFolders].every(folder => matchingOrganizeNode(observed, folder)));
      } catch (error) {
        // If the ACK was lost, the entire update may already exist. Keep the
        // generated ID so callers can check it before creating another root.
        return toolError(error, {
          retryable: false,
          recoveryGuidance: `Use list_organize_nodes to check for folder ${rootFolderId} before retrying the blueprint.`,
          data: { workspaceId: resolvedWorkspaceId, rootFolderId, storageDocId: docId },
        });
      }

      return text({
        workspaceId: resolvedWorkspaceId,
        rootFolderId,
        rootFolderName,
        childFolders: childFolders.map(folder => ({ ...folder, storageDocId: docId })),
        childFolderCount: childFolders.length,
        storageDocId: docId,
      });
    } finally {
      foldersDoc?.destroy();
      socket.disconnect();
    }
  };

  server.registerTool(
    "create_workspace_blueprint",
    {
      title: "Create Workspace Blueprint",
      description: "Create a simple AFFiNE organize folder blueprint with one root folder and optional child folders in a single update.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        rootFolderName: FolderName.describe("Root folder name"),
        childFolderNames: z.array(FolderName).optional().describe("Optional child folder names to seed under the root folder."),
      },
    },
    createWorkspaceBlueprintHandler as any
  );

  const renameFolderHandler = async ({
    workspaceId,
    folderId,
    name,
  }: {
    workspaceId?: string;
    folderId: string;
    name: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      const nodeMap = organizeNodeMap(readOrganizeNodes(doc));
      const node = ensureNodeIsFolder(nodeMap, folderId);
      if (node.data === name) return text({ id: folderId, name });
      const record = ensureRecord(doc, folderId);
      record.set("data", name);
      await saveFoldersDoc(socket, resolvedWorkspaceId, docId, pendingUpdate, folderId, observed =>
        matchingOrganizeNode(observed, { ...node, data: name }));
      return text({ id: folderId, name });
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "rename_folder",
    {
      title: "Rename Folder",
      description: "Experimental: rename an AFFiNE organize folder node. This changes sidebar metadata only and does not rename documents inside the folder.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        folderId: FolderId,
        name: FolderName,
      },
    },
    renameFolderHandler as any
  );

  const deleteFolderHandler = async ({
    workspaceId,
    folderId,
  }: {
    workspaceId?: string;
    folderId: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      const deletedIds = collectOrganizeSubtreeIds(readOrganizeNodes(doc), folderId);
      for (const currentId of deletedIds) {
        deleteRecord(ensureRecord(doc, currentId));
      }

      await saveFoldersDoc(socket, resolvedWorkspaceId, docId, pendingUpdate, folderId, observed =>
        deletedIds.every(id => observed.share.has(id) && observed.getMap(id).get("$$DELETED") === true));
      return text({ success: true, deletedIds });
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "delete_folder",
    {
      title: "Delete Folder",
      description: "Experimental: delete an AFFiNE organize folder and every nested folder or link node. This is destructive for sidebar organization but does not delete target documents, tags, or collections.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        folderId: FolderId,
      },
    },
    deleteFolderHandler as any
  );

  const moveOrganizeNodeHandler = async ({
    workspaceId,
    nodeId,
    parentId,
    index,
  }: {
    workspaceId?: string;
    nodeId: string;
    parentId?: string | null;
    index?: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const resolvedParentId = parentId ?? null;
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      const nodes = readOrganizeNodes(doc);
      const nodeMap = organizeNodeMap(nodes);
      const node = nodeMap.get(nodeId);
      if (!node) {
        throw new Error(`Organize node '${nodeId}' was not found.`);
      }
      ensureFolderParent(nodeMap, resolvedParentId);
      if (resolvedParentId === null && node.type !== "folder") {
        throw new Error("Root organize section can only contain folders.");
      }
      if (resolvedParentId && node.type === "folder" && isAncestor(nodeMap, resolvedParentId, nodeId)) {
        throw new Error("Cannot move a folder into itself or its descendant.");
      }
      const nextIndex = resolveOrganizeIndex(nodes.filter(entry => entry.id !== nodeId), resolvedParentId, index);
      const record = ensureRecord(doc, nodeId);
      record.set("parentId", resolvedParentId);
      record.set("index", nextIndex);
      await saveFoldersDoc(socket, resolvedWorkspaceId, docId, pendingUpdate, nodeId, observed =>
        matchingOrganizeNode(observed, { ...node, parentId: resolvedParentId, index: nextIndex }));
      return text({ id: nodeId, parentId: resolvedParentId, index: nextIndex });
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "move_organize_node",
    {
      title: "Move Organize Node",
      description: "Experimental: move an AFFiNE organize folder or link node to another folder or root. This preserves the target document, tag, or collection and changes only sidebar placement.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        nodeId: OrganizeNodeId,
        parentId: FolderId.nullable().optional().describe("Destination folder id. Omit for root-level placement."),
        index: z.string().optional().describe("Optional fractional index. Defaults to append-after-last."),
      },
    },
    moveOrganizeNodeHandler as any
  );

  const addOrganizeLinkHandler = async ({
    workspaceId,
    folderId,
    type,
    targetId,
    index,
  }: {
    workspaceId?: string;
    folderId: string;
    type: "doc" | "tag" | "collection";
    targetId: string;
    index?: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const link = await addOrganizeLinkToFolder(socket, resolvedWorkspaceId, {
        folderId,
        type,
        targetId,
        index,
      });
      return text(link);
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "add_organize_link",
    {
      title: "Add Organize Link",
      description: "Experimental: add a doc, tag, or collection link under an AFFiNE organize folder. Use move_organize_node for an existing link node instead of creating a duplicate link.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        folderId: FolderId,
        type: z.enum(["doc", "tag", "collection"]).describe("Type of target represented by the organize link."),
        targetId: z.string().min(1).describe("Target doc/tag/collection id"),
        index: z.string().optional().describe("Optional fractional index. Defaults to append-after-last."),
      },
    },
    addOrganizeLinkHandler as any
  );

  const deleteOrganizeLinkHandler = async ({
    workspaceId,
    nodeId,
  }: {
    workspaceId?: string;
    nodeId: string;
  }) => {
    const resolvedWorkspaceId = requireWorkspaceId(workspaceId);
    const { socket } = await getSocketContext();
    try {
      await joinWorkspace(socket, resolvedWorkspaceId);
      const { docId, doc, pendingUpdate } = await loadFoldersDoc(socket, resolvedWorkspaceId);
      const nodeMap = organizeNodeMap(readOrganizeNodes(doc));
      const node = nodeMap.get(nodeId);
      if (!node || node.type === "folder") {
        throw new Error(`Organize link '${nodeId}' was not found.`);
      }
      deleteRecord(ensureRecord(doc, nodeId));
      await saveFoldersDoc(socket, resolvedWorkspaceId, docId, pendingUpdate, nodeId, observed =>
        observed.share.has(nodeId) && observed.getMap(nodeId).get("$$DELETED") === true);
      return text({ success: true, nodeId });
    } finally {
      socket.disconnect();
    }
  };

  server.registerTool(
    "delete_organize_link",
    {
      title: "Delete Organize Link",
      description: "Experimental: delete an AFFiNE organize doc, tag, or collection link node. This removes only the sidebar link, not the target resource.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        nodeId: OrganizeNodeId,
      },
    },
    deleteOrganizeLinkHandler as any
  );
}
