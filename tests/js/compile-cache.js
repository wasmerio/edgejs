'use strict';

// Node's on-disk module compile cache: NODE_COMPILE_CACHE and
// module.enableCompileCache(). A first process writes an entry for each
// CommonJS module, ES module and Worker module it compiles; the next takes
// them. Self-contained (no node-test harness); a non-zero exit signals
// failure. Children write their stdio to files: some WASIX runners do not
// hand a child's piped output back to spawnSync.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { constants, enableCompileCache, getCompileCacheDir } = require('node:module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-compile-cache-'));
let runs = 0;

function run(args, env, cwd = root) {
  const out = path.join(root, `stdout-${runs}`);
  const err = path.join(root, `stderr-${runs++}`);
  const fds = [fs.openSync(out, 'w'), fs.openSync(err, 'w')];
  const childEnv = { ...process.env, NODE_DEBUG_NATIVE: 'COMPILE_CACHE', ...env };
  for (const name of ['NODE_COMPILE_CACHE', 'NODE_COMPILE_CACHE_PORTABLE', 'NODE_DISABLE_COMPILE_CACHE']) {
    if (env[name] === undefined) delete childEnv[name];
  }
  let result;
  try {
    result = spawnSync(process.execPath, args, { cwd, env: childEnv, stdio: ['ignore', fds[0], fds[1]] });
  } finally {
    fds.forEach((fd) => fs.closeSync(fd));
  }
  const stdout = fs.readFileSync(out, 'utf8');
  const stderr = fs.readFileSync(err, 'utf8');
  assert.equal(result.status, 0, `child ${args.join(' ')} failed:\n${stdout}\n${stderr}`);
  return { stdout, stderr };
}

function count(text, re) {
  return (text.match(new RegExp(re.source, 'g')) || []).length;
}

// The entry file a run read for `file`, from its debug output.
function entryFor(stderr, file) {
  const m = stderr.match(new RegExp(`reading cache from (\\S+) for \\w+ \\S*${file.replace('.', '\\.')}\\.\\.\\.`));
  assert(m, `no entry for ${file} in:\n${stderr}`);
  return m[1];
}

// CommonJS, ESM and a Worker: written once, then taken.
const app = path.join(root, 'app');
fs.mkdirSync(app);
fs.writeFileSync(path.join(app, 'dep.js'), 'module.exports = (x) => x * 21;\n');
fs.writeFileSync(path.join(app, 'esm.mjs'), 'export default "esm";\n');
fs.writeFileSync(path.join(app, 'worker.js'),
                 "require('node:worker_threads').parentPort.postMessage(require('./dep.js')(1));\n");
fs.writeFileSync(path.join(app, 'main.js'), [
  "const { Worker } = require('node:worker_threads');",
  "console.log('cjs', require('./dep.js')(2));",
  "import('./esm.mjs').then((ns) => {",
  "  console.log(ns.default);",
  "  new Worker(require('node:path').join(__dirname, 'worker.js')).on('message', (m) => console.log('worker', m));",
  '});',
  '',
].join('\n'));
const cacheDir = path.join(root, 'cache');
const env = { NODE_COMPILE_CACHE: cacheDir };
const expected = 'cjs 42\nesm\nworker 21\n';

const first = run([path.join(app, 'main.js')], env);
assert.equal(first.stdout, expected);
for (const file of ['main.js', 'dep.js', 'esm.mjs', 'worker.js']) {
  assert.match(first.stderr, new RegExp(`${file.replace('.', '\\.')} was not initialized, initializing`), file);
}
// The Worker takes the dep.js entry the main thread wrote.
assert.equal(count(first.stderr, /writing cache for .*success/), 4, first.stderr);
assert.equal(count(first.stderr, /dep\.js was accepted/), 1, first.stderr);
const tagged = fs.readdirSync(cacheDir);
assert.equal(tagged.length, 1, `one directory per engine and user: ${tagged}`);
assert.equal(fs.readdirSync(path.join(cacheDir, tagged[0])).length, 4);

const second = run([path.join(app, 'main.js')], env);
assert.equal(second.stdout, expected);
assert.equal(count(second.stderr, /was accepted, keeping the in-memory entry/), 5, second.stderr);
assert.doesNotMatch(second.stderr, /writing cache/);

