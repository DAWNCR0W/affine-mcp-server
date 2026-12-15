#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test as nodeTest } from 'node:test';
import { WebSocketServer } from 'ws';

// A broken implementation or fixture must exit even if it leaves handles open.
const watchdog = setTimeout(() => { console.error('WebSocket regression suite exceeded 30s'); process.exit(1); }, 30000);
watchdog.unref();
let testContext;
const test = (name, run) => nodeTest(name, { timeout: 4000 }, async context => { testContext = context; await run(); });
process.env.AFFINE_WS_CONNECT_TIMEOUT_MS = '500';
process.env.AFFINE_WS_ACK_TIMEOUT_MS = '150';
process.env.AFFINE_WS_INFO_TIMEOUT_MS = '1000';
for (const name of ['AFFINE_WS_JOIN_MODE', 'AFFINE_WS_PROTOCOL_VERSION', 'AFFINE_WS_PROTOCOL_2_WRITES', 'AFFINE_WS_CLIENT_VERSION', 'AFFINE_CLIENT_VERSION']) delete process.env[name];
const {
  applyWorkspaceDocLifecycle, assertToolSyncWritable, connectWorkspaceSocket, deleteDoc,
  ensureDocJoined, getWorkspaceLifecycleDoc, getWorkspaceSyncStatus, isExplicitDocumentTombstone, joinWorkspace,
  listWorkspaceLifecycleDocs, loadDoc, pushDocUpdate, pushPageDocUpdate, pushProtocol2NewDocument,
} = await import('../dist/ws.js');

test('invalid acknowledgement budgets use the default instead of an immediate timeout', async () => {
  const previous = process.env.AFFINE_WS_ACK_TIMEOUT_MS;
  try {
    for (const raw of ['0', '-1', '0.5', 'bad', '2147483648']) {
      process.env.AFFINE_WS_ACK_TIMEOUT_MS = raw;
      const { WS_ACK_TIMEOUT_MS } = await import('../dist/ws.js?timeout=' + raw);
      assert.equal(WS_ACK_TIMEOUT_MS, 10_000);
    }
  } finally {
    process.env.AFFINE_WS_ACK_TIMEOUT_MS = previous;
  }
});

// Discovery is cached by origin, so a recycled port could share another fixture's result.
const fixturePorts = new Set();
async function listenOnUniqueFixturePort(server) {
  for (let attempt = 0; attempt < 10; attempt++) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    if (!fixturePorts.has(port)) {
      fixturePorts.add(port);
      return port;
    }
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  throw new Error('Could not allocate a fresh WebSocket fixture port');
}

