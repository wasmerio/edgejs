# NAPI-owned WebAssembly for engines without it

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟢 | Implemented; vinext build/start and the WebAssembly smoke test pass under WASIX. |
| **Owner repos** | napi, edgejs | napi `edgejs-wasi-next` (wasmerio/napi#208), edgejs `node-wasi-next` (wasmerio/edgejs#197). |

## Request

Review on wasmerio/napi#208: Edge.js should not need new N-API methods.
V8 owns `WebAssembly` itself, so the QuickJS side should work the same way.
Move WebAssembly into NAPI, in a form that is not tied to QuickJS.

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

1. `napi/lib/src/webassembly/`: the WebAssembly JS API over the Wasmer C API,
   written against N-API only. Any engine without WebAssembly builds it with
   `NAPI_WEBASSEMBLY=ON`.
2. `napi_webassembly_engine.h`: the few things N-API cannot express, which
   each engine implements internally:
   - a SharedArrayBuffer over engine storage, directly addressable or reached
     through read/write/atomic/wait/notify callbacks, released once no view
     in any env holds it;
   - per-env state that the env destroys at teardown;
   - for message serialization, the engine calls the module's
     `serialize_object` / `deserialize_object` for objects it cannot clone.
3. QuickJS implements the engine interface and installs `WebAssembly` in every
   env it creates. The fork gets a host-object hook in `JS_WriteObject2` /
   `JS_ReadObject2` (V8's ValueSerializer delegate does the same job), so a
   `Module` or `Memory` crosses `postMessage` without a graph walk.
4. Buffer leases (existing `unofficial_napi_acquire_buffer_lease`) copy the
   leased range in and out when the engine cannot address the bytes.
   `node:wasi` uses leases, so it needs nothing engine-specific.
5. Edge drops `src/webassembly/`, its clone markers and the host-buffer
   calls. It only sets `NAPI_WEBASSEMBLY` and passes the Wasmer C API target.

No public declaration is added to `unofficial_napi.h`; #208's six functions are removed.

## What changed

### QuickJS fork (wasmerio/quickjs#13, branch `host-arraybuffer-next`)

- `JS_SetHostObjectFunctions` plus the flags `JS_WRITE_OBJ_HOST_OBJECT` and
  `JS_READ_OBJ_HOST_OBJECT`. `JS_WriteObject2` asks the embedder about plain
  objects and objects of an unsupported class. The embedder writes a carrier
  value in their place (tag `BC_TAG_HOST_OBJECT`), and `JS_ReadObject2`
  turns the carrier back. The host object takes its own object-reference
  slot, so a graph that refers to it twice reads back one object.
- `api-test --host-objects` covers it: the flag being off, references, a
  reader without the flag, and an exception from the hook.

### napi (wasmerio/napi#208)

| File | Role |
| --- | --- |
| `lib/src/webassembly/napi_webassembly.{h,cc}` | The WebAssembly JS API (ported from Edge's `edge_wasm.cc`). Per-env state through the engine; objects tagged with `napi_type_tag_object` so a foreign wrapped object is never read as ours; `serialize_object` / `deserialize_object` for messages. |
| `lib/src/napi_engine_buffer.h`, `lib/src/napi_buffer_lease.cc` | The lease copies a range in and out when the engine says the buffer is remote. V8 answers "never remote" (`v8/src/js_native_api_v8.cc`). |
| `quickjs/src/internal/napi_webassembly_engine.{h,cc}` | QuickJS's engine functions and remote-buffer answers. `napi_webassembly_writer__` holds the carriers of one write until the message holds their buffers. Without that, the carrier SharedArrayBuffer was freed during the write, and the shared handle was finalized before the message took it (the first symptom was a worker that never got its message). |
| `quickjs/src/internal/napi_env.{h,cc}` | `set_webassembly_state`: destroyed by a cleanup hook, before the release finalizes what is alive. |
| `quickjs/src/internal/napi_serdes.cc`, `quickjs/src/unofficial_napi.cc` | Messages set the host-object flags. `unofficial_napi_structured_clone` now goes through the same serializer, so it keeps SharedArrayBuffers alive between write and read too. `CreateEnvOnAgent` installs `WebAssembly`. |
| `quickjs/CMakeLists.txt` | `NAPI_WEBASSEMBLY_C_API_TARGET`: empty (default) for none. |
| `include/unofficial_napi.h` | Back to `next`: #208's six SharedArrayBuffer and host-buffer functions and five callback types are gone. |
| `docs/webassembly.md` | The design for napi readers. |

### Edge (wasmerio/edgejs#197)

- Deleted `src/webassembly/edge_wasm.{h,cc}`, its install in `edge_runtime.cc`,
  the clone markers in `binding_messaging.cc` and the env slot
  `kEdgeEnvironmentSlotQuickJsWebAssemblyState`.
- `CMakeLists.txt` passes `edge_quickjs_wasmer_c_api` as
  `NAPI_WEBASSEMBLY_C_API_TARGET`. `cmake/EdgeWasmer.cmake` still resolves
  the Wasmer C API.
- `binding_wasi.cc` leases each guest-memory range (`EdgeBufferLease`) instead
  of calling the host-buffer methods.

## Verification (2026-12-16)

WASIX (`quickjs-wasm/build.sh`, runner `napi_wasmer` on wasmer-next 546c40f0):

| Check | Result |
| --- | --- |
| `wa.mjs`: validate, instantiate, `node:wasi` fd_write, shared Memory + wasm atomics, Module and Memory to a worker, `Atomics.wait`/`notify` across threads | pass |
| `wc.mjs`: `structuredClone` of Module and shared Memory, MessagePort | pass |
| `vinext build` | exit 0, 70 s |
| `vinext start`, fetched in the guest: `/`, `/api/hello` | 200, 200 |
| Exit probes x1, x2, x3, x4, x6, x7, rd2 | 3, 4, 5, 5, 7, 5, 0 (unchanged) |

Native and the QuickJS fork:

| Check | Result |
| --- | --- |
| QuickJS fork `api-test --host-objects`, `--lazy-data-properties`, `--is-executing-js` | pass |
| napi `make test-napi-quickjs` (WebAssembly off) | 347/347 |
| napi cargo CI set (`--lib` and 15 test targets) | all ok |
| Native QuickJS Edge (WebAssembly off) CTest | 10/10 |
| Node `test-worker-*` with native QuickJS Edge | 110 pass, the same set as before the move |

`edge.napi_fatal_exception` failed at first: the worker's `'before'` message
was lost. The lease now asks the engine about every leased buffer, and
QuickJS's `JS_IsHostArrayBuffer` threw a TypeError for anything that was not
an ArrayBuffer. That left an exception pending. The fork's
`JS_IsHostArrayBuffer` is now a query that never throws.

A native build with WebAssembly on still cannot link: no Wasmer release has
`wasm_memory_share` and the other shared-memory exports yet (pre-existing,
see 017).

## Known gaps

- `Object.prototype.toString.call(module)` is `[object Object]`, not
  `[object WebAssembly.Module]` (as before the move).
- vm contexts made by `unofficial_napi_create_realm` get no `WebAssembly`
  (as before the move: Edge only installed it on the main global).
