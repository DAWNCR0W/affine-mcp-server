import { isDeepStrictEqual } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as Y from "yjs";
import { z } from "zod/v3";
import { DIAGRAM_LAYOUT_LIMITS, MAX_DIAGRAM_COORDINATE } from "../diagramLayout.js";
import type { GraphQLClient } from "../graphqlClient.js";
import { MermaidParseError, parseMermaid } from "../mermaid.js";
import {
  type DiagramBatchItem, type DiagramPlan, mermaidBatch, planCanvasLayout, planMermaidDiagram, sizeNewConnectorLabels,
} from "../nativeDiagram.js";
import { staleDocumentRevision } from "../toolCoordination.js";
import { documentRevision, isDocumentRegistered } from "../util/documentRevision.js";
import { captureDocUpdate } from "../util/docUpdate.js";
import { text, toolError, ToolFailure } from "../util/mcp.js";
import {
  assertSyncWritable, assertLifecycleWritable, usesWorkspaceLifecycle, connectWorkspaceSocket, joinWorkspace, loadDoc, pushPageDocUpdate, wsUrlFromGraphQLEndpoint,
} from "../ws.js";
import { addBatch } from "./surfaceBatch.js";

type Surface = { surfaceId: string; value: Y.Map<unknown> };
export type DiagramHelpers = {
  getSurfaceElementsValueMap: (blocks: Y.Map<unknown>, options: { create: boolean }) => Surface | null;
  addSurfaceElementTo: (surface: Surface, blocks: Y.Map<unknown>, item: DiagramBatchItem) => { elementId: string };
};

const Coordinate = z.number().finite().min(-MAX_DIAGRAM_COORDINATE).max(MAX_DIAGRAM_COORDINATE);
const Id = z.string().trim().min(1).max(128);
const IdArray = z.array(Id).min(1).max(DIAGRAM_LAYOUT_LIMITS.nodes);
const common = {
  workspaceId: z.string().optional(),
  docId: Id.describe("ID of the target AFFiNE document"),
  mode: z.enum(["preview", "apply"]).default("preview").describe("Preview is read-only. Apply persists the plan."),
  expectedRevision: z.string().regex(/^[0-9a-f]{64}$/).optional()
    .describe("Required to apply. Use the revision from the preview with the same inputs."),
  origin: z.object({ x: Coordinate, y: Coordinate }).strict().optional()
    .describe("Optional canvas position for the start of the layout."),
};
const mermaidInput = {
  ...common,
  source: z.string().min(1).max(50_000).describe("Mermaid flowchart or indented mindmap source."),
};
const autoLayoutInput = {
  ...common,
  elementIds: IdArray.optional().describe("Surface shapes and text to lay out. Defaults to connector-bound shapes and text."),
  fixedElementIds: IdArray.optional().describe("Selected nodes whose positions must be preserved."),
  direction: z.enum(["TB", "BT", "LR", "RL"]).default("LR"),
};
const MermaidInput = z.object(mermaidInput);
const AutoLayoutInput = z.object(autoLayoutInput);
type Request =
  | (z.infer<typeof MermaidInput> & { operation: "mermaid" })
  | (z.infer<typeof AutoLayoutInput> & { operation: "layout" });

type ExpectedState = Map<string, Record<string, unknown>>;

function availableFields(el: Y.Map<unknown>, keys: Iterable<string>) {
  return Object.fromEntries([...keys].flatMap(key => {
    if (!el.has(key)) return [];
    const value = el.get(key);
    return [[key, value instanceof Y.Text ? value.toString() : value instanceof Y.Map ? value.toJSON() : value]];
  }));
}

function verifyExpected(surface: Surface | null, expectation: ExpectedState) {
  if (!surface) throw new Error("The saved diagram surface was not present in the reloaded document.");
  for (const [id, fields] of expectation) {
    const element = surface.value.get(id);
    if (!(element instanceof Y.Map) || !isDeepStrictEqual(availableFields(element, Object.keys(fields)), fields)) {
      throw new Error(`Canvas element '${id}' did not match its saved diagram state.`);
    }
  }
}

