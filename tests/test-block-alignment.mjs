import './require-destructive-test-safety.mjs';
import assert from 'node:assert/strict';
import { createResponseFixture, docId, reference } from './support/response-fixture.mjs';

const fixture = await createResponseFixture();
const blocks = fixture.docs.get(docId).getMap('blocks');
const call = (name, args) => fixture.call(name, args);
const read = async (id, view = 'full') =>
  (await call('read_doc', { view, blockIds: [id] })).blocks[0];

async function reject(name, args, reason) {
  const before = fixture.pushes;
  await assert.rejects(call(name, args), reason);
  assert.equal(fixture.pushes, before);
}

try {
  const sourceId = 'uploads/image demo.png';
  const image = await call('append_block', {
    type: 'image', sourceId, width: 160, height: 160, caption: 'Photo',
    placement: { afterBlockId: 'b00' }, textAlign: 'left',
  });
  const id = image.blockId;
  const original = await read(id);
  assert.equal(original.parentId, 'note');
  assert.equal(original.sourceId, sourceId);
  assert.equal(original.caption, 'Photo');
  assert.equal(blocks.get(id).get('prop:textAlign'), 'left');
  for (const view of ['full', 'compact', 'outline']) {
    const row = await read(id, view);
    assert.equal(row.textAlign, 'left');
    assert.equal(row.blobUri, original.blobUri);
    assert.equal(Object.hasOwn(await read('b00', view), 'textAlign'), false);
  }

  const found = await call('find_blocks', { type: 'image' });
  assert.deepEqual(found.blocks.map(b => [b.id, b.textAlign]), [[id, 'left']]);
  const edited = await call('update_block', { blockId: id, textAlign: 'right', expectedRevision: found.revision });
  assert.deepEqual(edited.changed, ['textAlign']);
  assert.equal(edited.previous.textAlign, 'left');
  assert.equal(edited.block.textAlign, 'right');
  assert.deepEqual(await read(id), { ...original, textAlign: 'right' });
  const beforeNoOp = fixture.pushes;
  const noop = await call('update_block', { blockId: id, textAlign: 'right', expectedRevision: edited.revision });
  assert.equal(noop.updated, false);
  assert.equal(noop.revision, edited.revision);
  const stale = await call('update_block', { blockId: id, textAlign: 'center', expectedRevision: found.revision });
  assert.equal(stale.code, 'STALE_DOCUMENT_REVISION');
  assert.equal(fixture.pushes, beforeNoOp);

  const table = await call('append_block', { type: 'table', textAlign: 'right', rows: 1, columns: 1, tableData: [['Keep']] });
  const originalTable = await read(table.blockId);
  assert.equal(originalTable.textAlign, 'right');
  const originalText = await read('b01');
  assert.deepEqual(originalText.deltas[1], reference);
  const beforeBatch = fixture.pushes;
  const batch = await call('update_blocks', { updates: [
    { blockId: id, textAlign: 'center' },
    { blockId: table.blockId, textAlign: 'left' },
    { blockId: 'b01', textAlign: 'right' },
  ] });
  assert.equal(batch.updated, 3);
  assert.equal(fixture.pushes, beforeBatch + 1);
  assert.deepEqual(batch.results.map(r => r.block.textAlign), ['center', 'left', 'right']);
  assert.deepEqual(await read(id), { ...original, textAlign: 'center' });
  assert.deepEqual(await read(table.blockId), { ...originalTable, textAlign: 'left' });
  assert.deepEqual(await read('b01'), { ...originalText, textAlign: 'right' });
  const converted = await call('update_block', { blockId: 'b01', type: 'heading', level: 2 });
  assert.equal(converted.block.textAlign, 'right');
  assert.deepEqual(converted.block.deltas, originalText.deltas);
  for (const type of ['paragraph', 'heading', 'quote', 'list', 'todo']) {
    const row = await call('append_block', { type, text: 'Initial', textAlign: 'center' });
    assert.equal((await read(row.blockId)).textAlign, 'center');
    const edit = await call('update_block', { blockId: row.blockId, text: 'Updated', textAlign: 'right' });
    assert.equal(edit.block.text, 'Updated');
    assert.equal(edit.block.textAlign, 'right');
    assert.equal((await read(row.blockId, 'compact')).textAlign, 'right');
  }

  const unaligned = await call('append_block', { type: 'image', sourceId });
  assert.equal(blocks.get(unaligned.blockId).has('prop:textAlign'), false);
  assert.equal(Object.hasOwn(await read(unaligned.blockId), 'textAlign'), false);
  blocks.get(unaligned.blockId).set('prop:textAlign', 'future-value');
  assert.equal(Object.hasOwn(await read(unaligned.blockId), 'textAlign'), false);
  assert.equal(blocks.get(unaligned.blockId).get('prop:textAlign'), 'future-value');
  const code = await call('append_block', { type: 'code', text: 'Code' });
  await reject('append_block', { type: 'note', textAlign: 'left' }, /textAlign/);
  await reject('append_block', { type: 'image', sourceId, textAlign: 'justify' }, /textAlign/);
  await reject('update_block', { blockId: id, textAlign: 'invalid' }, /textAlign/);
  await reject('update_block', { blockId: id, text: 'Overwrite', textAlign: 'left' }, /textAlign/);
  await reject('update_block', { blockId: table.blockId, text: 'Overwrite' }, /textAlign/);
  await reject('update_block', { blockId: id, checked: true }, /checked/);
  await reject('update_block', { blockId: id, type: 'paragraph' }, /Cannot change/);
  await reject('update_blocks', { updates: [
    { blockId: id, textAlign: 'left' },
    { blockId: code.blockId, textAlign: 'right' },
  ] }, /textAlign/);
  assert.equal((await read(id)).textAlign, 'center');
  assert.equal(blocks.get(id).has('prop:text'), false);

  const canvas = await call('append_block', { type: 'image', sourceId, x: 20, y: 30, width: 80, height: 60 });
  const canvasBefore = await read(canvas.blockId);
  const minimal = await call('update_block', { blockId: canvas.blockId, textAlign: 'right', return: 'minimal' });
  assert.equal(minimal.blockId, canvas.blockId);
  assert.deepEqual(await read(canvas.blockId), { ...canvasBefore, textAlign: 'right' });
  const permissive = await call('append_block', { type: 'code', text: 'Snippet', textAlign: 'right', strict: false });
  assert.equal(blocks.get(permissive.blockId).has('prop:textAlign'), false);
  console.log('PASS: block alignment round trips, native data, revision checks and atomic validation');
} finally {
  await fixture.close();
}
