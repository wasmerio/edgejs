# vinext: rolldown's WASI binding on QuickJS WASIX

| | | Remarks |
| --- | --- | --- |
| **Status** | 🔴 | Edge side ported to `next`; blocked on the Wasmer runtime (guest re-entry that cannot suspend). |
| **Severity** | High | `vinext build` / `vinext dev` do not run on QuickJS WASIX until the runtime blocker is fixed. |

## Context

vinext (Vite 8) bundles with rolldown. On WASIX `process.arch` is `wasm32`, so
rolldown loads `@rolldown/binding-wasm32-wasi`, which needs:

- `node:wasi` (WASI preview 1 over the module's memory);
- a 1 GiB shared `WebAssembly.Memory` (`initial: 16384`, `maximum: 65536`,
  `shared: true`), posted to WASI-thread workers;
- `worker_threads` that start, post messages and terminate.

wasmerio/edgejs#140 added these on the August base. This note tracks its
re-creation on `next` (wasmer-engine main, wasmer-next, napi `next`).

## What the port needed

| Piece | Where | Notes |
| --- | --- | --- |
| `node:wasi` binding over uvwasi | `src/internal_binding/binding_wasi.cc`, `deps/uvwasi` | `deps/uvwasi` now has its `.gitmodules` entry (#140 added the gitlink only). |
| uvwasi opens on WASIX | `deps/libuv-wasix` | Zero access mode, directory retry, `st_mode` from `fd_fdstat_get`; forward-ported from libuv `fixes` (`093cde02`). |
| Shared `WebAssembly.Memory` and clone of Module/Memory | `src/webassembly/edge_wasm.cc`, `binding_messaging.cc` | Uses engine main's shared-memory C API (`wasm_memory_share`, `wasm_memory_read/write`, `wasm_memory_atomic*`). |
| External and host-backed SharedArrayBuffers | napi `quickjs/src/unofficial_napi.cc`, `napi_shared_array_buffer.cc` | Forward-ported from napi `edgejs-wasi` (`8b31127d9`). A WASIX guest cannot address a host shared memory, so its `.buffer` routes every access through callbacks. |
| Host-backed buffer hooks in QuickJS | wasmerio/quickjs `quickjs.c` | Forward-ported from quickjs `host-arraybuffer` (`dbe8272`) onto upstream's `realloc_func` ArrayBuffer API. |
| NUL characters in module source | napi `napi_util__::to_utf8`, module wrap `value_to_string` | vinext's dist holds a literal NUL in a template string; `JS_ToCString` + `std::string(str)` cut the source there ("unexpected end of string"). |
| Worker termination on WASIX | `src/internal_binding/binding_worker.cc` | #140 sent `pthread_kill(thread, SIGKILL)`; under wasmer-next that call never returns (and SIGKILL is process-directed in POSIX). The ordinary stop path terminates workers, so the port drops it, and with it #140's `lib/internal/worker.js` changes. |

## Runtime blocker

Under `napi_wasmer` (napi `next`, wasmer-next SDK, engine main):

```text
WasmError [RuntimeError]: RuntimeError: RuntimeError: async imported function yielded when not called via `Function::call_async`
    at Object.buffer (native)
    at GET_HEAP_DATA_VIEW (@emnapi/core/dist/emnapi-core.js:283:116)
    ...
```

The guest calls `wasm_func_call` (a sync import of `wasmer-c-api-imports`),
which runs rolldown with `Function::call`; rolldown calls an import that the
guest created with `wasm_func_new_with_env`, and `call_guest_wasm_callback`
re-enters the guest with `Function::call` too. A WASIX v2 syscall that has to
wait inside that callback (a lock that a rolldown worker thread holds) yields,
and the engine traps because nothing up the stack is `call_async`.

wasmerio/wasmer-next#171 solves the same problem in the browser: the kernel
parks the thread (`wlk_host::set_thread_blocking`) when
`wasmer::js::guest_cannot_suspend()` is true. The sys backend has no such
signal, and the native SDK registers no probe, so native runners trap.

The released `wasmer` CLI (7.5.0, WASIX v1, blocking syscalls) cannot be used
instead: it lacks the shared-memory imports
(`wasm_c_api_v0.wasm_memory_share: unknown import`).

Possible fixes, all in the runtime:

1. Give the sys backend a `guest_cannot_suspend()` and register the native
   SDK's `set_thread_blocking` probe, as #171 does for the browser.
2. Make `wasmer-c-api-imports`' `wasm_func_call` and guest callbacks
   async-capable (`call_async` all the way down).

## Reproduction

```sh
cd /path/to/vinext-app            # vite 8.2.0, vinext 1.0.0-beta.4
pnpm add -D @rolldown/binding-wasm32-wasi@1.2.3
napi_wasmer build-quickjs-wasix/edgejs.wasm \
  --builtin-js-dir build-quickjs-wasix/node-lib \
  --mount "$PWD/build-quickjs-wasix/icu:/usr/share/edge-icu" \
  --mount /path/to/vinext-app:/app --cwd /app \
  -- /app/node_modules/vinext/dist/cli.js build
```

Smaller: `rolldown({ input })` then `bundle.generate()` reaches the same trap.

## Verified

- `quickjs-wasm/build.sh` builds on this branch; the no-N-API-imports check passes.
- `worker_threads`: post, receive and `terminate()` (exit code 0 after natural
  exit, `terminate()` resolves) on QuickJS WASIX under `napi_wasmer`.
- Module, CJS and `vm` source with an embedded NUL compiles on native QuickJS.
- vinext gets past config loading and into rolldown's WASI module and its
  callbacks before the runtime trap.
