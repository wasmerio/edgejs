# vinext: rolldown's WASI binding on QuickJS WASIX

| | | Remarks |
| --- | --- | --- |
| **Status** | ▶️ | Edge side ported to `next`. Runtime fixes are on unmerged engine and wasmer-next branches; `vinext build` completes with them, but exits 137. |
| **Severity** | High | `vinext build` / `vinext dev` need the runtime fixes merged and pinned in napi; the exit status is wrong while workers are alive. |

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

Two fixes were considered, both in the runtime:

1. Give the sys backend a `guest_cannot_suspend()` and register the native
   SDK's `set_thread_blocking` probe, as #171 does for the browser.
2. Make `wasmer-c-api-imports`' `wasm_func_call` and guest callbacks
   async-capable (`call_async` all the way down).

Option 1 alone is not enough. Only #171's futex waits honour the probe, and
vinext's guests also wait in other syscalls inside callbacks, such as reads on
the mounted host directory and pipes. Those still trapped.

A trap inside a guest callback also unwinds the guest's frames without running
C++ destructors. The callback's N-API handle scope then stays open, and the
next `EscapableHandleScope::Escape` aborts the process:

```text
Assertion failed: owner == this (napi/quickjs/src/internal/napi_scope.cc: escape_value: 60)
```

This assertion is a symptom of the trap, not a separate N-API bug.

### Runtime fix (2026-12-10)

The fix generalises option 1 in the engine:

- **wasmer-engine** (`sys/guest-cannot-suspend`):
  - `wasmer_engine::sys::guest_cannot_suspend()` says whether the import
    future being polled belongs to a guest entered with `Function::call`.
  - `wasmer_engine::sys::block_guests_that_cannot_suspend()` is a
    process-wide opt-in. With it, such a future blocks its thread until it is
    ready, instead of trapping with `YieldOutsideAsyncContext`. Its wakes must
    then come from other threads.
- **wasmer-next** (`native/block-guests-that-cannot-suspend`, on top of #171):
  - The native SDK opts in. Natively, tokio's workers drive I/O and timers,
    blocking work has its own pool, and each guest thread runs on its own host
    thread.

With that, `vinext build` completes: client and server environments are built,
and `dist/` is written ("Build complete").

### Exit with rolldown's worker threads

After the build, the process does not exit. rolldown's WASI threads idle in
`memory.atomic.wait32` on their shared memory, which waits in the engine's own
queue. wasmer-next documents this limitation
(`docs/architecture/execution.md#atomic-waits`): a signal, a kill or the
group's exit does not end such a wait. Edge's exit stops and joins its workers,
and the group exit waits for every thread.

The same wasmer-next branch fixes this as Linux's `kick_process` does:

- A task's `WorkFlag` carries a kick.
- wasix-exec sets the kick to an interrupt of the task's store at the first
  syscall of each task. It clears the kick when an instance switches tasks.
- The kernel queues a kick for every task a fatal signal wakes
  (`complete_signal`), and runs it once the group's state is unlocked. Waking a
  store's pending calls may poll them at once.
- The store interrupt ends the engine wait. The invocation ends with
  `HostInterrupt`, and the kernel already turns that into the pending fatal
  signal (`fault_with_cause`).

The test `exit_group_ends_a_thread_blocked_in_an_atomic_wait` in
`lib/wasix/runtime/tests/machine.rs` covers it. It fails (10 s timeout) without
the kick.

With the kick, `vinext build` writes `dist/` and the process ends on its own in
about 76 s. Without it, the process stays in rolldown's worker wait until it is
killed.

### Exit status 137 while a worker is alive

`process.exit(n)` with a `worker_threads` Worker alive ends with 137
(128 + SIGKILL) instead of `n`. `vinext build` hits this too. The cause is
pre-existing: the same runner without the kick changes also gives 137. Probes
(run under `napi_wasmer` with `--cwd /app -- /app/<file>.mjs`):

| Script | Exit |
| --- | --- |
| `process.exitCode=3` | 3 |
| `console.log("hi");process.exit(4)` | 4 |
| idle Worker (`setInterval`), then `process.exit(5)` after 500 ms | 137 |
| Worker in `Atomics.wait`, then `process.exit(5)` | 137 |

A temporary `eprintln!` in wasmer-next's v1 `thread_signal` shows the main
thread calls `thread_signal(<worker tid>, 9)`, and `proc_exit` is never
reached. The guest stack runs from QuickJS's interpreter through the
`reallyExit` binding into a function that loops over a thread list (each
entry's `pthread_t` at offset 160) and calls `pthread_kill(t, SIGKILL)`.

The adapter maps `thread_signal` to `tgkill`. On Linux, SIGKILL sent to one
thread kills the whole group, so 137 wins the group exit before Edge calls
`exit(n)`. The sender is not Edge's own source, the in-tree libuv, or the
wasixcc sysroot's libc (only `pthread_cancel.o` references `pthread_kill`,
with signal 33). The functions have no DWARF, so its source is still unknown.

Next steps:

1. Identify the sender. Build Edge with names kept (`-g` or `--profiling-funcs`)
   and map the frames from the `thread_signal` backtrace.
2. Then decide which side to fix:
   - Edge/libc: end the thread without a group-wide SIGKILL.
   - The v1 adapter: give `thread_signal(SIGKILL)` the per-thread meaning that
     WASIX v1 guests expect.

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
- With the patched engine and wasmer-next (2026-12-10), under a `napi_wasmer`
  built from napi `next` with `[patch]` entries for both:
  - rolldown `generate` exits 0.
  - The programmatic vite build exits 0.
  - `vinext build` completes and exits by itself with status 137 (see above).
  - Runtime tests:
    - The engine's `async_contract` and `async_block_cannot_suspend` pass.
    - wasix-runtime `machine` passes 26 and ignores 2, including the new
      exit_group test.
    - wasix-exec lib: 93 passed.
    - wlk-syscalls: 31 passed.
    - wlk-kernel: 1262 passed. The 12 `tests::mapped::*` failures happen on
      the unmodified base too.
