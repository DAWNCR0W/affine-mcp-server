#!/usr/bin/env node
// read_doc, markdown export, fidelity and edgeless reads expose the blob key of
// image and attachment blocks, so a client can chain it into get_blob.
import './require-destructive-test-safety.mjs';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { renderBlocksToMarkdown } from '../dist/markdown/render.js';
import { createResponseFixture, docId } from './support/response-fixture.mjs';

const attachmentKey = 'synthetic-attachment-key=';
const imageKey = 'synthetic-image-key';
const attachmentUri = `affine://blob/${encodeURIComponent(attachmentKey)}`;

function renderSingle(block) {
  return renderBlocksToMarkdown({
    rootBlockIds: [block.id],
    blocksById: new Map([[block.id, {
      parentId: null, type: null, text: null, checked: null, language: null, childIds: [],
      url: null, sourceId: null, caption: null, name: null, tableData: null, ...block,
    }]]),
  });
}

{
  const rendered = renderSingle({ id: 'a1', flavour: 'affine:attachment', sourceId: attachmentKey, name: 'Report [final].pdf' });
  assert.equal(rendered.markdown, `[Report \\[final\\].pdf](${attachmentUri})`);
  assert.equal(rendered.lossy, true);
  assert.match(rendered.warnings.join('\n'), /Attachment block 'a1'.*re-import cannot restore the attachment block/);
  assert.equal(
    renderSingle({ id: 'a2', flavour: 'affine:attachment', sourceId: 'k', name: '', caption: 'Signed copy' }).markdown,
    '[Signed copy](affine://blob/k)',
  );
  assert.equal(renderSingle({ id: 'a3', flavour: 'affine:attachment', sourceId: 'k' }).markdown, '[attachment](affine://blob/k)');
  const missing = renderSingle({ id: 'a4', flavour: 'affine:attachment', sourceId: ' ', name: 'x.pdf' });
  assert.equal(missing.markdown, '');
  assert.equal(missing.lossy, true);
  assert.match(missing.warnings.join('\n'), /Attachment block 'a4' had no sourceId/);
  assert.doesNotMatch(missing.warnings.join('\n'), /Unsupported AFFiNE block flavour/);
  console.log('PASS: Markdown renders attachment links and warns about lossy re-import or missing keys');
}

