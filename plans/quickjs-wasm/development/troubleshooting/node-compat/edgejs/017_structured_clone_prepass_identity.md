# Structured-clone pre-pass cycles and shared identity

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟢 | Fixed with an identity memo in both binding walks; native V8 and QuickJS verified. |
| **Severity** | High | Any cyclic message crashes the process; shared references lose identity. |

## Reproduction

Both native CLIs on `main` (`a423511c`), independent of WebAssembly:

```sh
build-edge-quickjs-cli/edge -e "const o={a:1}; o.self=o; structuredClone(o)"   # exit 132
build-edge/edge             -e "const o={a:1}; o.self=o; structuredClone(o)"   # exit 139
build-edge/edge -e "const s={}; const c=structuredClone({a:s,b:s}); console.log(c.a===c.b)"  # false
```

Node prints `true` for the identity case and clones the cycle. The same loss
of identity happens through `MessagePort.postMessage`.

Found while testing the N-API WebAssembly message walk for the QuickJS provider
(wasmerio/napi#208, wasmerio/edgejs#197): that walk handles cycles and
identity, but Edge's own pre-pass runs before it and breaks both cases first.

## Diagnosis

`src/internal_binding/binding_messaging.cc` runs a pre-pass before
`unofficial_napi_structured_clone` so host objects (Blob, SocketAddress,
BlockList, FileHandle, KeyObject, JS transferables) become plain markers:

- `PrepareTransferableDataForStructuredClone` recurses through
  `CloneArrayEntriesForStructuredClone` and
  `CloneObjectPropertiesForStructuredClone`, building a fresh copy of every
  array and plain object.
- After the engine clone, `RestoreTransferableDataAfterStructuredClone` walks
  the result again in place and turns markers back into host objects.

Neither walk remembers what it has visited. A cycle recurses until the native
stack overflows, and an object reached twice is copied twice, so the engine
clone (which does preserve identity) sees two distinct objects.

## Fix

1. Add an identity memo for one walk, backed by a JS `Map` created through
   N-API (O(1) identity lookup, unlike the linear `FindTransformedValue`
   vectors used by the port transfer walks).
2. Prepare: look the value up first; insert the new array/object copy before
   recursing into its children, so a cycle resolves to the copy in progress.
   Also memoize host-object markers, so one host object reached twice becomes
   one marker and one restored object.
3. Restore: insert each container (restored in place) before recursing, and
   memoize marker → restored host object.
4. Keep the public helper signatures; the memo is created at the top-level call.
   No changes to Node-ported `lib/` JS.
5. Add `tests/js/structured-clone-cycles-identity.js` (registered in
   `tests/CMakeLists.txt`) covering cycles and shared identity for
   `structuredClone` and `MessagePort.postMessage`.

Implementation notes:

- `StructuredCloneMemo` (in `binding_messaging.cc`) holds a `Map` plus the
  `Map.prototype.get`/`set` functions it read at walk start. It is created per
  top-level call and lives only for that walk; all its values sit in the
  caller's handle scope. If `Map` is unusable it falls back to the existing
  linear `FindTransformedValue` list, so cycles still terminate.
- Host-object marker creation and restore were folded into
  `CreateHostObjectCloneMarker` / `RestoreHostObjectFromCloneMarker` so the
  walks memoize "value became something else" in one place.
- A JS transferable's own `[kClone]()` data is still prepared and restored with
  a fresh memo, since it is a separate graph produced by that hook.

Remaining caveat: the pre-pass only copies arrays and plain objects. An object
reachable both through a copied container and through a container the pre-pass
leaves to the engine (a `Map`, `Set`, or class instance) is still two objects
after the clone. That needs a pre-pass that only copies when a subtree holds a
host object; not needed for the reported cases.

## Verification

- Repro commands above: QuickJS and V8 now print `true` for both the cycle
  (`c.self === c`) and shared identity, matching Node.
- New CTest `edge.structured_clone_cycles_identity`
  (`tests/js/structured-clone-cycles-identity.js`): object/array/mutual cycles,
  shared object/array identity, a cycle next to a shared `Blob` (one restored
  Blob), through `structuredClone` and `MessagePort.postMessage`, and a cyclic
  message carrying a transferred port. Passes on Node 24, the patched V8 CLI and
  the patched QuickJS CLI; the unpatched QuickJS CLI exits 132.
- QuickJS CTest set: 9/10 pass; `edge.child_exit_signal` is the known QuickJS
  Wasmer signal issue (016). `edge.napi_fatal_exception` needs the
  `edge_test_napi_addon` target built first (`make build-edge-quickjs-cli`
  builds only `edge` and `edgeenv`).
- V8 CTest (`ctest -R '^edge\.'`, 1484 tests): 4 failures, none in messaging.
  `SerdesPassesRawNodeV8SerdesScript` and
  `RawExpandedChildProcess_test_child_process_ipc_next_tick` fail the same way
  with the unpatched binary; the two `Test0RuntimePhase01.*IsIsolatedPerEnv`
  bus errors are in the timers/task-queue host bindings, which do not touch
  this code.
- 67 Node `test/parallel` tests (structuredClone, v8-serdes, MessageChannel/
  MessagePort, BroadcastChannel, worker messaging, Blob, BlockList,
  SocketAddress, KeyObject/FileHandle transfer, webstreams transfer,
  histograms), run directly against patched and unpatched binaries built from
  the same tree: identical pass/fail on both engines (V8 13 failing, QuickJS 23
  failing, all pre-existing, e.g. `test-structuredClone-global.js` on
  ReadableStream transfer).
- Timing (one `structuredClone` of N `{id,name,tags,meta}` records / 3000
  small clones): within noise of the unpatched binaries on both engines
  (QuickJS N=4000: 1530 ms before, 1137 ms after; V8: 406 ms before, 391 ms
  after). Both builds grow superlinearly with N, before and after this change.
- WASIX build not rerun; the change is engine-neutral binding code.
