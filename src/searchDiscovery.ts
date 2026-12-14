import * as Y from "yjs";
import { decodeDocumentSnapshotBase64 } from "./documentSnapshot.js";
import type { GraphQLClient } from "./graphqlClient.js";
import { ToolFailure } from "./util/mcp.js";
import {
  connectWorkspaceSocket,
  joinWorkspace,
  listWorkspaceLifecycleDocs,
  loadDoc,
  usesWorkspaceLifecycle,
  wsUrlFromGraphQLEndpoint,
} from "./ws.js";
import { searchWorkspaceAccessFailure, validSearchId, waitForSearch } from "./workspaceSearch.js";

const DISCOVERY_DEADLINE_MS = 15_000;
const SCOPE_QUERY = `query WorkspaceSearchScope($workspaceId: String!) {
  workspace(id: $workspaceId) { id }
}`;

type SearchDiscovery = { docIds: string[]; truncated: boolean };
type DiscoveryGraphQL = Pick<GraphQLClient, "request" | "getConnectionAuth">;

function unavailable() {
  return new ToolFailure(
    "AFFiNE did not return a usable workspace document inventory.",
    "workspace_search_discovery_unavailable",
    "Check the workspace and its synchronization settings, or provide explicit document IDs.",
  );
}

function denied() {
  return new ToolFailure("The requested workspace is unavailable.", "access_denied");
}

function finishInventory(docIds: Set<string>, incomplete: boolean): SearchDiscovery {
  return { docIds: [...docIds].sort(), truncated: incomplete };
}

function readLegacyInventory(snapshot: string, workspaceId: string): SearchDiscovery {
  const root = new Y.Doc();
  try {
    Y.applyUpdate(root, decodeDocumentSnapshotBase64(snapshot));
    const pages = root.getMap("meta").get("pages");
    if (root.store.pendingStructs || root.store.pendingDs || !(pages instanceof Y.Array)) {
      throw unavailable();
    }
    const docIds = new Set<string>();
    const excluded = new Set<string>();
    let incomplete = false;
    for (const page of pages as Y.Array<unknown>) {
      if (!(page instanceof Y.Map)) {
        incomplete = true;
        continue;
      }
      const id: unknown = page.get("id");
      if (typeof id !== "string" || !validSearchId(id) || id === workspaceId) {
        incomplete = true;
        continue;
      }
      const legacyFlag: unknown = page.get("inTrash");
      const flag: unknown = page.get("trash");
      const date: unknown = page.get("trashDate");
      const malformed = (legacyFlag != null && typeof legacyFlag !== "boolean")
        || (flag != null && typeof flag !== "boolean")
        || (date != null && (typeof date !== "number" || !Number.isFinite(date) || date < 0));
      // Conflicting rows can linger after concurrent changes. If any row marks
      // the ID as trashed or has an invalid state, exclude the ID entirely.
      // AFFiNE can restore a page by setting trash=false without removing
      // legacy inTrash metadata. Prefer a canonical flag within a single row.
      const trashed = flag ?? legacyFlag ?? (typeof date === "number" && date > 0);
      if (malformed || trashed) {
        excluded.add(id);
        incomplete ||= malformed;
      } else {
        docIds.add(id);
      }
    }
    for (const id of excluded) docIds.delete(id);
    return finishInventory(docIds, incomplete);
  } finally {
    root.destroy();
  }
}

/** Candidates only. Callers must freshly check Doc.Read before loading or returning any document. */
export async function discoverSearchDocuments(
  gql: DiscoveryGraphQL, workspaceId: string, signal?: AbortSignal,
): Promise<SearchDiscovery> {
  signal?.throwIfAborted();
  if (!validSearchId(workspaceId)) {
    throw new ToolFailure("Invalid workspaceId.", "invalid_arguments");
  }
  const timeout = AbortSignal.timeout(DISCOVERY_DEADLINE_MS);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const expiresAt = performance.now() + DISCOVERY_DEADLINE_MS;
  let socket: Awaited<ReturnType<typeof connectWorkspaceSocket>> | undefined;
  try {
    const data = await waitForSearch(
      gql.request<{ workspace?: { id?: string } | null }>(SCOPE_QUERY, { workspaceId }, budget), budget,
    );
    budget.throwIfAborted();
    if (data?.workspace?.id !== workspaceId) throw denied();

    const { endpoint, cookie, bearer } = await waitForSearch(gql.getConnectionAuth(), budget);
    budget.throwIfAborted();
    const connecting = connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer)
      .then(connected => {
        if (budget.aborted) connected.disconnect();
        return connected;
      });
    socket = await waitForSearch(connecting, budget);
    budget.throwIfAborted();
    let inventory: SearchDiscovery;
    if (usesWorkspaceLifecycle(socket)) {
      // Protocol 2 uses an access-filtered inventory and owns trash state.
      const docs = await waitForSearch(listWorkspaceLifecycleDocs(socket, workspaceId), budget);
      const ids = new Set<string>();
      let incomplete = false;
      for (const { docId, lifecycle } of docs) {
        if (lifecycle !== null) continue;
        if (docId !== workspaceId && validSearchId(docId)) ids.add(docId);
        else incomplete = true;
      }
      inventory = finishInventory(ids, incomplete);
    } else {
      await waitForSearch(joinWorkspace(socket, workspaceId), budget);
      budget.throwIfAborted();
      const snapshot = await waitForSearch(loadDoc(socket, workspaceId, workspaceId), budget);
      budget.throwIfAborted();
      if (typeof snapshot.missing !== "string") throw unavailable();
      inventory = readLegacyInventory(snapshot.missing, workspaceId);
    }
    budget.throwIfAborted();
    if (performance.now() >= expiresAt) throw unavailable();
    return inventory;
  } catch (error) {
    signal?.throwIfAborted();
    const workspaceDenial = searchWorkspaceAccessFailure(error);
    if (workspaceDenial) throw workspaceDenial;
    if (error instanceof ToolFailure) {
      if (error.code === "access_denied") throw denied();
      if (["auth_required", "rate_limited", "upstream_unavailable"].includes(error.code)) throw error;
    }
    throw unavailable();
  } finally {
    socket?.disconnect();
  }
}