async function fixture(version, run, options = {}) {
  if (options.stallInfo) {
    const previous = process.env.AFFINE_WS_INFO_TIMEOUT_MS;
    process.env.AFFINE_WS_INFO_TIMEOUT_MS = '250';
    testContext.after(() => { process.env.AFFINE_WS_INFO_TIMEOUT_MS = previous; });
  }
  const events = [];
  const infoHeaders = [], handshakeHeaders = [];
  const sockets = [];
  const lifecycleDocs = options.lifecycleDocs;
  const findLifecycleDoc = docId => lifecycleDocs.find(doc => doc.docId === docId);
  let cleanupPromise;
  const cleanup = () => cleanupPromise ??= (async () => {
    for (const socket of sockets) socket.disconnect();
    for (const peer of wss.clients) peer.terminate();
    server.closeAllConnections();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  })();
  testContext.after(cleanup);
  let infoRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === '/info') {
      infoRequests++;
      infoHeaders.push(req.headers);
      if (options.stallInfo) return;
      if (options.infoDelayMs) {
        return void setTimeout(() => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ compatibility: options.version || version }));
        }, options.infoDelayMs);
      }
      if (options.failInfo) return res.writeHead(503).end();
      if (options.redirectInfo) return res.writeHead(302, { Location: options.redirectInfo }).end();
      if (options.cookie && req.headers.cookie !== options.cookie) return res.writeHead(401).end();
      if (options.bearer && req.headers.authorization !== `Bearer ${options.bearer}`) return res.writeHead(401).end();
      res.setHeader('Content-Type', 'application/json');
      if (options.oversizedInfo) {
        const body = JSON.stringify({ compatibility: version, padding: 'x'.repeat(64 * 1024) });
        if (options.oversizedInfo === 'declared') {
          return res.writeHead(200, { 'Content-Length': Buffer.byteLength(body) }).end(body);
        }
        res.write(body.slice(0, 32 * 1024));
        return res.end(body.slice(32 * 1024));
      }
      res.end(JSON.stringify((options.version || version) ? { compatibility: options.version || version } : {}));
    } else { res.writeHead(404).end(); }
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (peer, req) => {
    handshakeHeaders.push(req.headers);
    if (options.stallSocket) return;
    const joined = new Set();
    peer.send('0{"sid":"join-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
    peer.on('message', data => {
      const packet = data.toString();
      if (packet === '40') return peer.send('40{"sid":"join-socket"}');
      const match = /^42(\d+)(\[.*)$/s.exec(packet);
      if (!match) return;
      let event, payload;
      try { [event, payload] = JSON.parse(match[2]); } catch { peer.close(1002, 'Invalid packet JSON'); return; }
      events.push({ event, payload });
      const ack = value => peer.send(`43${match[1]}${JSON.stringify([value])}`);
      if (options.disconnect === event) return peer.send('41');
      if (event === 'space:join' || event === 'space:join-batch') {
        if (event === 'space:join-batch' && options.legacyOnly) return;
        if (event === 'space:join-batch' && (!Array.isArray(payload?.spaces) || !payload.spaces.length || payload.spaces.some(s => !s || typeof s.spaceId !== 'string' || typeof s.docId !== 'string'))) return ack({ error: { message: 'Invalid batch shape' } });
        if (event === 'space:join' && options.batchOnly) return; // Original bug: no handler, no ack.
        if (options.stallJoin) return;
        if (options.joinAck !== undefined) return ack(options.joinAck);
        if (event === 'space:join-batch') {
          for (const space of payload.spaces) joined.add(`${space.spaceId}:${space.docId}`);
        }
        const joinAck = () => ack({ data: { success: true, ...(event === 'space:join-batch' ? { protocolVersion: payload.protocolVersion } : {}) } });
        return joinAck();
      }
      if (event === 'space:load-doc') {
        if (options.stallLoad) return;
        const key = `${payload.spaceId}:${payload.docId}`;
        if (options.revokeOnce || options.revokeAlways) { joined.delete(key); options.revokeOnce = false; }
        if (options.batchOnly && !joined.has(key)) return ack({ error: { name: 'NOT_IN_SPACE', code: 'NOT_IN_SPACE', message: 'Document is not subscribed' } });
        return ack({ data: { missing: 'AAA=', timestamp: 1 } });
      }
      if (event === 'space:load-workspace-state' && lifecycleDocs) {
        return ack({ data: { docs: lifecycleDocs, clocks: {} } });
      }
      if (event === 'space:doc-lifecycle' && lifecycleDocs) {
        if (options.lifecycleAck) return ack(options.lifecycleAck);
        const document = findLifecycleDoc(payload.docId);
        if (!document) return ack({ error: { code: 'DOC_NOT_FOUND' } });
        if (payload.lifecycle === 'delete') {
          if (payload.physicalDocId !== document.docId) return ack({ error: { code: 'BAD_REQUEST' } });
          lifecycleDocs.splice(lifecycleDocs.indexOf(document), 1);
          return ack({ data: { timestamp: 125, deletedDocIds: [document.docId] } });
        }
        document.lifecycle = payload.lifecycle === 'trash' ? 'trashed' : null;
        document.lifecycleChangedAt = 124;
        return ack({ data: { timestamp: 124 } });
      }
      if (event === 'space:push-doc-update') {
        if (options.pushAck) return ack(options.pushAck);
        if (lifecycleDocs) {
          if (payload.intent === 'update') {
            if (!joined.has(`${payload.spaceId}:${payload.docId}`)) return ack({ error: { code: 'NOT_IN_SPACE' } });
            if (!findLifecycleDoc(payload.docId)) return ack({ error: { code: 'DOC_NOT_FOUND' } });
          } else if (payload.intent === 'create') {
            if (findLifecycleDoc(payload.docId)) return ack({ error: { code: 'DOC_ALREADY_EXISTS' } });
            lifecycleDocs.push(activeLifecycleDoc(payload.docId));
          } else return ack({ error: { code: 'BAD_REQUEST' } });
          return ack({ data: { accepted: true, timestamp: 123, created: payload.intent === 'create' } });
        }
        if (options.batchOnly && payload.intent !== 'create') return ack({ error: { message: 'Missing legacy upsert intent' } });
        return ack({ data: { accepted: true, timestamp: 123 } });
      }
    });
  });
  const port = await listenOnUniqueFixturePort(server);
  const url = `ws://127.0.0.1:${port}`;
  const connect = async (cookie, bearer) => { const socket = await connectWorkspaceSocket(url, cookie, bearer); sockets.push(socket); return socket; };
  try { await run({ connect, events, infoHeaders, handshakeHeaders, infoRequests: () => infoRequests, url: url.replace(/^ws/, 'http') + '/info' }); }
  finally { await cleanup(); }
}

