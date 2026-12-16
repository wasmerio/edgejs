# NAPI-owned WebAssembly for engines without it

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟢 | Implemented; vinext build/start and the WebAssembly smoke test pass under WASIX. |
| **Owner repos** | napi, edgejs | napi `edgejs-wasi-next` (wasmerio/napi#208), edgejs `node-wasi-next` (wasmerio/edgejs#197). |

## Request

Review on wasmerio/napi#208: Edge.js should not need new N-API methods.
V8 owns `WebAssembly` itself, so the QuickJS side should work the same way.
Move WebAssembly into NAPI, in a form that is not tied to QuickJS.

Follow-up (same day): napi `main` gained an optional Temporal extension
(`extensions/temporal`, `include/napi_temporal.h`), which a host enables with
`#include "napi_temporal.h"` and `napi_temporal_install(env)`. The user asked
to rebase #208 (napi `main` was merged into `next` first, as `cac00f3c7`) and
to make WebAssembly an extension enabled the same way.

## Why #208 had new methods

`src/webassembly/edge_wasm.cc` gave QuickJS builds of Edge a `WebAssembly`
global over the Wasmer C API. Its `Memory.buffer` must be a SharedArrayBuffer
over storage the Wasmer engine owns, and N-API cannot make one:

- natively, a SharedArrayBuffer over an external pointer;
- in a WASIX guest, one whose bytes live in the host, so every access goes
  through callbacks (the hooks in wasmerio/quickjs#13).

Edge also sent `Module` and shared `Memory` to workers as marker objects that
carried an external SharedArrayBuffer, and `node:wasi` read host-backed
buffers through dedicated calls.

## Design

1. `napi/extensions/webassembly/`: the WebAssembly JS API over the Wasmer C
   API, written against N-API, built as its own archive (`napi_webassembly`)
   with `NAPI_BUILD_WEBASSEMBLY=ON` and `NAPI_WEBASSEMBLY_C_API_TARGET`. The
   public header `include/napi_webassembly.h` has `napi_webassembly_install`
   and `napi_webassembly_create`, like Temporal's. Install leaves a realm
   with a defined `WebAssembly` (V8's) untouched.
2. `lib/src/napi_webassembly_engine.h` (internal): the few things N-API
   cannot express, which each provider implements (V8 defines them to
   fail):
   - a SharedArrayBuffer over engine storage, directly addressable or reached
     through read/write/atomic/wait/notify callbacks, released once no view
     in any env holds it;
   - per-env state that the env destroys at teardown;
   - for message serialization, the extension hands the provider
     `message_hooks` with its state, so the provider never calls the
     extension directly and links without it.
3. QuickJS implements the engine interface. The host installs `WebAssembly`
   in each env. QuickJS's serializer has no delegate like V8's
   ValueSerializer, so napi carries a `Module` or `Memory` in a message by
   walking it around the serializer (see "Messages" below). The fork is not
   changed for this.
4. Buffer leases (existing `unofficial_napi_acquire_buffer_lease`) copy the
   leased range in and out when the engine cannot address the bytes.
   `node:wasi` uses leases, so it needs nothing engine-specific.
5. Edge drops `src/webassembly/`, its clone markers and the host-buffer
   calls. It builds the extension over its Wasmer C API target and calls
   `napi_webassembly_install(env)` where it used to install its own.

Nothing is added to `unofficial_napi.h`; #208's six functions are removed.
The only new public header is the extension's.

## What changed

### QuickJS fork (wasmerio/quickjs#13, branch `host-arraybuffer-next`)

Only the host-backed SharedArrayBuffers, which napi cannot do from outside
the engine: typed arrays, DataViews and `Atomics` read the buffer's data
pointer directly, and a WASIX guest cannot address a shared memory that
lives in the host. `JS_IsHostArrayBuffer` is now a query that never throws.

A first version also added host objects to the serializer
(`JS_SetHostObjectFunctions`, `BC_TAG_HOST_OBJECT`, `api-test
--host-objects`). The user asked to keep QuickJS changes to a minimum, so
that moved into napi as the message walk, and a later commit on the branch
removes it from the fork.

### Messages

`quickjs/src/internal/napi_webassembly_message.{h,cc}`
(`napi_webassembly_message__`) runs only in an env that has made a Module or
a shared Memory (`has_serializable_objects`).

- **Write:** it walks the message, reading what the serializer would: array
  elements, a plain object's enumerable own data properties (an accessor is
  the serializer's TypeError), and Map and Set entries. If the message
  reaches a WebAssembly object (`is_serializable_object`, no side effects),
  it copies every array, plain object, Map and Set, with each WebAssembly
  object replaced by an empty placeholder. It then writes the envelope
  `[copy, placeholders, carriers]` and sets the payload's `webassembly`
  flag. `JS_WRITE_OBJ_REFERENCE` keeps the placeholders' identity, and the
  envelope holds the carrier SharedArrayBuffers until the payload has
  dup'ed them.
- **Read:** it rebuilds each object from its carrier and replaces its
  placeholder in the freshly read message, in place. A Map or Set with a
  replaced entry is cleared and refilled so its order is kept.
- A message with no WebAssembly object is written as before. The walk is
  iterative, so it handles deep messages and cycles.

### napi (wasmerio/napi#208)

| File | Role |
| --- | --- |
| `extensions/webassembly/src/napi_webassembly.cc`, `extensions/webassembly/CMakeLists.txt`, `extensions/CMakeLists.txt` | The extension (ported from Edge's `edge_wasm.cc`): one namespace per env, made on first use; objects tagged with `napi_type_tag_object` so a foreign wrapped object is never read as ours; message hooks. `NAPI_BUILD_WEBASSEMBLY` (off by default) and `NAPI_WEBASSEMBLY_C_API_TARGET`. |
| `include/napi_webassembly.h` | `napi_webassembly_create`, `napi_webassembly_install`. |
| `lib/src/napi_webassembly_engine.h` | The internal provider interface: shared and remote SharedArrayBuffers, state, `message_hooks`. V8 stubs in `v8/src/js_native_api_v8.cc`. |
| `lib/src/napi_engine_buffer.h`, `lib/src/napi_buffer_lease.cc` | The lease copies a range in and out when the engine says the buffer is remote. V8 answers "never remote" (`v8/src/js_native_api_v8.cc`). |
| `quickjs/src/internal/napi_webassembly_engine.cc` | QuickJS's engine functions and remote-buffer answers. |
| `quickjs/src/internal/napi_webassembly_message.{h,cc}` | The message walk (see "Messages"). The envelope holds the carriers until the payload holds their buffers. Without that, a carrier SharedArrayBuffer was freed during the write, and its shared handle was finalized before the message took it (the first symptom was a worker that never got its message). |
| `quickjs/src/internal/napi_env.{h,cc}` | `set_webassembly_state`: destroyed by a cleanup hook, before the release finalizes what is alive; keeps the message hooks. |
| `quickjs/src/internal/napi_serdes.cc`, `quickjs/src/unofficial_napi.cc` | Messages are wrapped and unwrapped by the message walk. `unofficial_napi_structured_clone` now goes through the same serializer, so it keeps SharedArrayBuffers alive between write and read too. The provider no longer installs anything itself. |
| `include/unofficial_napi.h` | Back to `next`: #208's six SharedArrayBuffer and host-buffer functions and five callback types are gone. |
| `docs/webassembly.md` | Enabling the extension and its design, in the shape of `docs/temporal.md`. |
| `tests/src/c_headers_check.c` | Includes `napi_webassembly.h`. |

### Edge (wasmerio/edgejs#197)

- Deleted `src/webassembly/edge_wasm.{h,cc}`, the clone markers in
  `binding_messaging.cc` and the env slot
  `kEdgeEnvironmentSlotQuickJsWebAssemblyState`.
- `src/edge_runtime.cc` calls `napi_webassembly_install(env)` where it used
  to install its own copy (QuickJS builds with WebAssembly only).
- `CMakeLists.txt` adds `napi/extensions/webassembly` over
  `edge_quickjs_wasmer_c_api` and links `napi_webassembly` before
  `napi_quickjs`. `cmake/EdgeWasmer.cmake` still resolves the Wasmer C API.
- `binding_wasi.cc` leases each guest-memory range (`EdgeBufferLease`) instead
  of calling the host-buffer methods.

## Verification (2026-12-16)

WASIX (`quickjs-wasm/build.sh`, runner `napi_wasmer` on wasmer-next 546c40f0):

| Check | Result |
| --- | --- |
| `wa.mjs`: validate, instantiate, `node:wasi` fd_write, shared Memory + wasm atomics, Module and Memory to a worker, `Atomics.wait`/`notify` across threads | pass |
| `wc.mjs`: `structuredClone` of Module and shared Memory, MessagePort | pass |
| `globalThis.WebAssembly` after `napi_webassembly_install` | non-enumerable, `[object WebAssembly]` |
| `wd.mjs`: Module and Memory nested in arrays and objects, as a Map key and value, in a Set, as the root; one Module twice reads back as one object; the original message is untouched; a MessagePort message | pass |
| `vinext build` | exit 0, 70-76 s (165 s on the extension build, with napi's suite building at the same time) |
| `vinext start`, fetched in the guest: `/`, `/api/hello` | 200, 200 |
| Exit probes x1, x2, x3, x4, x6, x7, rd2 | 3, 4, 5, 5, 7, 5, 0 (unchanged) |

Native and the QuickJS fork:

| Check | Result |
| --- | --- |
| QuickJS fork `api-test --lazy-data-properties`, `--is-executing-js` | pass |
| napi `make test-napi-quickjs` (WebAssembly off) | 347/347; after the rebase, with `NAPI_BUILD_TEMPORAL=ON`, 357/357 |
| napi cargo CI set (`--lib` and 15 test targets) | all ok before the extension move. After it, only `cargo check --lib` (which compiles the V8 provider with the stubs) passed: the disk had too little room for the V8 test binaries. |
| Native QuickJS Edge (WebAssembly off) CTest | 10/10 |
| Node `test-worker-*` with native QuickJS Edge | 110 pass. `test-worker-dns-terminate-during-query` and `test-worker-http2-stream-terminate` are flaky: each passed 5/5 on a rerun. |

`edge.napi_fatal_exception` failed at first: the worker's `'before'` message
was lost. The lease now asks the engine about every leased buffer, and
QuickJS's `JS_IsHostArrayBuffer` threw a TypeError for anything that was not
an ArrayBuffer. That left an exception pending. The fork's
`JS_IsHostArrayBuffer` is now a query that never throws.

A native build with WebAssembly on still cannot link: no Wasmer release has
`wasm_memory_share` and the other shared-memory exports yet (pre-existing,
see 017).

## Known gaps

- Edge's clone pre-pass (`CloneObjectPropertiesForStructuredClone` in
  `binding_messaging.cc`) recurses with no record of what it has seen. A
  cyclic `structuredClone` or `postMessage` message overflows the stack, and
  a plain object reached twice arrives as two copies. It happens on the
  build from before this work too, natively and in WASIX.

- `Object.prototype.toString.call(module)` is `[object Object]`, not
  `[object WebAssembly.Module]` (as before the move).
- vm contexts made by `unofficial_napi_create_realm` get no `WebAssembly`
  (as before the move: Edge only installed it on the main global).