function addMermaidToCanvas(
  plan: DiagramPlan, surface: Surface, blocks: Y.Map<unknown>, helpers: DiagramHelpers, expectation: ExpectedState,
) {
  const positions = new Map(plan.nodes.map(node => [node.id, node]));
  const added = addBatch(mermaidBatch(plan), item => helpers.addSurfaceElementTo(surface, blocks, item as DiagramBatchItem));
  sizeNewConnectorLabels(surface.value, blocks, plan.edges.flatMap((edge, i) => edge.label ? [{
    elementId: added[plan.nodes.length + i].elementId,
    source: positions.get(edge.source)!, target: positions.get(edge.target)!, label: edge.label,
  }] : []));
  for (const [i, { elementId }] of added.entries()) {
    const el = surface.value.get(elementId);
    if (!(el instanceof Y.Map)) throw new Error("Could not construct a native diagram element.");
    if (i < plan.nodes.length) {
      const node = plan.nodes[i];
      node.elementId = elementId;
      expectation.set(elementId, {
        ...availableFields(el, ["type", "xywh", "shapeType", "radius"]),
        ...(node.label === undefined ? {} : { text: node.label }),
      });
      continue;
    }
    const edge = plan.edges[i - plan.nodes.length];
    edge.elementId = elementId;
    expectation.set(elementId, {
      ...availableFields(el, ["type", "source", "target", "labelXYWH", "rearEndpointStyle"]),
      ...(edge.label === undefined ? {} : { text: edge.label }),
    });
  }
}

function uncertainWrite(request: Request, workspaceId: string, expectation: ExpectedState, error: unknown) {
  return toolError(error, {
    code: error instanceof ToolFailure ? error.code : "canvas_write_unverified",
    retryable: false,
    recoveryGuidance: "Inspect the elements and current revision before trying any new canvas write.",
    details: { workspaceId, docId: request.docId, elementIds: [...expectation.keys()] },
  });
}