for (const version of ['0.27.4', '2026.8.17-canary.914', undefined, 'invalid']) {
  test(`legacy selection for ${version ?? 'unadvertised server'}`, () => fixture(version, async ({ connect, events, infoRequests }) => {
    const socket = await connect();
    await joinWorkspace(socket, 'workspace');
    await loadDoc(socket, 'workspace', 'doc');
    await pushDocUpdate(socket, 'workspace', 'doc', 'AAA=');
    assert.deepEqual(events[0], { event: 'space:join', payload: { spaceType: 'workspace', spaceId: 'workspace', clientVersion: '0.26.0' } });
    assert.equal(events[2].payload.intent, undefined);
    assert.equal(infoRequests(), 1);
  }, { legacyOnly: true }));
}
for (const version of ['0.27.5-beta.3', '0.27.5-beta.6', '0.27.5', '0.28.0', '1.0.0', '2026.11.25-canary.905']) {
  test(`batch selection and document subscriptions for ${version}`, () => fixture(version, async ({ connect, events, infoRequests }) => {
    const socket = await connect();
    await joinWorkspace(socket, 'workspace');
    assert.deepEqual(events[0], { event: 'space:join-batch', payload: { spaces: [{ spaceType: 'workspace', spaceId: 'workspace', docId: 'workspace' }], clientVersion: '0.27.5', protocolVersion: 1 } });
    await loadDoc(socket, 'workspace', 'workspace');
    await loadDoc(socket, 'workspace', 'other-doc');
    await loadDoc(socket, 'workspace', 'other-doc');
    await loadDoc(socket, 'second-workspace', 'other-doc');
    assert.equal(events.filter(e => e.event === 'space:join-batch').length, 3);
    for (const docId of ['new-doc', 'other-doc']) assert.equal(await pushDocUpdate(socket, 'workspace', docId, 'AAA='), 123);
    assert(events.filter(e => e.event === 'space:push-doc-update').every(e => e.payload.intent === 'create'));
    assert.equal(infoRequests(), 1);
  }, { batchOnly: true }));
}

test('concurrent document joins deduplicate and split at 100', () => fixture('0.27.5-beta.3', async ({ connect, events }) => {
  const socket = await connect();
  await Promise.all(Array.from({ length: 205 }, (_, i) => ensureDocJoined(socket, 'workspace', `doc-${i % 201}`)));
  assert.deepEqual(events.map(e => e.payload.spaces.length), [100, 100, 1]);
  await loadDoc(socket, 'workspace', 'doc-200');
}, { batchOnly: true }));

test('legacy override reproduces ignored event and gives compatibility diagnostics', async () => {
  process.env.AFFINE_WS_JOIN_MODE = 'legacy';
  try {
    await fixture('0.27.5-beta.3', async ({ connect, infoRequests }) => {
      const socket = await connect();
      await assert.rejects(joinWorkspace(socket, 'workspace'), /space:join timeout after 150ms.*clientVersion 0.26.0, protocol legacy.*AFFINE_WS_JOIN_MODE/);
      assert.equal(infoRequests(), 0);
    }, { batchOnly: true });
  } finally { delete process.env.AFFINE_WS_JOIN_MODE; }
});

for (const [label, joinAck, code, message] of [
  ['version rejection', { data: { success: false, protocolVersion: 1 } }, 'sync_version_rejected', /clientVersion.*AFFINE_WS_CLIENT_VERSION/],
  ['missing success', { data: { protocolVersion: 1 } }, 'sync_version_rejected', /rejected/],
  ['missing protocol echo', { data: { success: true } }, 'sync_protocol_mismatch', /echoed sync protocol undefined instead of 1/],
  ['protocol mismatch', { data: { success: true, protocolVersion: 2 } }, 'sync_protocol_mismatch', /echoed sync protocol 2 instead of 1/],
  ['error ack', { error: { name: 'FORBIDDEN', code: 'FORBIDDEN', message: 'Permission denied' } }, 'FORBIDDEN', /Permission denied/],
  ['lifecycle mismatch', { error: { name: 'WORKSPACE_SYNC_UNAVAILABLE', code: 'WORKSPACE_SYNC_UNAVAILABLE', message: 'Sync unavailable' } }, 'WORKSPACE_SYNC_UNAVAILABLE', /Protocol 1.*lifecycle state/],
]) {
  test(`reject ${label}`, () => fixture('0.27.5-beta.3', async ({ connect }) => {
    const socket = await connect();
    await assert.rejects(joinWorkspace(socket, 'workspace'), error => error.code === code && message.test(error.message));
    assert.equal(socket.listeners('disconnect').length, 1, 'settled ack listeners are removed');
  }, { joinAck }));
}

test('a contradictory or multi-document join denial cannot prove a document is absent', async () => {
  const error = { code: 'DOC_NOT_FOUND', message: 'Document not found' };
  await fixture('0.27.5-beta.6', async ({ connect }) => {
    const socket = await connect();
    await assert.rejects(loadDoc(socket, 'workspace', 'doc'), isExplicitDocumentTombstone);
    const rejected = await Promise.allSettled([
      loadDoc(socket, 'workspace', 'new-doc'), loadDoc(socket, 'workspace', 'other-doc'),
    ]);
    assert.ok(rejected.every(result => result.status === 'rejected' && !isExplicitDocumentTombstone(result.reason)));
  }, { joinAck: { error } });
  await fixture('0.27.5-beta.6', async ({ connect }) => {
    const socket = await connect();
    await assert.rejects(loadDoc(socket, 'workspace', 'doc'),
      cause => cause.code === 'DOC_NOT_FOUND' && !isExplicitDocumentTombstone(cause));
  }, { joinAck: { error, data: { success: true, protocolVersion: 1 } } });
});