const fixture = await createResponseFixture();
try {
  const appended = await fixture.call('append_block', {
    type: 'attachment', sourceId: attachmentKey, name: 'Report.pdf', mimeType: 'application/pdf', size: 12345, caption: 'Q3',
  });
  const image = await fixture.call('append_block', { type: 'image', sourceId: imageKey, caption: 'Diagram' });

  const full = await fixture.call('read_doc');
  const attachment = full.blocks.find(block => block.id === appended.blockId);
  const metadata = ['flavour', 'sourceId', 'blobUri', 'name', 'size', 'mimeType', 'caption', 'embed'];
  assert.deepEqual(Object.fromEntries(metadata.map(key => [key, attachment[key]])), {
    flavour: 'affine:attachment', sourceId: attachmentKey, blobUri: attachmentUri,
    name: 'Report.pdf', size: 12345, mimeType: 'application/pdf', caption: 'Q3', embed: false,
  });
  const imageRow = full.blocks.find(block => block.id === image.blockId);
  assert.equal(imageRow.sourceId, imageKey);
  assert.equal(imageRow.blobUri, `affine://blob/${imageKey}`);
  assert.equal(imageRow.caption, 'Diagram');
  assert.ok(Object.hasOwn(imageRow, 'bounds'), 'image rows keep their bounds');

  for (const view of ['compact', 'outline']) {
    const read = await fixture.call('read_doc', { view });
    assert.deepEqual(
      read.blocks.find(block => block.id === appended.blockId),
      { id: appended.blockId, flavour: 'affine:attachment', type: 'application/pdf', parentId: 'note', text: null,
        sourceId: attachmentKey, blobUri: attachmentUri, name: 'Report.pdf' },
      `${view} attachment row`,
    );
    const imageView = read.blocks.find(block => block.id === image.blockId);
    assert.equal(imageView.blobUri, `affine://blob/${imageKey}`, `${view} image blobUri`);
    assert.ok(!Object.hasOwn(imageView, 'name'), `${view} image rows have no attachment name`);
    assert.ok(!Object.hasOwn(read.blocks.find(block => block.id === 'b02'), 'blobUri'), `${view} text rows unchanged`);
  }
  console.log('PASS: read_doc returns sourceId, blobUri and file metadata for attachments in every view');

  const exported = await fixture.call('export_doc_markdown');
  assert.ok(exported.markdown.includes(`[Report.pdf](${attachmentUri})`), 'export_doc_markdown links the attachment blob');
  assert.ok(!exported.markdown.includes('unsupported: flavour=affine:attachment'));
  const attachmentWarning = `Attachment block '${appended.blockId}'`;
  assert.equal(exported.lossy, true);
  assert.ok(exported.warnings.some(warning => warning.includes(attachmentWarning)));
  const withMarkdown = await fixture.call('read_doc', { includeMarkdown: true });
  assert.ok(withMarkdown.markdown.includes(`[Report.pdf](${attachmentUri})`), 'read_doc includeMarkdown links the attachment blob');

  const fidelity = await fixture.call('analyze_doc_fidelity');
  assert.ok(!fidelity.unsupportedBlocks.some(block => block.flavour === 'affine:attachment'), 'attachments have a Markdown renderer');
  assert.equal(fidelity.markdownLossy, true);
  assert.equal(fidelity.recommendedPath, 'markdown_export_with_review');
  assert.ok(fidelity.markdownWarnings.some(warning => warning.includes(attachmentWarning)));
  const reported = await fixture.call('export_with_fidelity_report');
  assert.ok(reported.markdown.includes(`[Report.pdf](${attachmentUri})`));
  assert.equal(reported.fidelity.markdownLossy, true);
  assert.equal(reported.fidelity.recommendedPath, 'markdown_export_with_review');
  fixture.docs.get(docId).getMap('blocks').get(appended.blockId).delete('prop:sourceId');
  const risky = await fixture.call('analyze_doc_fidelity');
  assert.ok(risky.conditionallyRiskyBlocks.some(block => block.id === appended.blockId), 'attachment without a key is flagged');
  const noKey = (await fixture.call('read_doc')).blocks.find(block => block.id === appended.blockId);
  assert.equal(noKey.sourceId, null);
  assert.equal(noKey.blobUri, null);
  console.log('PASS: Markdown export and fidelity report preserve attachment links and disclose loss');

  fixture.reset();
  const blocks = fixture.docs.get(docId).getMap('blocks');
  const surface = new Y.Map();
  surface.set('sys:id', 'surface'); surface.set('sys:flavour', 'affine:surface'); surface.set('sys:version', 5);
  surface.set('sys:children', Y.Array.from(['canvas-file']));
  blocks.set('surface', surface);
  blocks.get('page').get('sys:children').push(['surface']);
  const canvasFile = new Y.Map();
  for (const [key, value] of [
    ['sys:id', 'canvas-file'], ['sys:flavour', 'affine:attachment'], ['sys:version', 1], ['sys:children', new Y.Array()],
    ['prop:xywh', '[10,20,300,80]'], ['prop:index', 'a0'], ['prop:name', 'Plan.pdf'], ['prop:size', 7],
    ['prop:type', 'application/pdf'], ['prop:sourceId', attachmentKey], ['prop:embed', false],
  ]) canvasFile.set(key, value);
  blocks.set('canvas-file', canvasFile);
  const canvas = await fixture.call('get_edgeless_canvas');
  const edgelessFile = canvas.edgelessBlocks.find(block => block.id === 'canvas-file');
  assert.ok(edgelessFile, 'surface-attached attachment is an edgeless block');
  assert.equal(edgelessFile.blobUri, attachmentUri);
  assert.equal(edgelessFile.name, 'Plan.pdf');
  assert.equal(edgelessFile.mimeType, 'application/pdf');
  assert.deepEqual(edgelessFile.bounds, { x: 10, y: 20, width: 300, height: 80 });
  console.log('PASS: get_edgeless_canvas reports canvas attachments with their blob reference');
} finally {
  await fixture.close();
}
