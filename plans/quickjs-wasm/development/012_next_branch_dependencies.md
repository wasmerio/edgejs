# `next` Branch Dependencies

| | | Remarks |
| --- | --- | --- |
| **Status** | 🟠 | `next` builds and runs on the new stack; wasmer-next is pinned to an open PR until it merges. |
| **Severity** | Medium | The engine/wasmer-next pairing must move together; wasmer-next `main` alone does not build against engine `main`. |

## Goal

The `next` branch of edgejs tracks the in-development Wasmer stack:

- `wasmer-engine` (`wasmerio/wasmer-engine`, formerly `wasmer-runtime`): `main`;
- `wasmer-next` (`wasmerio/wasmer-next`, private): `main`;
- `napi` (`wasmerio/napi`): `next`.

## How edgejs consumes them

edgejs does not name the engine or wasmer-next itself. They come in through
napi's standalone runner build (`make build-napi-wasmer-cli`, which runs
`napi/cargo-standalone.sh` with `Cargo.standalone.toml` and
`Cargo.standalone.lock`):

- `wasmer-engine` is `git = wasmerio/wasmer-runtime, branch = "main"`; the
  revision is the one `Cargo.standalone.lock` records.
- `wasmer-sdk`, `wasmer-extension` and `wasmer-c-api-imports-extension` come
  from `wasmerio/wasmer-next` at a pinned `rev`.

The C/C++ side of napi (`napi/quickjs`, `napi/v8`, `napi/include`) that edgejs
compiles is almost unchanged between napi `main` and `next`.

## State on 2026-12-10

| Dependency | Revision | Notes |
| --- | --- | --- |
| napi | `next` @ `0183f1c09` | `.gitmodules` now follows `next`. |
| wasmer-engine | `main` @ `dfbf3004` | Recorded in napi's `Cargo.standalone.lock`. |
| wasmer-next | `95b6df0a` (wasmerio/wasmer-next#171) | Not `main`; see below. |

wasmer-next `main` (`65cff131`) does not compile against engine `main`: engine
`main` made `MemoryType`'s fields and `Pages`' count private, and wasmer-next
adapts to that only in its open PR #171 ("Move the engine to main, which reads
memory and table types through accessors"). Checked with
`cargo check --release --features cli --bin napi_wasmer` and the rev moved to
`65cff131`: `wasix-exec` fails with E0423/E0616 on `Pages(..)`,
`MemoryType::minimum` and `MemoryType::maximum`. napi `next` itself already
uses the accessors (wasmerio/napi#207), so it cannot go back to an older engine
either.

**Next step:** once wasmer-next#171 merges, move napi `next`'s
`Cargo.standalone.toml` pin to wasmer-next `main` and bump the napi submodule
here.

## CI

wasmer-next is private, so the job that runs `make build-napi-wasmer-cli`
uses `.github/actions/setup-wasmer-sources` (copied from napi) with the
`CROSS_DEPENDENCY_GITHUB_APP_CLIENT_ID` / `CROSS_DEPENDENCY_GITHUB_APP_PRIVATE_KEY`
org secrets. wasmerio/edgejs must be among those secrets' selected
repositories. `test-and-build.yml` also runs on pushes to `next`.

## Verification

- `make build-napi-wasmer-cli` (napi `next` pins) builds.
- `quickjs-wasm/build.sh` builds `build-quickjs-wasix/edgejs.wasm`.
- Under `build-wasix-napi/target/release/napi_wasmer`: `--version`, an ICU
  `Intl.NumberFormat` call, WebAssembly instantiation, and an HTTP
  server/fetch round trip all work.

## Node test lane under the new runner

`make test-wasix-quickjs-only` with `WASIX_RUNNER_KIND=napi` and
`WASIX_RUNNER_BIN=build-wasix-napi/target/release/napi_wasmer` (2026-12-10):

- First run: 58 failures. Most were `spawn /workspace/build-quickjs-wasix/edgejs.wasm EACCES`:
  wasmer-next's sandbox only executes files whose mode allows it, and the
  build left `edgejs.wasm` at `0644`. `quickjs-wasm/build.sh` and
  `wasix/build-wasix.sh` now `chmod +x` `edge.wasm` and `edgejs.wasm`.
- After that: 1653 passed, 7 failed. The same `edgejs.wasm` under the released
  `wasmer` CLI (7.5.0, the CI lane) has 1 failure
  (`test-tls-ip-servername-deprecation`). The 7 are runner gaps, not Edge
  regressions:
  - `test-buffer-constructor-node-modules{,-paths}`: a child's stderr is empty.
  - `test-http-debug`, `test-http2-debug`: `NODE_DEBUG` does not reach the child.
  - `test-http-max-header-size`: `--max-http-header-size` does not reach the child.
  - `test-tty-stdout-resize`: the TTY size does not change.
  - `test-x509-escaping`: `call stack exhausted`; the wasmer lane passes
    `--stack-size 4194304`, and the napi runner has no such option.