test('a stale batch subscription refreshes once for a read and caches the new join', () => fixture('0.27.5-beta.3', async ({ connect, events }) => {
  const socket = await connect();
  assert.equal((await loadDoc(socket, 'workspace', 'doc')).missing, 'AAA=');
  await loadDoc(socket, 'workspace', 'doc');
  assert.deepEqual(events.map(e => e.event), [
    'space:join-batch', 'space:load-doc', 'space:join-batch', 'space:load-doc', 'space:load-doc',
  ]);
}, { batchOnly: true, revokeOnce: true }));

test('persistent NOT_IN_SPACE fails closed after one read retry', () => fixture('0.27.5-beta.6', async ({ connect, events }) => {
  const socket = await connect();
  await assert.rejects(loadDoc(socket, 'workspace', 'doc'), error => error.code === 'NOT_IN_SPACE');
  assert.equal(events.filter(e => e.event === 'space:join-batch').length, 2);
  assert.equal(events.filter(e => e.event === 'space:load-doc').length, 2);
}, { batchOnly: true, revokeAlways: true }));

test('a rejected write is never replayed when the subscription expires', () => fixture('0.27.5-beta.6', async ({ connect, events }) => {
  const socket = await connect();
  await ensureDocJoined(socket, 'workspace', 'doc');
  await assert.rejects(pushDocUpdate(socket, 'workspace', 'doc', 'AAA='), error => error.code === 'NOT_IN_SPACE');
  await loadDoc(socket, 'workspace', 'doc');
  assert.deepEqual(events.map(e => e.event), [
    'space:join-batch', 'space:push-doc-update', 'space:join-batch', 'space:load-doc',
  ]);
}, { batchOnly: true, pushAck: { error: { code: 'NOT_IN_SPACE', message: 'Subscription expired' } } }));

test('disconnect rejects a pending ack promptly and reconnect resets subscriptions', () => fixture('0.27.5-beta.3', async ({ connect, events }) => {
  const socket = await connect();
  await joinWorkspace(socket, 'workspace');
  const started = performance.now();
  await assert.rejects(loadDoc(socket, 'workspace', 'workspace'), /space:load-doc failed because the socket disconnected: io server disconnect/);
  assert(performance.now() - started < 140);
  const connected = once(socket, 'connect');
  socket.connect();
  await connected;
  await joinWorkspace(socket, 'workspace');
  assert.equal(events.filter(e => e.event === 'space:join-batch').length, 2);
}, { batchOnly: true, disconnect: 'space:load-doc' }));

test('disconnect during join reports the join event and reason', () => fixture('0.27.5-beta.3', async ({ connect }) => {
  await assert.rejects(joinWorkspace(await connect(), 'workspace'), /space:join-batch failed because the socket disconnected: io server disconnect/);
}, { batchOnly: true, disconnect: 'space:join-batch' }));

test('a synchronous send failure releases its pending disconnect listener', () => fixture('0.27.4', async ({ connect }) => {
  const socket = await connect();
  const before = socket.listeners('disconnect').length;
  const failure = new Error('send failed immediately');
  const send = testContext.mock.method(socket, 'emit', () => { throw failure; });
  try {
    await assert.rejects(joinWorkspace(socket, 'workspace'), error => error === failure);
    assert.equal(socket.listeners('disconnect').length, before);
  } finally {
    send.mock.restore();
  }
  await joinWorkspace(socket, 'workspace');
}));

test('a synchronous delete send failure releases its listener without starting verification', () =>
  fixture('0.27.4', async ({ connect, events }) => {
    const socket = await connect();
    await joinWorkspace(socket, 'workspace');
    const before = socket.listeners('disconnect').length;
    const failure = new Error('delete send failed immediately');
    const send = testContext.mock.method(socket, 'emit', () => { throw failure; });
    try {
      await assert.rejects(deleteDoc(socket, 'workspace', 'fixture-delete'), error => error === failure);
      assert.equal(socket.listeners('disconnect').length, before);
      assert.equal(send.mock.callCount(), 1);
    } finally {
      send.mock.restore();
    }
    await joinWorkspace(socket, 'workspace');
    assert.equal(events.filter(({ event }) => event === 'space:load-doc').length, 0);
  }));

