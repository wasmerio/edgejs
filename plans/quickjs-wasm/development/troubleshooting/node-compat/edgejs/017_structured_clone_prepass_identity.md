# Structured-clone pre-pass cycles and shared identity

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟠 | Native V8 and QuickJS verified for the cases below. Mixed container graphs still have limitations. |
| **Severity** | High | Cycles could crash the process. Shared references could turn into separate copies. |

## Reproduction

On main at `a423511c`, the first command exits with signal 4 on QuickJS and
signal 11 on V8. The second prints `false`. Node prints `true` for both.

```sh
edge -e 'const o = {}; o.self = o; const c = structuredClone(o); console.log(c.self === c)'
edge -e 'const s = {}; const c = structuredClone({ a: s, b: s }); console.log(c.a === c.b)'
```

This also affects `MessagePort.postMessage`. The issue surfaced while testing
wasmerio/napi#208 and wasmerio/edgejs#197 and reproduces without WebAssembly.

## Design

In `src/internal_binding/binding_messaging.cc`, the preparation walk replaces
host objects with markers before the engine clones the graph. The restore
walk converts markers back into host objects. Each walk needs its own map
from source to result.

- Record the result before following children. Preparation registers the new
  array, object or JS marker. Restoration registers the in-place container or
  the new JS receiver before processing the marker data.
- Keep JS clone hook data in the same walk. For example, a `DOMException` can
  refer to itself and to a shared `Blob` through its writable `stack`.
- Use the per-context `primordials.SafeMap` so replacing global `Map` cannot
  change lookup results. Report map failures and preserve pending exceptions.
- Skip both transfer transformations when the normalized transfer list is
  empty. They copy containers, omit numeric object keys and split references
  shared with clone hooks before the preparation walk gets to see them.

## Remaining scope

The preparation walk copies arrays and plain objects. It delegates `Map`,
`Set` and class instances to the engine. An object reached through both kinds
of container can still be duplicated. Nonempty transfer lists also retain
the earlier copy passes, which can split plain objects shared with hook data
and omit numeric keys. Very deep nesting still uses the native stack.

## Verification

Run `ctest --test-dir build-edge -R '^edge\.structured_clone_cycles_identity$'`
and the same command with `build-edge-quickjs-cli`. The underlying script is
`tests/js/structured-clone-cycles-identity.js`. It checks cycles, sharing,
distinct objects, host hooks, replacement of global `Map`, and a transferred
port that can send a message. The graph and transfer cases exercise both
`structuredClone` and `MessagePort.postMessage`.

The expanded script passed directly on Node 24 and 26 and on native V8 and
QuickJS. A comparison of 32 Node tests per engine against `b261c4d4` had
identical outcomes (24 passed on V8 and 22 on QuickJS). The full suites
and WASIX were not rerun for this revision.
