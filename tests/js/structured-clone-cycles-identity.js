'use strict';

// Regression test: structuredClone() and MessagePort.postMessage() must clone
// cyclic graphs and keep shared references shared, as Node does.
//
// Edge runs a pre-pass over arrays and plain objects before the engine clone
// (to turn host objects such as Blob into markers) and a restore pass after
// it. Neither pass remembered what it had visited, so a cycle overflowed the
// native stack and an object reached twice arrived as two copies.
// Self-contained (no node-test harness); a non-zero exit signals failure.

const assert = require('assert');
const { MessageChannel } = require('worker_threads');

function makeCases() {
  const selfObject = { a: 1 };
  selfObject.self = selfObject;

  const selfArray = [1];
  selfArray.push(selfArray);

  const left = { name: 'left' };
  const right = { name: 'right', left };
  left.right = right;

  const shared = { value: 42 };
  const sharedArray = [1, 2];

  const blob = new Blob(['blob-data']);
  const withHost = { blob, again: blob, list: [blob] };
  withHost.self = withHost;

  return { selfObject, selfArray, mutual: { left, right }, shared, sharedArray, withHost, blob };
}

function checkSelfObject(c) {
  assert.strictEqual(c.a, 1);
  assert.strictEqual(c.self, c, 'object self-cycle');
}

function checkSelfArray(c) {
  assert.ok(Array.isArray(c));
  assert.strictEqual(c[0], 1);
  assert.strictEqual(c[1], c, 'array self-cycle');
}

function checkMutual(c) {
  assert.strictEqual(c.left.right, c.right, 'mutual cycle left -> right');
  assert.strictEqual(c.right.left, c.left, 'mutual cycle right -> left');
  assert.strictEqual(c.left.right.left, c.left);
}

function checkShared(c, original) {
  assert.notStrictEqual(c.a, original, 'clone must not alias the source');
  assert.strictEqual(c.a, c.b, 'shared object keeps identity');
  assert.strictEqual(c.a, c.nested.inner, 'shared object keeps identity when nested');
  assert.strictEqual(c.a, c.list[0], 'shared object keeps identity inside an array');
  assert.strictEqual(c.a.value, 42);
}

function checkSharedArray(c) {
  assert.strictEqual(c.x, c.y, 'shared array keeps identity');
  assert.deepStrictEqual(c.x, [1, 2]);
}

async function checkWithHost(c, original) {
  assert.strictEqual(c.self, c, 'cycle next to a host object');
  assert.ok(c.blob instanceof Blob, 'Blob is restored');
  assert.notStrictEqual(c.blob, original);
  assert.strictEqual(c.blob, c.again, 'shared Blob keeps identity');
  assert.strictEqual(c.blob, c.list[0], 'shared Blob keeps identity inside an array');
  assert.strictEqual(await c.blob.text(), 'blob-data');
}

async function checkAll(clone) {
  const cases = makeCases();
  checkSelfObject(await clone(cases.selfObject));
  checkSelfArray(await clone(cases.selfArray));
  checkMutual(await clone(cases.mutual));
  const shared = cases.shared;
  checkShared(await clone({ a: shared, b: shared, nested: { inner: shared }, list: [shared] }), shared);
  checkSharedArray(await clone({ x: cases.sharedArray, y: cases.sharedArray }));
  await checkWithHost(await clone(cases.withHost), cases.blob);
}

function postAndReceive(value) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port2.once('message', (message) => {
      port1.close();
      port2.close();
      resolve(message);
    });
    port2.once('messageerror', reject);
    port1.postMessage(value);
  });
}

async function checkTransferredPortInCycle() {
  const { port1: carried, port2: carriedPeer } = new MessageChannel();
  const message = { port: carried };
  message.self = message;
  message.again = message;
  const { port1, port2 } = new MessageChannel();
  const received = new Promise((resolve) => port2.once('message', resolve));
  port1.postMessage(message, [carried]);
  const c = await received;
  port1.close();
  port2.close();
  assert.strictEqual(c.self, c, 'cycle with a transferred port');
  assert.strictEqual(c.again, c);
  assert.ok(c.port, 'transferred port arrives');
  c.port.close();
  carriedPeer.close();
}

(async () => {
  await checkAll((value) => structuredClone(value));
  await checkAll(postAndReceive);
  await checkTransferredPortInCycle();
  console.log('structured-clone-cycles-identity: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