export function registerDiagramTools(
  server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }, helpers: DiagramHelpers,
) {
  const run = async (request: Request) => {
    const workspaceId = request.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required", "workspace_required");
    if (request.docId === workspaceId) {
      throw new ToolFailure("Select a canvas document using docId, rather than the workspace root.", "invalid_arguments");
    }
    if (request.mode === "apply" && !request.expectedRevision) {
      return toolError("A matching expectedRevision is required to apply a diagram plan.", {
        code: "invalid_arguments", retryable: false,
        recoveryGuidance: "Preview the operation first and reuse its revision when applying with the same inputs.",
      });
    }
    let mermaid: ReturnType<typeof parseMermaid> | undefined;
    if (request.operation === "mermaid") {
      try {
        mermaid = parseMermaid(request.source);
      } catch (error) {
        if (!(error instanceof MermaidParseError)) throw error;
        return toolError(error, {
          code: error.code,
          retryable: false,
          details: error.line === undefined ? undefined : { line: error.line },
        });
      }
    }
    const auth = await gql.getConnectionAuth();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(auth.endpoint), auth.cookie, auth.bearer);
    const workspaceDoc = new Y.Doc();
    const doc = new Y.Doc();
    try {
      await joinWorkspace(socket, workspaceId);
      if (request.mode === "apply") {
        if (usesWorkspaceLifecycle(socket)) assertLifecycleWritable(socket);
        else assertSyncWritable(socket);
      }
      const workspace = await loadDoc(socket, workspaceId, workspaceId);
      if (workspace.missing) Y.applyUpdate(workspaceDoc, Buffer.from(workspace.missing, "base64"));
      const registered = isDocumentRegistered(workspaceDoc, request.docId);
      const snapshot = await loadDoc(socket, workspaceId, request.docId);
      if (!snapshot.missing) throw new ToolFailure("Canvas document was not found.", "document_not_found");
      Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      const revision = documentRevision(doc, registered);
      if (request.expectedRevision !== undefined && request.expectedRevision !== revision) {
        return staleDocumentRevision(workspaceId, request.docId, request.expectedRevision, revision);
      }

      const blocks = doc.getMap("blocks") as Y.Map<unknown>;
      if (![...blocks.values()].some(block => block instanceof Y.Map && block.get("sys:flavour") === "affine:page")) {
        throw new ToolFailure("The document has no native page root.", "invalid_arguments");
      }
      let surface = helpers.getSurfaceElementsValueMap(blocks, { create: false });
      const target = { mode: request.mode, workspaceId, docId: request.docId };
      const expectation: ExpectedState = new Map();
      const pendingUpdate = captureDocUpdate(doc);
      let plan: DiagramPlan;
      try {
        if (request.operation === "mermaid" && mermaid) {
          plan = planMermaidDiagram(mermaid, blocks, surface?.value, request.origin);
          if (request.mode === "apply") {
            surface ??= helpers.getSurfaceElementsValueMap(blocks, { create: true });
            if (!surface) throw new Error("Could not create a native surface.");
            addMermaidToCanvas(plan, surface, blocks, helpers, expectation);
          }
        } else if (request.operation === "layout") {
          const { patches, ...result } = planCanvasLayout(surface?.value, blocks, request);
          plan = result;
          if (request.mode === "apply" && surface) {
            for (const { id, fields } of patches) {
              const el = surface.value.get(id);
              if (!(el instanceof Y.Map)) throw new Error("Layout target disappeared from the local snapshot.");
              for (const [key, value] of Object.entries(fields)) el.set(key, value);
              expectation.set(id, fields);
            }
          }
        } else {
          throw new Error("Could not plan the requested diagram operation.");
        }
      } catch (error) {
        if (error instanceof RangeError) return toolError(error, { code: "canvas_layout_limit", retryable: false });
        throw error;
      }

      if (request.mode === "preview" || !expectation.size) return text({ ...target, ...plan, revision });
      try {
        await pushPageDocUpdate(socket, workspaceId, request.docId, Buffer.from(pendingUpdate.finish()).toString("base64"), {
          requireAcknowledgement: true,
        });
        const readback = await loadDoc(socket, workspaceId, request.docId);
        if (!readback.missing) throw new Error("Could not reload the canvas after saving the diagram.");
        const confirmed = new Y.Doc();
        try {
          Y.applyUpdate(confirmed, Buffer.from(readback.missing, "base64"));
          verifyExpected(helpers.getSurfaceElementsValueMap(confirmed.getMap("blocks"), { create: false }), expectation);
          return text({ ...target, ...plan, revision: documentRevision(confirmed, registered) });
        } finally {
          confirmed.destroy();
        }
      } catch (error) {
        return uncertainWrite(request, workspaceId, expectation, error);
      }
    } finally {
      doc.destroy();
      workspaceDoc.destroy();
      socket.disconnect();
    }
  };

  server.registerTool("mermaid_to_canvas", {
    title: "Convert Mermaid to Editable Canvas",
    description: "Preview or add Mermaid flowchart or indented mindmap source as native editable shapes and connectors in an existing AFFiNE document. Preview is read-only. Apply requires its current revision.",
    inputSchema: mermaidInput,
  }, async params => await run({ ...params, operation: "mermaid" }) as CallToolResult);

  server.registerTool("auto_layout_canvas", {
    title: "Automatically Lay Out Canvas",
    description: "Preview or reposition native canvas shapes and text using their connector topology. Keeps group and mindmap members, locked elements, and fixedElementIds in place. Apply requires a current preview revision.",
    inputSchema: autoLayoutInput,
  }, async params => await run({ ...params, operation: "layout" }) as CallToolResult);
}
