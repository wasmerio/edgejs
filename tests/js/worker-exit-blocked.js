'use strict';

// Regression test: the process exits, with its own exit code, while a worker
// is blocked in a wait that nothing will ever wake.
//
// V8 ends Atomics.wait() and WebAssembly waits when it terminates a worker.
// QuickJS does not, and the main thread used to join such a worker forever.
// rolldown's WASI threads idle in exactly this state, so `vinext build` did
// its work and then never exited. Self-contained (no node-test harness); a
// non-zero exit signals failure.

const assert = require('assert');
const { spawnSync } = require('child_process');

const SETUP = `
  const { Worker } = require('worker_threads');
  const worker = new Worker(
    \`const { parentPort } = require('worker_threads');
     parentPort.postMessage('ready');
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\`,
    { eval: true });
`;

const CASES = [
  ['process.exit()', 5,
   `worker.once('message', () => setTimeout(() => process.exit(5), 50));`],
  ['the event loop ending', 7,
   `worker.once('message', () => { worker.unref(); process.exitCode = 7; });`],
];

for (const [name, code, script] of CASES) {
  const child = spawnSync(process.execPath, ['-e', SETUP + script], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.strictEqual(child.signal, null, `${name}: ended by ${child.signal}`);
  assert.strictEqual(child.status, code, `${name}: ${child.stderr}`);
}
