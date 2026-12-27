import { captureDocUpdate, type DocUpdateCapture } from "../util/docUpdate.js";
import { z } from "zod/v3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { generateKeyBetween } from "fractional-indexing";
import * as Y from "yjs";
import { GraphQLClient } from "../graphqlClient.js";
import { text, ToolFailure } from "../util/mcp.js";
import { secureRandomString } from "../util/random.js";
import { docPropertiesDocId } from "../util/docCreator.js";
import {
  wsUrlFromGraphQLEndpoint,
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
  pushDocUpdate,
} from "../ws.js";

/**
 * Doc custom properties live in dedicated Yjs sub-docs synced by guid, NOT in
 * the page doc or the workspace root meta. AFFiNE's WorkspaceDB (an ORM on top
 * of Yjs) maps one table to one sub-doc whose wire id is `db$<workspaceId>$<tableName>`:
 *
 *  - `db$<workspaceId>$docCustomPropertyInfo`: the workspace-wide property *definitions*
 *     (schema). Top-level YMap keyed by propertyId -> { id, name, type, index,
 *     icon, show, isDeleted }.
 *  - `db$<workspaceId>$docProperties`: the per-doc property *values*. Top-level YMap keyed by
 *     docId -> { id, ...builtins, "custom:<propertyId>": <value> }.
 *
 * A custom property must have a definition in `db$<workspaceId>$docCustomPropertyInfo` to be
 * rendered/editable in the AFFiNE UI. Writing a value without a matching
 * definition stores orphan data that the UI ignores.
 *
 * Values are stored as strings, encoded per type:
 *  - text:     raw string
 *  - number:   stringified number
 *  - checkbox: "true" | "false"
 *  - date:     "YYYY-MM-DD"
 *
 * References (AFFiNE repo):
 *  - modules/db/services/db.ts -> normalized guid `db$${tableName}`
 *  - nbstore/utils/id-converter.ts -> workspace-scoped wire id
 *  - orm/core/adapters/yjs/table.ts -> record = top-level YMap keyed by primary key
 *  - modules/doc/entities/record.ts -> value key is `custom:<propertyId>`
 */

/** AFFiNE sync gateway id for workspace custom-property definitions. */
function customPropertyInfoDocId(workspaceId: string): string {
  return `db$${workspaceId}$docCustomPropertyInfo`;
}
const DELETED_FLAG = "$$DELETED";
const CUSTOM_PREFIX = "custom:";

const SUPPORTED_TYPES = ["text", "number", "checkbox", "date"] as const;
type SupportedType = (typeof SUPPORTED_TYPES)[number];

const CHECKBOX_TRUE: unknown[] = [true, 1, "true", "1", "yes"];
const CHECKBOX_FALSE: unknown[] = [false, 0, "false", "0", "no"];

const WorkspaceId = z.string().min(1, "workspaceId required");
const DocId = z.string().min(1, "docId required");

const NANOID_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";

/** Generate a 21-char nanoid-style id, matching AFFiNE's property id format. */
function generatePropertyId(): string {
  return secureRandomString(21, NANOID_ALPHABET);
}

type PropertyDefinition = {
  key: string;
  id: string;
  name: string | null;
  type: string;
  index: string | null;
  icon: string | null;
  show: string | null;
};

/**
 * Read all live custom-property definitions from the `db$<workspaceId>$docCustomPropertyInfo`
 * sub-doc, skipping soft-deleted and empty records.
 */