// A changed source is a miss and its entry is replaced.
fs.writeFileSync(path.join(app, 'dep.js'), 'module.exports = (x) => x * 12;\n');
const changed = run([path.join(app, 'main.js')], env);
assert.equal(changed.stdout, 'cjs 24\nesm\nworker 12\n');
assert.match(changed.stderr, /for CommonJS \S*dep\.js\.\.\.\[[\d ]+\]\.\.\.code hash mismatch/);
assert.match(changed.stderr, /writing cache for CommonJS \S*dep\.js.*success/);
assert.match(run([path.join(app, 'main.js')], env).stderr, /dep\.js was accepted/);

// A damaged entry is a miss.
const depEntry = entryFor(changed.stderr, 'dep.js');
const bytes = fs.readFileSync(depEntry);
bytes[bytes.length - 1] ^= 0xff;
fs.writeFileSync(depEntry, bytes);
const damaged = run([path.join(app, 'main.js')], env);
assert.equal(damaged.stdout, 'cjs 24\nesm\nworker 12\n');
assert.match(damaged.stderr, /dep\.js\.\.\.\[[\d ]+\]\.\.\.cache hash mismatch/);

// An entry path that cannot be written is not an error.
fs.rmSync(depEntry);
fs.mkdirSync(depEntry);
fs.writeFileSync(path.join(depEntry, 'keep'), '');
const unwritable = run([path.join(app, 'main.js')], env);
assert.equal(unwritable.stdout, 'cjs 24\nesm\nworker 12\n');
assert.match(unwritable.stderr, /writing cache for CommonJS \S*dep\.js.*failed/);
fs.rmSync(depEntry, { recursive: true });

// NODE_DISABLE_COMPILE_CACHE wins over NODE_COMPILE_CACHE and the API.
const probe = "const m = require('node:module'); " +
  "console.log(JSON.stringify([m.getCompileCacheDir() ?? null, m.enableCompileCache(process.argv[1])]));";
const disabledDir = path.join(root, 'disabled');
const disabled = run(['-e', probe, disabledDir], { NODE_COMPILE_CACHE: disabledDir, NODE_DISABLE_COMPILE_CACHE: '1' });
assert.deepEqual(JSON.parse(disabled.stdout),
                 [null, { status: constants.compileCacheStatus.DISABLED,
                          message: 'Disabled by NODE_DISABLE_COMPILE_CACHE' }]);
assert(!fs.existsSync(disabledDir));

// A directory that cannot be created leaves the cache off.
const notDir = path.join(root, 'not-a-directory');
fs.writeFileSync(notDir, '');
const failed = run(['-e', probe, path.join(notDir, 'b')], { NODE_COMPILE_CACHE: path.join(notDir, 'a') });
const [dirAtStart, failedResult] = JSON.parse(failed.stdout);
assert.equal(dirAtStart, null);
assert.equal(failedResult.status, constants.compileCacheStatus.FAILED);
assert.match(failedResult.message, /^Cannot create cache directory: /);

// A portable cache keeps working after its tree moves.
const tree = path.join(root, 'tree');
fs.mkdirSync(tree);
fs.writeFileSync(path.join(tree, 'script.js'), "console.log('portable');\n");
const portable = { NODE_COMPILE_CACHE: '.cache', NODE_COMPILE_CACHE_PORTABLE: '1' };
assert.match(run([path.join(tree, 'script.js')], portable, tree).stderr,
             /script\.js was not initialized, initializing/);
fs.renameSync(tree, `${tree}-moved`);
const moved = run([path.join(`${tree}-moved`, 'script.js')], portable, `${tree}-moved`);
assert.equal(moved.stdout, 'portable\n');
assert.match(moved.stderr, /script\.js was accepted, keeping the in-memory entry/);

// The API in this process.
for (const invalid of [0, null, false, true, Symbol('dir')]) {
  assert.throws(() => enableCompileCache(invalid), { code: 'ERR_INVALID_ARG_TYPE' });
}
assert.equal(getCompileCacheDir(), undefined);
const apiDir = path.join(root, 'api');
assert.deepEqual(enableCompileCache(apiDir), { status: constants.compileCacheStatus.ENABLED, directory: apiDir });
assert.deepEqual(enableCompileCache(path.join(root, 'other')),
                 { status: constants.compileCacheStatus.ALREADY_ENABLED, directory: apiDir });
assert.equal(getCompileCacheDir(), apiDir);

fs.rmSync(root, { recursive: true, force: true });
console.log('compile-cache: ok');
