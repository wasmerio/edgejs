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