test('mode, protocol and client version overrides are explicit', async () => {
  process.env.AFFINE_WS_JOIN_MODE = 'batch';
  process.env.AFFINE_WS_PROTOCOL_VERSION = '2';
  process.env.AFFINE_CLIENT_VERSION = '0.27.5-beta.3';
  try {
    await fixture(undefined, async ({ connect, events, infoRequests }) => {
      const socket = await connect();
      await joinWorkspace(socket, 'workspace');
      assert.equal(events[0].payload.protocolVersion, 2);
      assert.equal(events[0].payload.clientVersion, '0.27.5-beta.3');
      assert.equal(infoRequests(), 0);
      await assert.rejects(pushDocUpdate(socket, 'workspace', 'doc', 'AAA='), error => error.code === 'sync_protocol_unsupported');
      process.env.AFFINE_WS_CLIENT_VERSION = '0.27.5';
      await joinWorkspace(await connect(), 'workspace');
      assert.equal(events[1].payload.clientVersion, '0.27.5');
    });
  } finally {
    for (const name of ['AFFINE_WS_JOIN_MODE', 'AFFINE_WS_PROTOCOL_VERSION', 'AFFINE_CLIENT_VERSION', 'AFFINE_WS_CLIENT_VERSION']) delete process.env[name];
  }
});

test('server selection stays independent across concurrent live connections', () => fixture('0.27.4', async legacy => {
  await fixture('0.27.5-beta.3', async batch => {
    const oldSocket = await legacy.connect();
    const newSocket = await batch.connect();
    await Promise.all([joinWorkspace(oldSocket, 'workspace'), joinWorkspace(newSocket, 'workspace')]);
    await Promise.all([loadDoc(oldSocket, 'workspace', 'doc'), loadDoc(newSocket, 'workspace', 'doc')]);
    assert.equal(legacy.events[0].event, 'space:join');
    assert.equal(batch.events[0].event, 'space:join-batch');
  }, { batchOnly: true });
}));

for (const [name, value] of [['AFFINE_WS_JOIN_MODE', 'unknown'], ['AFFINE_WS_PROTOCOL_VERSION', '3']]) {
  test(`invalid ${name} fails explicitly`, async () => {
    process.env[name] = value;
    try {
      await fixture('0.27.5-beta.3', async ({ connect }) => {
        await assert.rejects(connect(), error => error.code === 'invalid_config' && error.message.includes(name));
      });
    } finally { delete process.env[name]; }
  });
}


test('connected batch join timeout names its version and protocol', () => fixture('0.27.5-beta.3', async ({ connect }) => {
  const socket = await connect();
  await assert.rejects(joinWorkspace(socket, 'workspace'), /space:join-batch timeout after 150ms.*clientVersion 0.27.5, protocol 1.*server compatibility/);
  assert.equal(socket.connected, true);
  assert.equal(socket.listeners('disconnect').length, 1);
}, { batchOnly: true, stallJoin: true }));

