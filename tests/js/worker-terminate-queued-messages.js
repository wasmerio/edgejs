'use strict';

// Regression test: a stopping Worker must not dispatch its queued messages.
//
// terminate() interrupts the running 'message' handler. ProcessQueuedMessages
// used to go straight on to the next queued message, and nothing stopped the
// worker again: if that handler blocked in Atomics.wait, terminate() never
// settled. Node drains the queue without dispatching once the env is stopping,
// and closes the ports transferred in the messages it drops.
//
// The bug is a hang, so the worker runs in a child process with a timeout.
// Self-contained (no node-test harness); a non-zero exit signals failure.

const assert = require('assert');
const { spawnSync } = require('child_process');

if (process.argv[2] === 'child') {
  const { once } = require('events');
  const { MessageChannel, Worker } = require('worker_threads');
  const handled = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { parentPort, workerData } = require('worker_threads');
     const cell = new Int32Array(new SharedArrayBuffer(4));
     parentPort.on('message', () => {
       Atomics.add(workerData, 0, 1);
       parentPort.postMessage('waiting');
       Atomics.wait(cell, 0, 0);
     });`,
    { eval: true, workerData: handled });
  worker.postMessage(1);
  const { port1, port2 } = new MessageChannel();
  port1.ref();
  const closed = once(port1, 'close');
  worker.postMessage(port2, [port2]);
  worker.once('message', async () => {
    await worker.terminate();
    assert.strictEqual(Atomics.load(handled, 0), 1);
    await closed;
    console.log('worker-terminate-queued-messages: passed');
  });
  return;
}

const { status, signal, error } = spawnSync(process.execPath, [__filename, 'child'],
                                            { stdio: 'inherit', timeout: 20000 });
assert.deepStrictEqual({ status, signal, error: error && error.code },
                       { status: 0, signal: null, error: undefined });
