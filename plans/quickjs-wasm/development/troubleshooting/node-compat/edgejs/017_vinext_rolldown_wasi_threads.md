# vinext: rolldown's WASI binding on QuickJS WASIX

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟠 | `vinext build` completes and exits 0 on unpatched wasmer-engine and wasmer-next `main`. `worker.terminate()` on a blocked worker still never settles on QuickJS. |
| **Severity** | Medium | vinext works. The remaining gap needs a QuickJS change. |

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
| Shared `WebAssembly.Memory` and clone of Module/Memory | napi `lib/src/webassembly/` (moved out of Edge's `src/webassembly/edge_wasm.cc`, see [dev_016](../../../dev_016_napi_webassembly/README.md)) | Uses engine main's shared-memory C API (`wasm_memory_share`, `wasm_memory_read/write`, `wasm_memory_atomic*`). Module and shared Memory cross `postMessage` through QuickJS's serializer, as V8's do. |
| External and host-backed SharedArrayBuffers | napi `quickjs/src/internal/napi_webassembly_engine.cc`, `napi_shared_array_buffer.cc` | Forward-ported from napi `edgejs-wasi` (`8b31127d9`). A WASIX guest cannot address a host shared memory, so its `.buffer` routes every access through callbacks. Internal to napi: no `unofficial_napi.h` method. `node:wasi` reads and writes guest memory through buffer leases. |
| Host-backed buffer hooks in QuickJS | wasmerio/quickjs `quickjs.c` | Forward-ported from quickjs `host-arraybuffer` (`dbe8272`) onto upstream's `realloc_func` ArrayBuffer API. |
| NUL characters in module source | napi `napi_util__::to_utf8`, module wrap `value_to_string` | vinext's dist holds a literal NUL in a template string; `JS_ToCString` + `std::string(str)` cut the source there ("unexpected end of string"). |
| Worker termination on WASIX | `src/internal_binding/binding_worker.cc` | #140 sent `pthread_kill(thread, SIGKILL)`; under wasmer-next that call never returns (and SIGKILL is process-directed in POSIX). The ordinary stop path terminates workers, so the port drops it, and with it #140's `lib/internal/worker.js` changes. |

## Runtime blocker (fixed by wasmer-next#194)

Under `napi_wasmer`, rolldown's WASI module loaded and then trapped:

```text
WasmError [RuntimeError]: RuntimeError: RuntimeError: async imported function yielded when not called via `Function::call_async`
    at Object.buffer (native)
    at GET_HEAP_DATA_VIEW (@emnapi/core/dist/emnapi-core.js:283:116)
    ...
```

The guest calls `wasm_func_call` (a sync import of `wasmer-c-api-imports`),
which runs rolldown with `Function::call`; rolldown calls an import that the
guest created with `wasm_func_new_with_env`, and `call_guest_wasm_callback`
re-enters the guest with `Function::call` too. A WASIX syscall that has to wait
inside that callback (a lock that a rolldown worker thread holds, a file or
pipe read) used to yield, and the engine traps because nothing up the stack is
`call_async`.

The trap also unwound the guest's C++ frames without running destructors, so
the callback's N-API handle scope stayed open and the process then aborted with
`Assertion failed: owner == this (napi_scope.cc: escape_value)`. That assertion
is a symptom, not a separate N-API bug.

wasmerio/wasmer-next#194 fixes it for every syscall: a native syscall import
parks the guest's host thread until the syscall's waker fires, instead of
suspending the guest (`docs/SYNC-SYSCALLS.md` there). Edge needs no change for
it. napi's `Cargo.standalone.toml` pins a wasmer-next revision that has it.

It replaces the two branches this note used to describe, wasmerio/wasmer-engine#171
and wasmerio/wasmer-next#183. The kick that ends a thread blocked in
`memory.atomic.wait32` at `exit_group` is on wasmer-next `main` (#169).

## Process exit with blocked workers (fixed in Edge)

rolldown's WASI threads idle in `memory.atomic.wait32`. V8's
`TerminateExecution` ends such a wait, and `Atomics.wait()`. QuickJS's
termination ends neither, so Edge's exit path joined those workers forever and
the process never ended after "Build complete". Native QuickJS builds of `main`
hang the same way; V8 builds do not.

`StopWorkersForEnv` (`src/internal_binding/binding_worker.cc`) now asks every
worker to stop first. On QuickJS, if one has not stopped after 500 ms, the main
thread hard-exits with the process's exit code. Node also hard-exits the main
thread once its workers have stopped. `exit_group` ends the blocked threads.
Regression test: `tests/js/worker-exit-blocked.js`.

An earlier version of this note reported exit status 137 and could not name the
sender of the SIGKILL. The sender was #140's `pthread_kill(thread, SIGKILL)`:
that `edgejs.wasm` was older than the source that drops it. A current build
does not exit with 137.

Exit codes under `napi_wasmer` with wasmer-next 546c40f0:

| Script | Before | Now |
| --- | --- | --- |
| idle Worker (`setInterval`), then `process.exit(5)` | 5 | 5 |
| Worker in `Atomics.wait`, then `process.exit(5)` | hang | 5 |
| unref'd Worker in `Atomics.wait`, `process.exitCode = 7` | hang | 7 |
| rolldown `generate` | hang | 0 |
| `vinext build` | hang | 0 |
| `await worker.terminate()` on a Worker in `Atomics.wait` | hang | hang |

The last row is the remaining gap. It needs QuickJS's `js_atomics_wait` to wake
when the runtime is terminated; a worker blocked inside a WebAssembly wait also
needs an engine interrupt.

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

2026-12-14, on wasmer-engine `main` 05e250b4 and wasmer-next `main` 546c40f0,
with no `[patch]` entries:

- `vinext build` exits 0 in about 71 s, the same as with the earlier patched
  runner.
- `vinext start` answers `/` and `/api/hello` with 200, requested from inside
  the guest. The runner does not publish guest listeners on the host.
- napi's CI test set passes on the new pins (macOS arm64).
- Native QuickJS (WebAssembly off): the worker tests in `tests/js` pass, and
  Node's `test-worker-*` gives 110 passes, against 109 for `next`.
- `quickjs-wasm/build.sh` builds; the no-N-API-imports check passes.

Not verified: a native QuickJS build with WebAssembly on. It needs a Wasmer C
API release that has engine main's shared-memory functions, and no release up
to 7.6.0 has them.