function readPropertyDefinitions(doc: Y.Doc): PropertyDefinition[] {
  const defs: PropertyDefinition[] = [];
  // Records are top-level (root) Yjs types keyed by id. After applyUpdate, root
  // types are generic AbstractType until doc.getMap(key) casts them, so an
  // `instanceof Y.Map` check would skip every record. Mirror AFFiNE's ORM
  // adapter and materialize each record via getMap.
  for (const key of doc.share.keys()) {
    const data = doc.getMap(key).toJSON() as Record<string, unknown>;
    if (data[DELETED_FLAG] === true || data.isDeleted === true) continue;
    if (Object.keys(data).length === 0) continue;
    const type = typeof data.type === "string" ? data.type : "unknown";
    defs.push({
      key,
      id: typeof data.id === "string" ? data.id : key,
      name: typeof data.name === "string" ? data.name : null,
      type,
      index: typeof data.index === "string" ? data.index : null,
      icon: typeof data.icon === "string" ? data.icon : null,
      show: typeof data.show === "string" ? data.show : null,
    });
  }
  defs.sort((a, b) => {
    const left = a.index ?? "";
    const right = b.index ?? "";
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return defs;
}

/**
 * Resolve a definition by exact id, then by unique case-insensitive name.
 * Throws if a name matches more than one definition.
 */
function resolveDefinition(
  defs: PropertyDefinition[],
  property: string
): PropertyDefinition | null {
  const byId = defs.find((d) => d.id === property);
  if (byId) return byId;
  const lowered = property.trim().toLowerCase();
  const byName = defs.filter((d) => (d.name || "").trim().toLowerCase() === lowered);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(
      `Property name "${property}" is ambiguous (${byName.length} matches). Use the property id instead.`
    );
  }
  return null;
}

/** Compute the next fractional index, appending after the current last definition. */
function nextIndex(defs: PropertyDefinition[]): string {
  const indexes = defs
    .map((d) => d.index)
    .filter((i): i is string => typeof i === "string" && i.length > 0)
    .sort();
  const last = indexes.length ? indexes[indexes.length - 1] : null;
  return generateKeyBetween(last, null);
}

/** Encode a JS value into AFFiNE's per-type string representation; throws on invalid input. */
function encodeValue(type: SupportedType, value: unknown): string {
  switch (type) {
    case "checkbox": {
      const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
      if (CHECKBOX_TRUE.includes(normalized)) return "true";
      if (CHECKBOX_FALSE.includes(normalized)) return "false";
      throw new Error(`checkbox property requires true or false, got ${JSON.stringify(value)}`);
    }
    case "number": {
      const input = typeof value === "string" ? value.trim() : value;
      const n = typeof input === "number" || (typeof input === "string" && input.length > 0)
        ? Number(input)
        : NaN;
      if (!Number.isFinite(n)) {
        throw new Error(`number property requires a numeric value, got ${JSON.stringify(value)}`);
      }
      return String(n);
    }
    case "date": {
      const s = String(value).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        throw new Error(`date property requires "YYYY-MM-DD", got ${JSON.stringify(value)}`);
      }
      const parsed = new Date(`${s}T00:00:00.000Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
        throw new Error(`date property requires a valid "YYYY-MM-DD" date, got ${JSON.stringify(value)}`);
      }
      return s;
    }
    case "text":
    default:
      return String(value);
  }
}

/** Decode a stored string back into a typed JS value for output. */
function decodeValue(type: string, raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  switch (type) {
    case "checkbox":
      return raw === "true" || raw === true;
    case "number": {
      if (typeof raw === "string" && !raw.trim()) return raw;
      const n = Number(raw);
      return Number.isFinite(n) ? n : raw;
    }
    default:
      return raw;
  }
}

/** Decode one storage namespace without mixing native and legacy records. */
function propertyListing(infoDoc: Y.Doc, propsDoc: Y.Doc, docId: string) {
  const defs = readPropertyDefinitions(infoDoc);
  const storedRecord = propsDoc.share.has(docId)
    ? (propsDoc.getMap(docId).toJSON() as Record<string, unknown>)
    : {};
  const record = storedRecord[DELETED_FLAG] === true ? {} : storedRecord;

  const byId = new Map(defs.map((d) => [d.id, d]));
  const properties = defs.map((def) => {
    const raw = record[CUSTOM_PREFIX + def.id];
    return {
      propertyId: def.id,
      name: def.name,
      type: def.type,
      value: decodeValue(def.type, raw),
      set: raw !== undefined && raw !== null,
    };
  });

  // Surface custom values that have no matching (live) definition.
  const orphans = Object.keys(record)
    .filter((k) => k.startsWith(CUSTOM_PREFIX))
    .map((k) => k.slice(CUSTOM_PREFIX.length))
    .filter((id) => !byId.has(id))
    .map((id) => ({ propertyId: id, value: record[CUSTOM_PREFIX + id] }));
  return { definitions: defs.map(({ key: _key, ...definition }) => definition), properties, orphanValues: orphans };
}

/** Validate the row identity before changing any native property on it. */
function existingPropertyRecordId(record: Y.Map<unknown>, docId: string): unknown {
  const id = record.get("id");
  if (id !== null && id !== undefined && id !== docId
    && !(typeof id === "string" && !id.trim())) {
    throw new Error(`Document ${docId} has a conflicting id property; it was preserved.`);
  }
  if (record.get(DELETED_FLAG) === true) {
    throw new Error(`Document ${docId} has a deleted properties record; it was preserved.`);
  }
  return id;
}

/** Register document custom-property and native journal tools on the MCP server. */
export function registerPropertyTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: { workspaceId?: string }
) {
  /** Snapshot the current GraphQL endpoint and auth material for WebSocket use. */
  async function getCookieAndEndpoint() {
    return await gql.getConnectionAuth();
  }

  /** Resolve the workspace id from the argument or the configured default; throws if absent. */
  function requireWorkspaceId(workspaceId?: string): string {
    const id = workspaceId || defaults.workspaceId;
    if (!id) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID in environment."
      );
    }
    return id;
  }

  function applyPropertySnapshot(doc: Y.Doc, base64: string): void {
    try {
      Y.applyUpdate(doc, Buffer.from(base64, "base64"));
    } catch {
      throw new ToolFailure("AFFiNE did not return a complete property snapshot.", "doc_property_snapshot_unconfirmed");
    }
  }

  function assertCompletePropertySnapshot(doc: Y.Doc): void {
    if (doc.store.pendingStructs || doc.store.pendingDs) {
      throw new ToolFailure("AFFiNE did not return a complete property snapshot.", "doc_property_snapshot_unconfirmed");
    }
  }

  function applyCompletePropertySnapshot(doc: Y.Doc, base64: string): void {
    applyPropertySnapshot(doc, base64);
    assertCompletePropertySnapshot(doc);
  }

  /** Load a WorkspaceDB sub-doc by guid and return it with its local-transaction capture. */
  async function loadSubdoc(
    socket: any,
    workspaceId: string,
    guid: string,
    options: { fillFromUnscoped?: string } = {}
  ): Promise<{ doc: Y.Doc; pendingUpdate: DocUpdateCapture; existed: boolean }> {
    const snapshot = await loadDoc(socket, workspaceId, guid);
    const doc = new Y.Doc();
    try {
      let existed = false;
      if (snapshot.missing) {
        applyPropertySnapshot(doc, snapshot.missing);
        if (options.fillFromUnscoped && (doc.store.pendingStructs || doc.store.pendingDs)) {
          const unscoped = await loadDoc(socket, workspaceId, options.fillFromUnscoped).catch(() => undefined);
          if (unscoped?.missing) applyPropertySnapshot(doc, unscoped.missing);
        }
        assertCompletePropertySnapshot(doc);
        existed = true;
      }
      return { doc, pendingUpdate: captureDocUpdate(doc), existed };
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  /** Push only the captured local transactions back to the sync gateway. */
  async function pushSubdoc(
    socket: any,
    workspaceId: string,
    guid: string,
    pendingUpdate: DocUpdateCapture,
    confirm: (observed: Y.Doc) => boolean,
    failure: ToolFailure,
  ) {
    const delta = pendingUpdate.finish();
    try {
      await pushDocUpdate(socket, workspaceId, guid, Buffer.from(delta).toString("base64"));
    } catch {
      // Reconcile the intended state after an uncertain ACK without replaying the update.
    }
    let observed: Y.Doc | undefined;
    try {
      const snapshot = await loadSubdoc(socket, workspaceId, guid);
      observed = snapshot.doc;
      if (snapshot.existed && confirm(observed)) return;
    } catch {
      // An unavailable read cannot confirm the write.
    } finally {
      observed?.destroy();
    }
    throw failure;
  }

  function propertyWriteFailure(entityId: string) {
    return new ToolFailure(
      "The document property write could not be verified.",
      "doc_property_write_unconfirmed",
      `Inspect the property or document ${entityId} in AFFiNE before retrying.`,
    );
  }

  /** Throw if the workspace root or the docId is not found in workspace metadata. */
  async function assertDocExists(socket: any, workspaceId: string, docId: string, requireActive = false) {
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (!snapshot.missing) {
      throw new Error(`Workspace root document not found for workspace ${workspaceId}`);
    }
    const wsDoc = new Y.Doc();
    try {
      applyCompletePropertySnapshot(wsDoc, snapshot.missing);
      const pages = wsDoc.getMap("meta").get("pages");
      const page = pages instanceof Y.Array
        ? pages.toArray().find((p: unknown) => p instanceof Y.Map && p.get("id") === docId)
        : undefined;
      if (!(page instanceof Y.Map)) {
        throw new Error(`docId ${docId} is not present in workspace ${workspaceId}`);
      }
      if (requireActive) {
        const inTrash = page.get("inTrash");
        const trash = page.get("trash");
        const trashDate = page.get("trashDate");
        const trashed = typeof inTrash === "boolean"
          ? inTrash
          : typeof trash === "boolean"
            ? trash
            : typeof trashDate === "number" && trashDate > 0;
        if (trashed) {
          throw new Error(`Document ${docId} is in trash. Restore it before setting its journal date.`);
        }
      }
    } finally {
      wsDoc.destroy();
    }
  }

  /** Set AFFiNE's native journal date without changing other document properties. */
  const setDocJournalHandler = async (parsed: { workspaceId?: string; docId: string; date: string | null }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const date = parsed.date === null ? null : encodeValue("date", parsed.date);
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let propsDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      await assertDocExists(socket, workspaceId, parsed.docId, true);
      const guid = docPropertiesDocId(workspaceId);
      const loaded = await loadSubdoc(socket, workspaceId, guid);
      propsDoc = loaded.doc;
      if (date === null && !propsDoc.share.has(parsed.docId)) {
        return text({ workspaceId, docId: parsed.docId, date, updated: false });
      }

      const record = propsDoc.getMap(parsed.docId);
      const existingId = existingPropertyRecordId(record, parsed.docId);
      const updated = date === null
        ? record.has("journal")
        : record.get("journal") !== date || existingId !== parsed.docId;
      if (!updated) return text({ workspaceId, docId: parsed.docId, date, updated });

      propsDoc.transact(() => {
        if (date === null) {
          record.delete("journal");
        } else {
          if (existingId !== parsed.docId) record.set("id", parsed.docId);
          if (record.get("journal") !== date) record.set("journal", date);
        }
      });
      await pushSubdoc(socket, workspaceId, guid, loaded.pendingUpdate, confirmedDoc => {
        if (!confirmedDoc.share.has(parsed.docId)) return false;
        const confirmed = confirmedDoc.getMap(parsed.docId);
        return confirmed.get(DELETED_FLAG) !== true
          && confirmed.get("id") === (date === null ? existingId : parsed.docId)
          && (date === null ? !confirmed.has("journal") : confirmed.get("journal") === date);
      }, new ToolFailure(
        "Document journal write could not be confirmed.",
        "doc_journal_write_failed",
        `Inspect document ${parsed.docId} in AFFiNE before retrying; the write may have persisted.`,
      ));
      return text({ workspaceId, docId: parsed.docId, date, updated });
    } finally {
      propsDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "set_doc_journal",
    {
      title: "Set Document Journal Date",
      description:
        "Set or clear AFFiNE's native Journal date for a document. Use YYYY-MM-DD or null to remove it; customJournal and custom properties are preserved.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        date: z.string().nullable().describe("Native journal date in YYYY-MM-DD format, or null to clear it"),
      },
    },
    setDocJournalHandler as any
  );

  // ---------------------------------------------------------------------------
  // list_doc_properties
  // ---------------------------------------------------------------------------
  /** Handle `list_doc_properties`: definitions, decoded per-doc values, and orphan values. */
  const listDocPropertiesHandler = async (parsed: { workspaceId?: string; docId: string; includeLegacy?: boolean }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let infoDoc: Y.Doc | undefined;
    let propsDoc: Y.Doc | undefined;
    let legacyInfo: Y.Doc | undefined;
    let legacyProps: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      await assertDocExists(socket, workspaceId, parsed.docId);

      ({ doc: infoDoc } = await loadSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId)));
      ({ doc: propsDoc } = await loadSubdoc(socket, workspaceId, docPropertiesDocId(workspaceId), {
        fillFromUnscoped: "db$docProperties",
      }));
      const native = propertyListing(infoDoc, propsDoc, parsed.docId);
      if (parsed.includeLegacy) {
        try {
          ({ doc: legacyInfo } = await loadSubdoc(socket, workspaceId, "db$docCustomPropertyInfo"));
          ({ doc: legacyProps } = await loadSubdoc(socket, workspaceId, "db$docProperties"));
        } catch (error) {
          // Some servers deny the old unscoped IDs. Keep the scoped result
          // and report that legacy data could not be inspected.
          if (!(error instanceof Error) || !(error.name === "DOC_ACTION_DENIED"
            || (error as { code?: unknown }).code === "DOC_ACTION_DENIED")) throw error;
          return text({ workspaceId, docId: parsed.docId, ...native, legacyUnavailable: true });
        }
        return text({ workspaceId, docId: parsed.docId, ...native, legacy: propertyListing(legacyInfo, legacyProps, parsed.docId) });
      }
      return text({ workspaceId, docId: parsed.docId, ...native });
    } finally {
      legacyProps?.destroy();
      legacyInfo?.destroy();
      propsDoc?.destroy();
      infoDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "list_doc_properties",
    {
      title: "List Document Properties",
      description:
        "List native workspace custom-property definitions and document values. Set includeLegacy to read older unscoped data separately for recovery; this never migrates or writes data.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        includeLegacy: z.boolean().optional().describe("Include retained pre-3.8.4 data in a separate legacy result for manual recovery"),
      },
    },
    listDocPropertiesHandler as any
  );

  // ---------------------------------------------------------------------------
  // create_custom_property
  // ---------------------------------------------------------------------------
  /** Handle `create_custom_property`: append a new workspace-wide definition. */
  const createCustomPropertyHandler = async (parsed: {
    workspaceId?: string;
    name: string;
    type: SupportedType;
    icon?: string;
  }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const name = parsed.name.trim();
    if (!name) throw new Error("name is required");

    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let infoDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      const { doc, pendingUpdate } = await loadSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId));
      infoDoc = doc;
      const defs = readPropertyDefinitions(doc);

      const id = generatePropertyId();
      const index = nextIndex(defs);

      const record = doc.getMap(id);
      record.set("id", id);
      record.set("name", name);
      record.set("type", parsed.type);
      record.set("index", index);
      if (parsed.icon) record.set("icon", parsed.icon);

      await pushSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId), pendingUpdate, observed => {
        return readPropertyDefinitions(observed).some(def =>
          def.id === id && def.name === name && def.type === parsed.type && def.index === index
          && def.icon === (parsed.icon || null));
      }, propertyWriteFailure(id));

      return text({
        workspaceId,
        propertyId: id,
        name,
        type: parsed.type,
        index,
        created: true,
      });
    } finally {
      infoDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "create_custom_property",
    {
      title: "Create Custom Property",
      description:
        "Create a workspace-wide custom property definition (text, number, checkbox, or date). Returns its propertyId.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        name: z.string().min(1).describe("Display name of the property"),
        type: z.enum(SUPPORTED_TYPES).describe("Property value type"),
        icon: z.string().optional().describe("Optional icon name"),
      },
    },
    createCustomPropertyHandler as any
  );

  // ---------------------------------------------------------------------------
  // delete_custom_property
  // ---------------------------------------------------------------------------
  /** Handle `delete_custom_property`: soft-delete a definition by id or name. */
  const deleteCustomPropertyHandler = async (parsed: {
    workspaceId?: string;
    property: string;
  }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let infoDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      const { doc, pendingUpdate } = await loadSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId));
      infoDoc = doc;
      const defs = readPropertyDefinitions(doc);
      const def = resolveDefinition(defs, parsed.property);
      if (!def) {
        throw new Error(`No custom property matches "${parsed.property}" in workspace ${workspaceId}`);
      }
      // Mirror AFFiNE: keep the record for legacy override, flag it deleted.
      const record = doc.getMap(def.key);
      record.set("isDeleted", true);

      await pushSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId), pendingUpdate, observed =>
        observed.share.has(def.key) && observed.getMap(def.key).get("isDeleted") === true, propertyWriteFailure(def.id));

      return text({ workspaceId, propertyId: def.id, name: def.name, deleted: true });
    } finally {
      infoDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "delete_custom_property",
    {
      title: "Delete Custom Property",
      description:
        "Soft-delete a workspace custom property definition (by propertyId or name). Existing values are hidden.",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        property: z.string().min(1).describe("Property id or name"),
      },
    },
    deleteCustomPropertyHandler as any
  );

  // ---------------------------------------------------------------------------
  // set_doc_property
  // ---------------------------------------------------------------------------
  /** Handle `set_doc_property`: validate, encode, and upsert a doc's property value. */
  const setDocPropertyHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    property: string;
    value: string | number | boolean;
  }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let definitionsDoc: Y.Doc | undefined;
    let propertyDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      await assertDocExists(socket, workspaceId, parsed.docId);

      const { doc: infoDoc } = await loadSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId));
      definitionsDoc = infoDoc;
      const defs = readPropertyDefinitions(infoDoc);
      const def = resolveDefinition(defs, parsed.property);
      if (!def) {
        throw new Error(
          `No custom property matches "${parsed.property}". Create it first with create_custom_property.`
        );
      }
      if (!SUPPORTED_TYPES.includes(def.type as SupportedType)) {
        throw new Error(
          `Property "${def.name || def.id}" has type "${def.type}", which set_doc_property cannot edit. Supported: ${SUPPORTED_TYPES.join(", ")}.`
        );
      }
      const encoded = encodeValue(def.type as SupportedType, parsed.value);

      const { doc, pendingUpdate } = await loadSubdoc(socket, workspaceId, docPropertiesDocId(workspaceId));
      propertyDoc = doc;
      const record = doc.getMap(parsed.docId);
      const key = CUSTOM_PREFIX + def.id;
      const existingId = existingPropertyRecordId(record, parsed.docId);
      const updated = existingId !== parsed.docId || record.get(key) !== encoded;
      if (updated) {
        if (existingId !== parsed.docId) record.set("id", parsed.docId);
        if (record.get(key) !== encoded) record.set(key, encoded);
        await pushSubdoc(socket, workspaceId, docPropertiesDocId(workspaceId), pendingUpdate, observed => {
          if (!observed.share.has(parsed.docId)) return false;
          const candidate = observed.getMap(parsed.docId);
          return existingPropertyRecordId(candidate, parsed.docId) === parsed.docId && candidate.get(key) === encoded;
        }, propertyWriteFailure(parsed.docId));
      }

      return text({
        workspaceId,
        docId: parsed.docId,
        propertyId: def.id,
        name: def.name,
        type: def.type,
        value: decodeValue(def.type, encoded),
        stored: encoded,
        updated,
      });
    } finally {
      propertyDoc?.destroy();
      definitionsDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "set_doc_property",
    {
      title: "Set Document Property",
      description:
        "Set a document's custom property value (property by id or name). Value is validated against the property type (text/number/checkbox/date).",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        property: z.string().min(1).describe("Property id or name"),
        value: z
          .union([z.string(), z.number(), z.boolean()])
          .describe("Value; coerced per property type (checkbox->bool, number, date YYYY-MM-DD, text)"),
      },
    },
    setDocPropertyHandler as any
  );

  // ---------------------------------------------------------------------------
  // clear_doc_property
  // ---------------------------------------------------------------------------
  /** Handle `clear_doc_property`: remove a doc's value for a property (by id or name). */
  const clearDocPropertyHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    property: string;
  }) => {
    const workspaceId = requireWorkspaceId(parsed.workspaceId);
    const { endpoint, cookie, bearer } = await getCookieAndEndpoint();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    let definitionsDoc: Y.Doc | undefined;
    let propertyDoc: Y.Doc | undefined;
    try {
      await joinWorkspace(socket, workspaceId);
      await assertDocExists(socket, workspaceId, parsed.docId);

      const { doc: infoDoc } = await loadSubdoc(socket, workspaceId, customPropertyInfoDocId(workspaceId));
      definitionsDoc = infoDoc;
      const defs = readPropertyDefinitions(infoDoc);
      const def = resolveDefinition(defs, parsed.property);
      // Allow clearing by raw id even if the definition was already deleted.
      const propertyId = def?.id ?? parsed.property;

      const { doc, pendingUpdate } = await loadSubdoc(socket, workspaceId, docPropertiesDocId(workspaceId));
      propertyDoc = doc;
      let cleared = false;
      const key = CUSTOM_PREFIX + propertyId;
      if (doc.share.has(parsed.docId)) {
        const record = doc.getMap(parsed.docId);
        existingPropertyRecordId(record, parsed.docId);
        if (record.has(key)) {
          record.delete(key);
          cleared = true;
        }
      }
      if (cleared) {
        await pushSubdoc(socket, workspaceId, docPropertiesDocId(workspaceId), pendingUpdate, observed => {
          if (!observed.share.has(parsed.docId)) return true;
          const candidate = observed.getMap(parsed.docId);
          existingPropertyRecordId(candidate, parsed.docId);
          return !candidate.has(key);
        }, propertyWriteFailure(parsed.docId));
      }

      return text({ workspaceId, docId: parsed.docId, propertyId, cleared });
    } finally {
      propertyDoc?.destroy();
      definitionsDoc?.destroy();
      socket.disconnect();
    }
  };
  server.registerTool(
    "clear_doc_property",
    {
      title: "Clear Document Property",
      description: "Remove a custom property value from a document (property by id or name).",
      inputSchema: {
        workspaceId: WorkspaceId.optional(),
        docId: DocId,
        property: z.string().min(1).describe("Property id or name"),
      },
    },
    clearDocPropertyHandler as any
  );
}
