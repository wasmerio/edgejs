'use strict';

const assert = require('assert');
const { MessageChannel } = require('worker_threads');

async function postAndReceive(value, transfer) {
  const { port1, port2 } = new MessageChannel();
  try {
    const received = new Promise((resolve, reject) => {
      port2.once('message', resolve);
      port2.once('messageerror', reject);
    });
    port1.postMessage(value, transfer);
    return await received;
  } finally {
    port1.close();
    port2.close();
  }
}

async function checkGraph(clone) {
  const shared = { value: 42 };
  const list = [shared];
  list.push(list);
  const source = { 0: shared, a: shared, b: shared, list, again: list, other: { value: 42 } };
  source.self = source;
  shared.parent = source;

  const c = await clone(source);
  assert.notStrictEqual(c, source);
  assert.strictEqual(c.self, c);
  assert.notStrictEqual(c.a, shared);
  assert.strictEqual(c.a, c.b);
  assert.strictEqual(c[0], c.a);
  assert.strictEqual(c.a.parent, c);
  assert.strictEqual(c.a.value, 42);
  assert.notStrictEqual(c.a, c.other);
  assert.ok(Array.isArray(c.list));
  assert.notStrictEqual(c.list, list);
  assert.strictEqual(c.list, c.again);
  assert.strictEqual(c.list[0], c.a);
  assert.strictEqual(c.list[1], c.list);

  const blob = new Blob(['blob-data']);
  const error = new DOMException('test');
  // DOMException's clone hook includes its writable stack in the clone data.
  const data = { id: 1 };
  error.stack = { error, blob, data };
  const message = { blob, again: blob, list: [blob], error, data };
  message.self = message;
  const copy = await clone(message);
  assert.strictEqual(copy.self, copy);
  assert.ok(copy.blob instanceof Blob);
  assert.notStrictEqual(copy.blob, blob);
  assert.strictEqual(copy.blob, copy.again);
  assert.strictEqual(copy.blob, copy.list[0]);
  assert.strictEqual(await copy.blob.text(), 'blob-data');
  assert.ok(copy.error instanceof DOMException);
  assert.strictEqual(copy.error.stack.blob, copy.blob);
  assert.strictEqual(copy.error.stack.error, copy.error);
  assert.strictEqual(copy.error.stack.data, copy.data);

  const { port1, port2 } = new MessageChannel();
  const payload = { port: port1, again: port1 };
  payload.self = payload;
  const received = await clone(payload, [port1]);
  assert.strictEqual(received.self, received);
  assert.strictEqual(received.port, received.again);
  assert.notStrictEqual(received.port, port1);
  const reply = new Promise((resolve) => port2.once('message', resolve));
  received.port.postMessage('ok');
  assert.strictEqual(await reply, 'ok');
  received.port.close();
  port2.close();
}

function checkMapReplacement() {
  const OriginalMap = globalThis.Map;
  const shared = {};
  let copy;
  try {
    globalThis.Map = class extends OriginalMap {
      get() { throw new Error('Clone bookkeeping called user code'); }
    };
    copy = structuredClone({ a: shared, b: shared });
  } finally {
    globalThis.Map = OriginalMap;
  }
  assert.strictEqual(copy.a, copy.b);
}

// An undelivered message must not let the process exit successfully.
process.exitCode = 1;
(async () => {
  checkMapReplacement();
  await checkGraph((value, transfer) => structuredClone(value, { transfer }));
  await checkGraph(postAndReceive);
  console.log('structured-clone-cycles-identity: ok');
  process.exitCode = 0;
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
