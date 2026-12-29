import './require-destructive-test-safety.mjs';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { createResponseFixture, docId } from './support/response-fixture.mjs';

const fixture = await createResponseFixture();
const blocks = fixture.docs.get(docId).getMap('blocks');
const call = (name, args) => fixture.call(name, args);
const read = async (id, view = 'full') =>
  (await call('read_doc', { blockIds: [id], view })).blocks[0];

async function rejectedWithoutWrite(name, args, pattern) {
  const before = fixture.pushes;
  await assert.rejects(call(name, args), pattern);
  assert.equal(fixture.pushes, before, 'invalid requests must not write');
}

try {
  const defaults = await call('append_block', { type: 'callout', text: 'Default body' });
  const defaultRow = await read(defaults.blockId);
  assert.equal(defaultRow.calloutIcon, '💡');
  assert.equal(defaultRow.calloutColor, 'grey');
  assert.equal((await read(defaultRow.childIds[0])).text, 'Default body');

  const custom = await call('append_block', {
    type: 'callout', text: 'Custom body', calloutIcon: ' 👩🏽‍💻 ', calloutColor: 'magenta',
  });
  const native = blocks.get(custom.blockId);
  // AFFiNE's callout model is not flat data, so the editor reads one prop:icon value.
  assert(native.get('prop:icon') instanceof Y.Map);
  assert.deepEqual(native.get('prop:icon').toJSON(), { type: 'emoji', unicode: '👩🏽‍💻' });
  assert.equal(native.has('prop:icon.type'), false);
  assert.equal(native.has('prop:icon.unicode'), false);
  assert.equal(native.get('prop:backgroundColorName'), 'magenta');
  for (const view of ['full', 'compact', 'outline']) {
    const row = await read(custom.blockId, view);
    assert.equal(row.calloutIcon, '👩🏽‍💻');
    assert.equal(row.calloutColor, 'magenta');
    const paragraph = await read('b01', view);
    assert.equal(Object.hasOwn(paragraph, 'calloutIcon'), false);
    assert.equal(Object.hasOwn(paragraph, 'calloutColor'), false);
  }

  const secondary = await call('append_block', {
    type: 'paragraph', text: 'Keep me', placement: { parentId: custom.blockId },
  });
  const customRow = await read(custom.blockId);
  const primaryId = customRow.childIds[0];
  const richText = [{ insert: 'Updated body', attributes: { bold: true } }];
  const edited = await call('update_block', {
    blockId: custom.blockId, calloutColor: 'teal', text: richText,
  });
  assert.deepEqual(edited.changed, ['calloutColor', 'text']);
  assert.equal(edited.previous.calloutColor, 'magenta');
  assert.equal(edited.previous.text, 'Custom body');
  assert.equal(edited.block.calloutIcon, '👩🏽‍💻');
  assert.equal(edited.block.calloutColor, 'teal');
  assert.deepEqual(edited.block.deltas, richText);
  assert.deepEqual(edited.block.childIds, [primaryId, secondary.blockId]);
  assert.equal((await read(custom.blockId)).text, null, 'callout body is listed as its own child row');
  assert.deepEqual((await read(primaryId)).deltas, richText);
  assert.equal((await read(secondary.blockId)).text, 'Keep me');
  await rejectedWithoutWrite('edit_block_text', {
    blockId: custom.blockId, edits: [{ old_str: 'Updated body', new_str: 'Wrong target' }],
  }, /supports paragraph, heading, quote, list, and code/);
  assert.equal(native.has('prop:text'), false);

  const wrote = fixture.pushes;
  const noop = await call('update_block', {
    blockId: custom.blockId, text: richText, calloutIcon: '👩🏽‍💻', calloutColor: 'teal',
    expectedRevision: edited.revision,
  });
  assert.equal(noop.updated, false);
  assert.equal(noop.revision, edited.revision);
  assert.equal(fixture.pushes, wrote);

  // Earlier releases stored the emoji under dot keys, which the editor does not read.
  const legacy = blocks.get(defaults.blockId);
  legacy.delete('prop:icon');
  legacy.set('prop:icon.type', 'emoji');
  legacy.set('prop:icon.unicode', '🎈');
  assert.equal((await read(defaults.blockId)).calloutIcon, '🎈');
  const repaired = await call('update_block', { blockId: defaults.blockId, calloutIcon: '🎈' });
  assert.deepEqual(repaired.changed, ['calloutIcon'], 'setting the same emoji rewrites the old keys');
  assert.deepEqual(legacy.get('prop:icon').toJSON(), { type: 'emoji', unicode: '🎈' });
  assert.equal(legacy.has('prop:icon.type'), false);
  assert.equal(legacy.has('prop:icon.unicode'), false);

  legacy.set('prop:icon.type', 'emoji');
  legacy.set('prop:icon.unicode', '🕰️');
  legacy.set('prop:icon', { type: 'emoji', unicode: '📝' });
  assert.equal((await read(defaults.blockId)).calloutIcon, '📝', 'the editor emoji overrides leftover dot keys');
  legacy.set('prop:icon', { type: 'affine-icon', name: 'FlagPanel', color: 'var(--affine-v2-block-callout-icon-red)' });
  assert.equal((await read(defaults.blockId)).calloutIcon, null, 'editor icon overrides leftover dot keys');
  await call('update_block', { blockId: defaults.blockId, calloutColor: 'yellow' });
  assert.equal(legacy.get('prop:icon').name, 'FlagPanel');

  const beforeBatch = fixture.pushes;
  const batch = await call('update_blocks', {
    updates: [
      { blockId: custom.blockId, calloutIcon: '🧪' },
      { blockId: defaults.blockId, calloutIcon: '🚦', calloutColor: 'orange' },
    ],
  });
  assert.equal(batch.updated, 2);
  assert.equal(fixture.pushes, beforeBatch + 1, 'batch sends one content update');
  assert.deepEqual(batch.results.map(result => result.blockId), [custom.blockId, defaults.blockId]);
  assert.equal((await read(custom.blockId)).calloutColor, 'teal');
  assert.equal((await read(custom.blockId)).calloutIcon, '🧪');
  assert.equal((await read(defaults.blockId)).calloutIcon, '🚦');
  assert.equal((await read(defaults.blockId)).calloutColor, 'orange');
  assert.deepEqual(legacy.get('prop:icon').toJSON(), { type: 'emoji', unicode: '🚦' });
  assert.equal(legacy.has('prop:icon.type'), false);
  assert.equal(legacy.has('prop:icon.unicode'), false);

  const listOnly = await call('append_block', { type: 'callout' });
  const list = await call('append_block', {
    type: 'list', text: 'Keep this list', placement: { parentId: listOnly.blockId },
  });
  const children = blocks.get(listOnly.blockId).get('sys:children');
  assert(children instanceof Y.Array);
  children.delete(0);
  const newBody = await call('update_block', { blockId: listOnly.blockId, text: 'Added body' });
  assert.equal(newBody.previous.text, null);
  assert.equal(newBody.block.childIds[1], list.blockId);
  assert.equal((await read(newBody.block.childIds[0])).text, 'Added body');
  assert.equal((await read(list.blockId)).text, 'Keep this list');

  const historical = await call('append_block', { type: 'callout' });
  const historicalBlock = blocks.get(historical.blockId);
  const historicalChildren = historicalBlock.get('sys:children');
  blocks.delete(historicalChildren.get(0));
  historicalChildren.delete(0);
  historicalBlock.set('prop:text', new Y.Text('Legacy callout body'));
  const appearanceOnly = await call('update_block', { blockId: historical.blockId, calloutColor: 'green' });
  assert.equal(appearanceOnly.previous.text, 'Legacy callout body');
  assert.equal(appearanceOnly.block.text, 'Legacy callout body');
  assert.deepEqual(appearanceOnly.block.childIds, []);
  assert.equal((await read(historical.blockId)).text, 'Legacy callout body');

  const migrated = await call('update_block', {
    blockId: historical.blockId, text: 'Native paragraph body', expectedRevision: appearanceOnly.revision,
  });
  assert.equal(migrated.previous.text, 'Legacy callout body');
  assert.deepEqual(migrated.previous.deltas, [{ insert: 'Legacy callout body' }]);
  assert.equal(migrated.block.text, 'Native paragraph body');
  assert.deepEqual(migrated.changed, ['text']);
  assert.equal(migrated.block.childIds.length, 1);
  assert.equal(historicalBlock.has('prop:text'), false);
  const migratedRead = await call('read_doc', { blockIds: [historical.blockId, migrated.block.childIds[0]] });
  assert.equal(migratedRead.plainText, 'Native paragraph body');

  // Some documents can already contain both forms after an editor upgrade.
  historicalBlock.set('prop:text', new Y.Text('Stale container text'));
  const reconciled = await call('update_block', { blockId: historical.blockId, text: 'Native paragraph body' });
  assert.equal(reconciled.previous.text, 'Native paragraph body');
  assert.deepEqual(reconciled.changed, ['text']);
  assert.deepEqual(reconciled.block.childIds, migrated.block.childIds);
  assert.equal(historicalBlock.has('prop:text'), false);

  await rejectedWithoutWrite('append_block', { type: 'paragraph', calloutIcon: '💡' }, /calloutIcon.*callout/);
  const relaxed = await call('append_block', { type: 'paragraph', calloutColor: 'red', strict: false });
  assert.equal(blocks.get(relaxed.blockId).has('prop:backgroundColorName'), false);
  await rejectedWithoutWrite('append_block', { type: 'callout', calloutColor: 'unlisted' }, /calloutColor/);
  await rejectedWithoutWrite('update_block', { blockId: custom.blockId, calloutIcon: ' ' }, /calloutIcon/);
  await rejectedWithoutWrite('update_block', { blockId: custom.blockId, calloutIcon: 'text' }, /single emoji/);
  await rejectedWithoutWrite('update_block', { blockId: custom.blockId, calloutIcon: '💡🚦' }, /single emoji/);
  await rejectedWithoutWrite('update_block', { blockId: 'b01', calloutColor: 'red' }, /calloutColor.*callout/);
  await rejectedWithoutWrite('update_block', { blockId: custom.blockId, type: 'paragraph' }, /Cannot change/);
  await rejectedWithoutWrite('update_blocks', {
    updates: [
      { blockId: custom.blockId, calloutColor: 'red' },
      { blockId: 'b01', calloutIcon: '🔎' },
    ],
  }, /calloutIcon.*callout/);
  await rejectedWithoutWrite('update_blocks', {
    updates: [
      { blockId: custom.blockId, text: 'Conflicting callout edit' },
      { blockId: primaryId, text: 'Conflicting child edit' },
    ],
  }, /both replace the same callout paragraph text/);
  assert.deepEqual((await read(primaryId)).deltas, richText);
  assert.equal((await read(custom.blockId)).calloutColor, 'teal');
  console.log('PASS: native callout create, update, batch, readback, old dot keys, and write safety');
} finally {
  await fixture.close();
}