test('timed-out reads and deletes release Socket.IO acknowledgement callbacks', () => fixture('0.27.4', async ({ connect, events }) => {
  const socket = await connect();
  await joinWorkspace(socket, 'workspace');
  for (let index = 0; index < 3; index++) {
    await assert.rejects(loadDoc(socket, 'workspace', 'stalled-doc'), /space:load-doc timeout after/);
  }
  await assert.rejects(deleteDoc(socket, 'workspace', 'fixture-delete', {
    timeoutMs: 50, verificationIntervalMs: 10,
  }), { code: 'write_ack_uncertain' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(socket.connected, true, 'the same socket can serve later requests');
  assert.equal(Object.keys(socket.acks).length, 0, 'timed-out packets do not retain callbacks');
  assert.equal(events.filter(({ event }) => event === 'space:delete-doc').length, 1);
}, { stallLoad: true }));

test('subscription wait counts against the read budget', () => fixture('0.27.5-beta.3', async ({ connect }) => {
  const socket = await connect();
  // Advance the budget clock by exactly 120ms during the join. Keep a real
  // connection and a stalled read without racing the host scheduler.
  let now = 0;
  testContext.mock.method(performance, 'now', () => now);
  const outgoing = [];
  socket.onAnyOutgoing(event => {
    outgoing.push(event);
    if (event === 'space:join-batch') now += 120;
  });
  await assert.rejects(loadDoc(socket, 'workspace', 'slow-doc'), /space:load-doc timeout after 30ms/);
  assert.deepEqual(outgoing, ['space:join-batch', 'space:load-doc']);
}, { batchOnly: true, stallLoad: true }));

test('a read whose budget ends during the join is not sent and leaves the shared join running', () => fixture('0.27.5-beta.3', async ({ connect, events }) => {
  const socket = await connect();
  const read = loadDoc(socket, 'workspace', 'stalled-doc');
  const sharedJoin = ensureDocJoined(socket, 'workspace', 'stalled-doc');
  await assert.rejects(read, /space:load-doc timeout after 150ms/);
  await assert.rejects(sharedJoin, /space:join-batch timeout after 150ms/);
  assert.equal(events.filter(e => e.event === 'space:join-batch').length, 1);
  assert.equal(events.filter(e => e.event === 'space:load-doc').length, 0);
}, { batchOnly: true, stallJoin: true }));


test('disconnect during a confirmed page write retains uncertain-write recovery', () => fixture('0.27.5-beta.3', async ({ connect }) => {
  const socket = await connect();
  await joinWorkspace(socket, 'workspace');
  await assert.rejects(
    pushPageDocUpdate(socket, 'workspace', 'doc', 'AAA=', { requireAcknowledgement: true }),
    error => error.code === 'write_ack_uncertain' && /space:push-doc-update.*io server disconnect/.test(error.message),
  );
}, { batchOnly: true, disconnect: 'space:push-doc-update' }));

for (const version of ['0.27.5-0', '0.27.5-beta.2']) {
  test(`pre-protocol batch ${version} fails explicitly before opening a socket`, () => fixture(version, async ({ connect, events, handshakeHeaders }) => {
    await assert.rejects(connect(), error => error.code === 'sync_version_unsupported' && /pre-beta.3/.test(error.message));
    assert.equal(handshakeHeaders.length, 0);
    assert.deepEqual(events, []);
  }));
}

test('uncertain transition canary retains legacy with an explicit diagnostic', () => fixture('2026.11.16-canary.1', async ({ connect }) => {
  const socket = await connect();
  await assert.rejects(joinWorkspace(socket, 'workspace'), /discovery was inconclusive.*AFFINE_WS_JOIN_MODE/);
}, { stallJoin: true }));

for (const failure of ['stallInfo', 'failInfo']) {
  test(`${failure} is bounded, concurrent probes deduplicate, and failures expire`, () => {
    const options = { [failure]: true };
    return fixture('0.27.4', async ({ connect, events, infoRequests }) => {
      const started = performance.now();
      const sockets = await Promise.all([connect(), connect(), connect()]);
      await Promise.all(sockets.map(socket => joinWorkspace(socket, 'workspace')));
      assert(performance.now() - started < 900, 'optional discovery must not add a full connect timeout');
      assert.equal(infoRequests(), 1);
      await joinWorkspace(await connect(), 'workspace');
      assert.equal(infoRequests(), 1, 'sequential connections reuse the failed probe decision');
      options[failure] = false;
      options.version = '0.27.5-beta.3';
      const realNow = Date.now;
      Date.now = () => realNow() + 6000;
      try { await joinWorkspace(await connect(), 'workspace'); } finally { Date.now = realNow; }
      assert.equal(infoRequests(), 2, 'failed decisions expire and discover upgrades');
      assert.equal(events.at(-1).event, 'space:join-batch');
    }, options);
  });
}

for (const oversizedInfo of ['declared', 'streamed']) {
  test(`oversized ${oversizedInfo} discovery falls back without blocking the socket`, () => fixture('0.27.5-beta.3', async ({ connect, events, infoRequests }) => {
    await joinWorkspace(await connect(), 'workspace');
    assert.equal(infoRequests(), 1);
    assert.equal(events.at(-1).event, 'space:join');
  }, { oversizedInfo }));
}

test('inconclusive compatibility metadata expires on the short retry interval', () => {
  const options = {};
  return fixture('unknown', async ({ connect, infoRequests, events }) => {
    await joinWorkspace(await connect(), 'workspace');
    assert.equal(events.at(-1).event, 'space:join');
    options.version = '0.27.5-beta.3';
    const now = Date.now();
    testContext.mock.method(Date, 'now', () => now + 6000);
    await joinWorkspace(await connect(), 'workspace');
    assert.equal(infoRequests(), 2);
    assert.equal(events.at(-1).event, 'space:join-batch');
  }, options);
});

test('successful discovery expires and discovers server upgrades', () => {
  const options = {};
  return fixture('0.27.4', async ({ connect, infoRequests, events }) => {
    await joinWorkspace(await connect(), 'workspace');
    await joinWorkspace(await connect(), 'workspace');
    assert.equal(infoRequests(), 1);
    options.version = '0.27.5-beta.3';
    const realNow = Date.now;
    Date.now = () => realNow() + 61000;
    try { await joinWorkspace(await connect(), 'workspace'); } finally { Date.now = realNow; }
    assert.equal(infoRequests(), 2);
    assert.equal(events.at(-1).event, 'space:join-batch');
  }, options);
});

test('a slow /info inside the configured budget still selects batch', () =>
  fixture('0.27.5-beta.3', async ({ connect, events }) => {
    await joinWorkspace(await connect(), 'workspace');
    assert.equal(events.at(-1).event, 'space:join-batch');
  }, { batchOnly: true, infoDelayMs: 400 }));

test('stalled discovery plus stalled socket has separate bounded budgets', () => fixture('0.27.4', async ({ connect }) => {
  const started = performance.now();
  await assert.rejects(connect(), /socket connect timeout after 500ms/);
  assert(performance.now() - started < 1100, 'total latency stays near 250ms discovery + 500ms connection');
}, { stallInfo: true, stallSocket: true }));

for (const kind of ['cookie', 'bearer']) {
  test(`${kind} authenticated discovery reuses only resolved upstream socket credentials`, () => {
    const credential = kind === 'cookie' ? 'session=synthetic-upstream' : 'synthetic-upstream-token';
    return fixture('0.27.5-beta.3', async ({ connect, infoHeaders, handshakeHeaders }) => {
      // A failed anonymous probe must not poison the authenticated cache entry.
      (await connect()).disconnect();
      const socket = await connect(kind === 'cookie' ? credential : undefined, kind === 'bearer' ? credential : undefined);
      await joinWorkspace(socket, 'workspace');
      const header = kind === 'cookie' ? 'cookie' : 'authorization';
      const expected = kind === 'cookie' ? credential : `Bearer ${credential}`;
      assert.equal(infoHeaders[0][header], undefined);
      assert.equal(infoHeaders[1][header], expected);
      assert.equal(handshakeHeaders[1][header], expected);
      assert.equal(infoHeaders[1][kind === 'cookie' ? 'authorization' : 'cookie'], undefined);
    }, { batchOnly: true, [kind]: credential });
  });
}

test('authenticated discovery never follows redirects', () => fixture('0.27.5-beta.3', async target => {
  await fixture('0.27.4', async ({ connect, infoRequests }) => {
    const socket = await connect('session=synthetic-upstream', 'synthetic-upstream-token');
    await joinWorkspace(socket, 'workspace');
    assert.equal(infoRequests(), 1);
    assert.equal(target.infoRequests(), 0);
  }, { redirectInfo: target.url });
}));

test('protocol 2 rejects pushes, raw deletes and tool mutations before side effects', async () => {
  process.env.AFFINE_WS_PROTOCOL_VERSION = '2';
  try {
    const { coordinateTool } = await import('../dist/toolCoordination.js');
    const { deleteDocFromWorkspace } = await import('../dist/tools/docs.js');
    await fixture('0.27.5-beta.3', async ({ connect, events }) => {
      const socket = await connect();
      await joinWorkspace(socket, 'workspace');
      const before = events.length;
      for (const operation of [
        () => pushDocUpdate(socket, 'workspace', 'doc', 'AAA='),
        () => pushPageDocUpdate(socket, 'workspace', 'doc', 'AAA='),
        () => deleteDoc(socket, 'workspace', 'doc'),
        () => deleteDocFromWorkspace(socket, 'workspace', 'doc'),
      ]) await assert.rejects(operation(), error => error.code === 'sync_protocol_unsupported');
      assert.equal(events.length, before, 'no mutation or preparatory read reaches the socket');
      for (const name of ['append_markdown', 'delete_doc', 'create_doc', 'delete_workspace']) {
        let called = false;
        const { handler } = coordinateTool(name, {}, async () => { called = true; }, { endpoint: 'http://127.0.0.1/graphql' });
        await assert.rejects(handler({ workspaceId: 'workspace' }, {}), error => error.code === 'sync_protocol_unsupported');
        assert.equal(called, false, `${name} is rejected before its handler mutates local or remote state`);
      }
    });
  } finally { delete process.env.AFFINE_WS_PROTOCOL_VERSION; }
});

function activeLifecycleDoc(docId) {
  return { docId, timestamp: 1, lifecycle: null, lifecycleChangedAt: null };
}

async function withLifecycleWrites(run) {
  process.env.AFFINE_WS_PROTOCOL_VERSION = '2';
  process.env.AFFINE_WS_PROTOCOL_2_WRITES = 'true';
  try {
    await run();
  } finally {
    delete process.env.AFFINE_WS_PROTOCOL_VERSION;
    delete process.env.AFFINE_WS_PROTOCOL_2_WRITES;
  }
}

for (const version of ['0.27.5-beta.6', '2026.12.12-canary.905']) {
  test(`protocol 2 issues verified native create, update and lifecycle commands on ${version}`, () => withLifecycleWrites(() =>
    fixture(version, async ({ connect, events }) => {
      const socket = await connect();
      assert.equal(getWorkspaceSyncStatus(socket).writesSupported, false);
      await joinWorkspace(socket, 'workspace');
      assert.deepEqual(getWorkspaceSyncStatus(socket), { mode: 'batch', protocolVersion: 2, writesSupported: true });
      assertToolSyncWritable('append_markdown');
      assert.throws(() => assertToolSyncWritable('delete_workspace'), { code: 'sync_protocol_unsupported' });
      await assert.rejects(pushDocUpdate(socket, 'workspace', 'workspace', 'AAA='), { code: 'sync_protocol_unsupported' });
      await assert.rejects(pushProtocol2NewDocument(socket, 'workspace', 'db$test', 'AAA='), { code: 'invalid_arguments' });

      assert.equal(await pushProtocol2NewDocument(socket, 'workspace', 'new-doc-id', 'AAA='), 123);
      assert.equal((await getWorkspaceLifecycleDoc(socket, 'workspace', 'new-doc-id'))?.lifecycle, null);
      assert.equal(await pushPageDocUpdate(socket, 'workspace', 'new-doc-id', 'AAA='), 123);
      assert.deepEqual(events.filter(({ event }) => event === 'space:push-doc-update').map(({ payload }) => ({
        docId: payload.docId, intent: payload.intent,
      })), [{ docId: 'new-doc-id', intent: 'create' }, { docId: 'new-doc-id', intent: 'update' }]);
      assert.ok(events.some(({ event, payload }) => event === 'space:join-batch' && payload.spaces[0].docId === 'new-doc-id'));
      await assert.rejects(pushProtocol2NewDocument(socket, 'workspace', 'new-doc-id', 'AAA='), { code: 'document_id_conflict' });
      await assert.rejects(pushPageDocUpdate(socket, 'workspace', 'missing', 'AAA='), { code: 'document_not_active' });

      assert.equal((await applyWorkspaceDocLifecycle(socket, 'workspace', 'new-doc-id', 'trash')).timestamp, 124);
      assert.equal((await getWorkspaceLifecycleDoc(socket, 'workspace', 'new-doc-id'))?.lifecycle, 'trashed');
      await assert.rejects(pushPageDocUpdate(socket, 'workspace', 'new-doc-id', 'AAA='), { code: 'document_not_active' });
      await applyWorkspaceDocLifecycle(socket, 'workspace', 'new-doc-id', 'trash');
      assert.equal(events.filter(({ event }) => event === 'space:doc-lifecycle').length, 1, 'an already trashed document needs no second request');
      await applyWorkspaceDocLifecycle(socket, 'workspace', 'new-doc-id', 'restore');
      assert.equal((await getWorkspaceLifecycleDoc(socket, 'workspace', 'new-doc-id'))?.lifecycle, null);
      assert.deepEqual(await applyWorkspaceDocLifecycle(socket, 'workspace', 'new-doc-id', 'delete'), { timestamp: 125, deletedDocIds: ['new-doc-id'] });
      assert.deepEqual(await listWorkspaceLifecycleDocs(socket, 'workspace'), []);
    }, { lifecycleDocs: [] })
  ));
}

test('protocol 2 opt-in cannot force a write against an unverified server version', () => withLifecycleWrites(async () => {
  process.env.AFFINE_WS_JOIN_MODE = 'batch';
  try {
    await fixture('0.27.5-beta.5', async ({ connect, events, infoRequests }) => {
      const socket = await connect();
      await joinWorkspace(socket, 'workspace');
      assert.equal(infoRequests(), 1, 'forcing the join mode preserves write compatibility detection');
      assert.equal(getWorkspaceSyncStatus(socket).writesSupported, false);
      await assert.rejects(pushPageDocUpdate(socket, 'workspace', 'doc', 'AAA='), { code: 'sync_protocol_unsupported' });
      assert.deepEqual(events.map(({ event }) => event), ['space:join-batch']);
    });
  } finally {
    delete process.env.AFFINE_WS_JOIN_MODE;
  }
}));

test('protocol 2 refuses ambiguous inventory and uncertified acknowledgements', () => withLifecycleWrites(async () => {
  await fixture('0.27.5-beta.6', async ({ connect, events }) => {
    const socket = await connect();
    await assert.rejects(pushPageDocUpdate(socket, 'workspace', 'doc', 'AAA='), { code: 'sync_protocol_mismatch' });
    assert.ok(!events.some(({ event }) => event === 'space:push-doc-update'));
  }, { lifecycleDocs: [activeLifecycleDoc('doc'), activeLifecycleDoc('doc')] });
  await fixture('0.27.5-beta.6', async ({ connect }) => {
    const socket = await connect();
    await assert.rejects(pushPageDocUpdate(socket, 'workspace', 'doc', 'AAA='), { code: 'write_ack_uncertain' });
    await assert.rejects(applyWorkspaceDocLifecycle(socket, 'workspace', 'doc', 'delete'), { code: 'write_ack_uncertain' });
  }, {
    lifecycleDocs: [activeLifecycleDoc('doc')],
    pushAck: { data: { accepted: true, timestamp: 123, created: true } },
    lifecycleAck: { data: { timestamp: 125, deletedDocIds: ['unexpected-id'] } },
  });
}));

test('malformed batch packets return an error acknowledgement', () => fixture('0.27.5-beta.3', async ({ connect }) => {
  const socket = await connect();
  const ack = await new Promise(resolve => socket.emit('space:join-batch', { spaceType: 'workspace', spaceId: 'workspace' }, resolve));
  assert.equal(ack.error.message, 'Invalid batch shape');
}));
