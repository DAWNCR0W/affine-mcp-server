#!/usr/bin/env node
import { testResourceName, testTempPath } from './require-destructive-test-safety.mjs';

/**
 * Integration test for sidebar-oriented tooling:
 * - document moves from linked embeds and inline page references
 * - collection CRUD / allow-list updates
 * - experimental organize folder/link CRUD
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as Y from 'yjs';

import { acquireCredentials } from './acquire-credentials.mjs';
import { connectWorkspaceSocket, joinWorkspace, loadDoc, pushDocUpdate, wsUrlFromGraphQLEndpoint } from '../dist/ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'dist', 'index.js');

const BASE_URL = process.env.AFFINE_BASE_URL || 'http://localhost:3010';
const EMAIL = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const PASSWORD = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
if (!PASSWORD) throw new Error('AFFINE_ADMIN_PASSWORD env var required — run: . tests/generate-test-env.sh');
const TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS || '60000');

function parseContent(result) {
  const text = result?.content?.[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function expectEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectTruthy(value, message) {
  if (!value) {
    throw new Error(`${message}: expected truthy value, got ${JSON.stringify(value)}`);
  }
}

function expectArray(value, message) {
  if (!Array.isArray(value)) {
    throw new Error(`${message}: expected array, got ${JSON.stringify(value)}`);
  }
}

async function seedLegacyDocumentMetadata(workspaceId, docId) {
  const { cookie } = await acquireCredentials(BASE_URL, EMAIL, PASSWORD);
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(`${BASE_URL}/graphql`), cookie, undefined);
  try {
    await joinWorkspace(socket, workspaceId);
    const snapshot = await loadDoc(socket, workspaceId, docId);
    if (!snapshot.missing) {
      throw new Error(`Document ${docId} not found while seeding legacy metadata`);
    }

    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(snapshot.missing, 'base64'));
    const previousStateVector = Y.encodeStateVector(doc);
    const meta = doc.getMap('meta');
    meta.set('title', 'Legacy Child Doc Title');
    const tags = new Y.Array();
    tags.push(['blueprint']);
    meta.set('tags', tags);

    const update = Y.encodeStateAsUpdate(doc, previousStateVector);
    await pushDocUpdate(socket, workspaceId, docId, Buffer.from(update).toString('base64'));
  } finally {
    socket.disconnect();
  }
}

async function readPersistedDocumentEmbedTargets(workspaceId, docId) {
  const { cookie } = await acquireCredentials(BASE_URL, EMAIL, PASSWORD);
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(`${BASE_URL}/graphql`), cookie, undefined);
  const doc = new Y.Doc();
  try {
    await joinWorkspace(socket, workspaceId);
    const snapshot = await loadDoc(socket, workspaceId, docId);
    expectTruthy(snapshot.missing, 'embedded links snapshot');
    Y.applyUpdate(doc, Buffer.from(snapshot.missing, 'base64'));
    const targets = [];
    for (const block of doc.getMap('blocks').values()) {
      if (!(block instanceof Y.Map)) continue;
      const flavour = block.get('sys:flavour');
      if (flavour === 'affine:embed-linked-doc' || flavour === 'affine:embed-synced-doc') {
        targets.push(block.get('prop:pageId'));
      }
    }
    return targets;
  } finally {
    doc.destroy();
    socket.disconnect();
  }
}

async function main() {
  console.log('=== Organize Tools Integration Test ===');
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`Server: ${MCP_SERVER_PATH}`);
  console.log();

  const client = new Client({ name: 'affine-mcp-organize-tools-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: [MCP_SERVER_PATH],
    cwd: path.resolve(__dirname, '..'),
    env: {
      AFFINE_BASE_URL: BASE_URL,
      AFFINE_EMAIL: EMAIL,
      AFFINE_PASSWORD: PASSWORD,
      AFFINE_LOGIN_AT_START: 'sync',
      XDG_CONFIG_HOME: testTempPath('organize-tools-config'),
    },
    stderr: 'pipe',
  });

  transport.stderr?.on('data', chunk => {
    process.stderr.write(`[mcp-server] ${chunk}`);
  });

  async function call(toolName, args = {}) {
    console.log(`  → ${toolName}(${JSON.stringify(args)})`);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout: TOOL_TIMEOUT_MS }
    );
    if (result?.isError) {
      throw new Error(`${toolName} MCP error: ${result?.content?.[0]?.text || 'unknown'}`);
    }
    const parsed = parseContent(result);
    if (parsed && typeof parsed === 'object' && parsed.error) {
      throw new Error(`${toolName} failed: ${parsed.error}`);
    }
    if (typeof parsed === 'string' && /^(GraphQL error:|Error:|MCP error)/i.test(parsed)) {
      throw new Error(`${toolName} failed: ${parsed}`);
    }
    console.log('    ✓ OK');
    return parsed;
  }

  async function expectFailure(toolName, args, message) {
    try {
      await call(toolName, args);
    } catch {
      return;
    }
    throw new Error(`${message}: expected ${toolName} to reject`);
  }

  await client.connect(transport);

  try {
    const timestamp = testResourceName('run');
    const workspace = await call('create_workspace', { name: `organize-tools-${timestamp}` });
    const workspaceId = workspace?.id;
    expectTruthy(workspaceId, 'create_workspace id');

    const parentDoc = await call('create_doc', {
      workspaceId,
      title: 'Organize Parent Doc',
      content: 'organize parent body',
    });
    const parentDocId = parentDoc?.docId;
    expectTruthy(parentDocId, 'create_doc parent docId');

    const childDoc = await call('create_doc', {
      workspaceId,
      title: 'Organize Child Doc',
      content: 'organize child body',
    });
    const childDocId = childDoc?.docId;
    expectTruthy(childDocId, 'create_doc child docId');

    const destinationDoc = await call('create_doc', {
      workspaceId,
      title: 'Move Destination',
    });
    const reference = { type: 'LinkedPage', pageId: childDocId };
    const linkParagraph = await call('append_block', {
      workspaceId,
      docId: parentDocId,
      type: 'paragraph',
      text: [
        { insert: 'Before', attributes: { bold: true } },
        { insert: ' ', attributes: { reference } },
        { insert: 'After', attributes: { italic: true } },
      ],
    });
    const move = await call('move_doc', {
      workspaceId,
      docId: childDocId,
      fromParentDocId: parentDocId,
      toParentDocId: destinationDoc.docId,
    });
    expectEqual(move?.status, 'moved', 'move_doc result');
    expectEqual(move?.removedFromParent, true, 'move_doc verified source removal');
    const sourceChildren = await call('list_children', { workspaceId, docId: parentDocId });
    expectEqual(sourceChildren.children.some(child => child.docId === childDocId), false, 'source link absent');
    const sourceText = await call('read_doc', { workspaceId, docId: parentDocId, blockIds: [linkParagraph.blockId] });
    const deltas = sourceText.blocks.find(block => block.id === linkParagraph.blockId)?.deltas;
    expectEqual(deltas?.length, 2, 'only surrounding text remains');
    expectEqual(deltas[0].insert, 'Before', 'source text before moved link');
    expectEqual(deltas[0].attributes?.bold, true, 'source bold format preserved');
    expectEqual(deltas[1].insert, 'After', 'source text after moved link');
    expectEqual(deltas[1].attributes?.italic, true, 'source italic format preserved');

    const repeatedMove = await call('move_doc', {
      workspaceId,
      docId: childDocId,
      toParentDocId: destinationDoc.docId,
    });
    expectEqual(repeatedMove?.addedToNewParent, false, 'existing destination link reused');
    const destinationEmbeds = await readPersistedDocumentEmbedTargets(workspaceId, destinationDoc.docId);
    expectEqual(destinationEmbeds.filter(pageId => pageId === childDocId).length, 1, 'one persisted destination embed after retry');

    const movedSyncedEmbed = await call('append_block', {
      workspaceId,
      docId: destinationDoc.docId,
      type: 'embed_synced_doc',
      pageId: childDocId,
    });
    await call('append_block', {
      workspaceId,
      docId: destinationDoc.docId,
      type: 'paragraph',
      text: [{ insert: ' ', attributes: { reference } }],
    });
    const keptSyncedEmbed = await call('append_block', {
      workspaceId,
      docId: destinationDoc.docId,
      type: 'embed_synced_doc',
      pageId: parentDocId,
    });
    const frame = await call('append_block', {
      workspaceId,
      docId: destinationDoc.docId,
      type: 'frame',
      title: 'Embed ownership',
      childElementIds: [movedSyncedEmbed.blockId, keptSyncedEmbed.blockId],
      x: 100,
      y: 150,
      width: 500,
      height: 300,
    });
    const groupedEmbed = await call('append_block', {
      workspaceId, docId: destinationDoc.docId, type: 'embed_synced_doc', pageId: childDocId,
    });
    const keptShape = await call('add_surface_element', {
      workspaceId, docId: destinationDoc.docId, type: 'shape', x: 700, y: 150,
    });
    const group = await call('add_surface_element', {
      workspaceId, docId: destinationDoc.docId, type: 'group', title: 'Move reference group',
      children: [groupedEmbed.blockId, keptShape.elementId],
    });
    const readCanvas = () => call('get_edgeless_canvas', { workspaceId, docId: destinationDoc.docId });
    const canvasBeforeMove = await readCanvas();
    const frameBeforeMove = canvasBeforeMove.edgelessBlocks.find(block => block.id === frame.blockId);
    expectEqual(frameBeforeMove?.childElementIds?.sort().join(','), [movedSyncedEmbed.blockId, keptSyncedEmbed.blockId].sort().join(','), 'both synced embeds persisted in frame');
    const groupBeforeMove = canvasBeforeMove.surfaceElements.find(element => element.id === group.elementId);
    expectEqual(Object.keys(groupBeforeMove?.children ?? {}).sort().join(','), [groupedEmbed.blockId, keptShape.elementId].sort().join(','), 'synced embed and shape persisted in group');

    const movedBack = await call('move_doc', {
      workspaceId,
      docId: childDocId,
      fromParentDocId: destinationDoc.docId,
      toParentDocId: parentDocId,
    });
    expectEqual(movedBack?.status, 'moved', 'move_doc moves mixed linked and synced embeds and inline references');
    const afterMoveBack = await call('list_children', { workspaceId, docId: destinationDoc.docId });
    expectEqual(afterMoveBack.children.some(child => child.docId === childDocId), false, 'source link absent after mixed move');
    const remainingEmbeds = await readPersistedDocumentEmbedTargets(workspaceId, destinationDoc.docId);
    expectEqual(remainingEmbeds.filter(pageId => pageId === childDocId).length, 0, 'source embeds removed');
    expectEqual(remainingEmbeds.filter(pageId => pageId === parentDocId).length, 1, 'unrelated synced embed unchanged');
    const canvasAfterMove = await readCanvas();
    const frameAfterMove = canvasAfterMove.edgelessBlocks.find(block => block.id === frame.blockId);
    expectEqual(frameAfterMove?.childElementIds?.join(','), keptSyncedEmbed.blockId, 'persisted frame retains only the unrelated embed');
    expectEqual(frameAfterMove?.xywh, frameBeforeMove.xywh, 'frame geometry unchanged');
    const groupAfterMove = canvasAfterMove.surfaceElements.find(element => element.id === group.elementId);
    expectEqual(Object.keys(groupAfterMove?.children ?? {}).join(','), keptShape.elementId, 'persisted group retains only the unrelated shape');
    expectEqual(groupAfterMove.children[keptShape.elementId], true, 'remaining group membership preserved');
    const childAfterMove = await call('read_doc', { workspaceId, docId: childDocId, view: 'compact' });
    expectTruthy(JSON.stringify(childAfterMove).includes('organize child body'), 'moved document content preserved');

    const collection = await call('create_collection', {
      workspaceId,
      name: 'Sidebar Collection',
    });
    const collectionId = collection?.id;
    expectTruthy(collectionId, 'create_collection id');
    expectEqual(collection?.name, 'Sidebar Collection', 'create_collection name');

    const collectionsAfterCreate = await call('list_collections', { workspaceId });
    expectArray(collectionsAfterCreate, 'list_collections');
    if (!collectionsAfterCreate.some(entry => entry?.id === collectionId)) {
      throw new Error('list_collections did not include created collection');
    }

    const gotCollection = await call('get_collection', { workspaceId, collectionId });
    expectEqual(gotCollection?.id, collectionId, 'get_collection id');
    expectEqual(gotCollection?.name, 'Sidebar Collection', 'get_collection name');

    const updatedCollection = await call('update_collection', {
      workspaceId,
      collectionId,
      name: 'Sidebar Collection Renamed',
    });
    expectEqual(updatedCollection?.name, 'Sidebar Collection Renamed', 'update_collection name');

    const withParentDoc = await call('add_doc_to_collection', {
      workspaceId,
      collectionId,
      docId: parentDocId,
    });
    expectArray(withParentDoc?.allowList, 'add_doc_to_collection allowList');
    if (!withParentDoc.allowList.includes(parentDocId)) {
      throw new Error('add_doc_to_collection did not include parent doc');
    }

    const withBothDocs = await call('add_doc_to_collection', {
      workspaceId,
      collectionId,
      docId: childDocId,
    });
    if (!withBothDocs.allowList.includes(childDocId)) {
      throw new Error('add_doc_to_collection did not include child doc');
    }

    const removedChildDoc = await call('remove_doc_from_collection', {
      workspaceId,
      collectionId,
      docId: childDocId,
    });
    if (removedChildDoc.allowList.includes(childDocId)) {
      throw new Error('remove_doc_from_collection did not remove child doc');
    }

    const blueprintTag = await call('create_tag', {
      workspaceId,
      tag: 'blueprint',
    });
    expectEqual(blueprintTag?.created, true, 'create_tag blueprint created');

    const parentTagged = await call('add_tag_to_doc', {
      workspaceId,
      docId: parentDocId,
      tag: 'blueprint',
    });
    expectArray(parentTagged?.tags, 'add_tag_to_doc parent tags');
    if (!parentTagged.tags.includes('blueprint')) {
      throw new Error('add_tag_to_doc did not apply blueprint tag to parent doc');
    }

    const childTagged = await call('add_tag_to_doc', {
      workspaceId,
      docId: childDocId,
      tag: 'blueprint',
    });
    expectArray(childTagged?.tags, 'add_tag_to_doc child tags');
    if (!childTagged.tags.includes('blueprint')) {
      throw new Error('add_tag_to_doc did not apply blueprint tag to child doc');
    }

    const updatedRulesAll = await call('update_collection_rules', {
      workspaceId,
      collectionId,
      rules: {
        match: 'all',
        filters: [
          { field: 'title', operator: 'contains', value: '  Organize Parent  ' },
          { field: 'tag', operator: 'equals', value: ' blueprint ' },
        ],
      },
    });
    expectEqual(updatedRulesAll?.matchedCount, 1, 'update_collection_rules all matchedCount');
    expectArray(updatedRulesAll?.allowList, 'update_collection_rules all allowList');
    if (!updatedRulesAll.allowList.includes(parentDocId) || updatedRulesAll.allowList.includes(childDocId)) {
      throw new Error('update_collection_rules all did not rebuild the allow-list from rules');
    }

    const updatedRulesAny = await call('update_collection_rules', {
      workspaceId,
      collectionId,
      rules: {
        match: 'any',
        filters: [
          { field: 'title', operator: 'contains', value: 'Organize Parent' },
          { field: 'tag', operator: 'equals', value: 'blueprint' },
        ],
      },
    });
    expectEqual(updatedRulesAny?.matchedCount, 2, 'update_collection_rules any matchedCount');
    if (!updatedRulesAny.allowList.includes(parentDocId) || !updatedRulesAny.allowList.includes(childDocId)) {
      throw new Error('update_collection_rules any did not include both tagged docs');
    }

    await seedLegacyDocumentMetadata(workspaceId, childDocId);
    const removedCanonicalTag = await call('remove_tag_from_doc', {
      workspaceId,
      docId: childDocId,
      tag: 'blueprint',
    });
    expectEqual(removedCanonicalTag?.removed, true, 'remove_tag_from_doc removed canonical tag');

    const canonicalTitleRules = await call('update_collection_rules', {
      workspaceId,
      collectionId,
      rules: {
        match: 'all',
        filters: [{ field: 'title', operator: 'equals', value: 'Organize Child Doc' }],
      },
    });
    expectEqual(canonicalTitleRules?.matchedCount, 1, 'collection rules must preserve workspace title over legacy title');
    if (!canonicalTitleRules.allowList.includes(childDocId)) {
      throw new Error('collection rules did not use the canonical workspace title');
    }

    const canonicalTagRules = await call('update_collection_rules', {
      workspaceId,
      collectionId,
      rules: {
        match: 'all',
        filters: [{ field: 'tag', operator: 'equals', value: 'blueprint' }],
      },
    });
    expectEqual(canonicalTagRules?.matchedCount, 1, 'collection rules must preserve empty workspace tags over legacy tags');
    if (canonicalTagRules.allowList.includes(childDocId)) {
      throw new Error('collection rules used stale legacy tags after the canonical tag was removed');
    }

    const previousRules = JSON.stringify(canonicalTagRules.rules);
    const previousAllowList = [...canonicalTagRules.allowList].sort();
    await expectFailure(
      'update_collection_rules',
      {
        workspaceId,
        collectionId,
        rules: {
          match: 'any',
          filters: [
            { field: 'title', operator: 'contains', value: 'Organize' },
            { field: 'title', operator: 'in', value: ['legacy-invalid'] },
          ],
        },
      },
      'mixed valid and invalid collection rules',
    );
    const afterRejectedRules = await call('get_collection', { workspaceId, collectionId });
    expectEqual(JSON.stringify(afterRejectedRules?.rules), previousRules, 'rejected rules must preserve stored rules');
    expectEqual(
      JSON.stringify([...afterRejectedRules.allowList].sort()),
      JSON.stringify(previousAllowList),
      'rejected rules must preserve collection membership',
    );

    const blueprint = await call('create_workspace_blueprint', {
      workspaceId,
      rootFolderName: 'Blueprint Root',
      childFolderNames: ['Blueprint Child A', 'Blueprint Child B'],
    });
    const blueprintRootId = blueprint?.rootFolderId;
    expectTruthy(blueprintRootId, 'create_workspace_blueprint rootFolderId');
    expectEqual(blueprint?.childFolderCount, 2, 'create_workspace_blueprint childFolderCount');

    const organizeNodesAfterBlueprint = await call('list_organize_nodes', { workspaceId });
    expectArray(organizeNodesAfterBlueprint?.nodes, 'list_organize_nodes after blueprint nodes');
    if (!organizeNodesAfterBlueprint.nodes.some(node => node?.id === blueprintRootId && node?.type === 'folder')) {
      throw new Error('create_workspace_blueprint did not create the root folder');
    }
    const blueprintChildren = organizeNodesAfterBlueprint.nodes.filter(node => node?.parentId === blueprintRootId);
    if (blueprintChildren.length !== 2) {
      throw new Error(`create_workspace_blueprint did not create the expected child folders: ${blueprintChildren.length}`);
    }

    const deletedBlueprintRoot = await call('delete_folder', {
      workspaceId,
      folderId: blueprintRootId,
    });
    expectEqual(deletedBlueprintRoot?.success, true, 'delete_folder blueprint root success');

    const rootFolder = await call('create_folder', {
      workspaceId,
      name: 'Root Folder',
    });
    const rootFolderId = rootFolder?.id;
    expectTruthy(rootFolderId, 'create_folder root id');

    const childFolder = await call('create_folder', {
      workspaceId,
      name: 'Child Folder',
      parentId: rootFolderId,
    });
    const childFolderId = childFolder?.id;
    expectTruthy(childFolderId, 'create_folder child id');
    expectEqual(childFolder?.parentId, rootFolderId, 'create_folder child parentId');

    await expectFailure('move_organize_node', {
      workspaceId, nodeId: rootFolderId, parentId: rootFolderId,
    }, 'a folder cannot become its own parent');
    await expectFailure('create_folder', {
      workspaceId, name: 'Invalid folder', parentId: rootFolderId, index: 'z!',
    }, 'create_folder rejects a malformed fractional index');
    await expectFailure('move_organize_node', {
      workspaceId, nodeId: childFolderId, parentId: rootFolderId, index: 'z!',
    }, 'move_organize_node rejects a malformed fractional index');

    const organizeLink = await call('add_organize_link', {
      workspaceId,
      folderId: rootFolderId,
      type: 'doc',
      targetId: parentDocId,
    });
    const organizeLinkId = organizeLink?.id;
    expectTruthy(organizeLinkId, 'add_organize_link id');
    expectEqual(organizeLink?.data, parentDocId, 'add_organize_link target');

    const organizeNodes = await call('list_organize_nodes', { workspaceId });
    expectArray(organizeNodes?.nodes, 'list_organize_nodes nodes');
    if (!organizeNodes.nodes.some(node => node?.id === rootFolderId && node?.type === 'folder')) {
      throw new Error('list_organize_nodes did not include root folder');
    }
    if (!organizeNodes.nodes.some(node => node?.id === organizeLinkId && node?.type === 'doc')) {
      throw new Error('list_organize_nodes did not include doc link');
    }

    const renamedFolder = await call('rename_folder', {
      workspaceId,
      folderId: rootFolderId,
      name: 'Root Folder Renamed',
    });
    expectEqual(renamedFolder?.name, 'Root Folder Renamed', 'rename_folder name');

    const movedLink = await call('move_organize_node', {
      workspaceId,
      nodeId: organizeLinkId,
      parentId: childFolderId,
    });
    expectEqual(movedLink?.parentId, childFolderId, 'move_organize_node parentId');

    const deletedLink = await call('delete_organize_link', {
      workspaceId,
      nodeId: organizeLinkId,
    });
    expectEqual(deletedLink?.success, true, 'delete_organize_link success');

    const deletedFolder = await call('delete_folder', {
      workspaceId,
      folderId: rootFolderId,
    });
    expectEqual(deletedFolder?.success, true, 'delete_folder success');
    if (!Array.isArray(deletedFolder?.deletedIds) || !deletedFolder.deletedIds.includes(rootFolderId)) {
      throw new Error('delete_folder did not report deleted root folder');
    }
    if (!deletedFolder.deletedIds.includes(childFolderId)) {
      throw new Error('delete_folder did not cascade into child folder');
    }

    const organizeNodesAfterDelete = await call('list_organize_nodes', { workspaceId });
    if (organizeNodesAfterDelete.nodes.some(node => node?.id === rootFolderId || node?.id === childFolderId)) {
      throw new Error('delete_folder left folder nodes behind');
    }

    const deletedCollection = await call('delete_collection', {
      workspaceId,
      collectionId,
    });
    expectEqual(deletedCollection?.success, true, 'delete_collection success');

    const collectionsAfterDelete = await call('list_collections', { workspaceId });
    if (collectionsAfterDelete.some(entry => entry?.id === collectionId)) {
      throw new Error('delete_collection left the collection behind');
    }

    console.log();
    console.log('=== Organize tools integration test passed ===');
  } finally {
    await transport.close();
  }
}

main().catch(error => {
  console.error();
  console.error(`FAILED: ${error.message}`);
  process.exit(1);
});
