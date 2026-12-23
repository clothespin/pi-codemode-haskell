# Changelog

## [Unreleased]

## [0.5.1] - 2026-12-22

### Script output

- `print`, `putStrLn` and `putStr` no longer fail the script. Anything a script writes to stdout is returned as output, in order with its `emit`s, instead of failing with `Invalid Haskell protocol frame` (or, for a bare number such as `print 42`, the misleading `Expected a JSON object in Haskell protocol`). Output counts toward the 64 KiB limit, so a runaway `mapM_ print [1..]` stops with `Haskell output exceeds 64 KiB`. Printed text arrives exactly as written: bridge calls between writes do not break it up, so `putStr "a" >> callTool … >> putStrLn "b"` prints the line `ab`, and blank lines and a missing final newline are kept. Only `emit` starts a new line, as it always has (#8).
- The host now recognizes the bridge's protocol messages by their exact shape (`emit`, `call`, `batch`, `list`, `describe` with exactly their keys) and treats every other stdout line as script output. The bridge and its precompiled copies are unchanged, so the fallback runtime and prepared Windows runtimes keep working as they are. A printed line that is exactly one of those messages is still read as one.

## [0.5.0] - 2026-12-22

First npm release since 0.2.0. Version 0.4.0 was never published, so its changes (below) ship here too.

### Install

- Fixed `npm install` / `pi install npm:@clothespin/pi-codemode-haskell` failing on current Node (reported and reproduced on Node 26.15.1) with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`: Node refuses to strip TypeScript types for files under `node_modules`, and the `postinstall` script imported `src/runtime.ts` that way. The script now loads the runtime modules through a local `node:module` load hook, imports them only on Linux, and runs as plain `node src/install.mjs`. Any setup failure, including a Node too old for the hook, only prints "Haskell setup will retry on first use" instead of failing the install. Thanks to @khaosoi for the report (#6) and fix (#7).

### Bridge and prompts

- `Pi.Codemode` now re-exports the aeson JSON-reading surface scripts need (`(.:)`, `(.:?)`, `Result`, `parseJSON`, `withObject`) and adds `getField` and `objectKeys` for lens-free access to `callTool` results, after Roam test sessions burned repeated attempts guessing `Data.Aeson.Lens` and HashMap-style `KeyMap`.
- Prompt rules now state that tool results are aeson Values to read with `(.:)`, `getField`, or `objectKeys`, and that aeson-lens is not available.
- Every script is prefixed with a prelude: language extensions (`LambdaCase`, `TupleSections`, `BlockArguments`, `ScopedTypeVariables`, `MultiWayIf`, alongside `OverloadedStrings` and `ExtendedDefaultRules`) and common imports (`Pi.Codemode`, `Data.Aeson`, `Data.Aeson.Types`, `Data.Text`/`T`, `Data.Vector`/`V`, `Data.Aeson.KeyMap`/`KM`, `Data.Aeson.Key` (`Key`, `fromText`, `toText`, `fromString`), `Data.Map`/`Map`, `Data.Foldable`, `Control.Monad`, `Data.Maybe`, `Data.List`, `Data.Char`, `Data.Either`, `Data.Function`, `Text.Printf`), so scripts compile without guessing imports. A leading user module header, pragmas, or comments stay ahead of the prelude's imports, and diagnostics still report the user's own line numbers (as `script.hs:N:C`, without a source excerpt: naming the physical `Main.hs` would make GHC quote prelude lines at the user's line numbers).
- Rebuilt the Linux fallback runtime as `runtime-9.0.2-3` so its precompiled `Pi.Codemode` package includes the new `getField`/`objectKeys` exports and aeson re-exports.
- Every `code` parameter description now shows the canonical script shape (`main :: IO ()` / one `callTool` + `emitJson`) and summarizes the prelude's imports and extensions. Tool descriptions also note that `Text` is not `String` (use `T.length`/`T.lines`/`T.null`/`T.unpack`) and that `KM.lookup` takes a `Key` (`fromText`).
- Roam alias mode replaces the built-in JavaScript codemode section instead of prepending to it: the section now states that scripts call tools only via `callTool`/`tryTool`/`concurrentlyTools` (no `tools.*`, no `api(...)`), shows the script shape, and lists the callable tool names, dropping the JavaScript API docs that contradicted the Haskell tool.

## [0.4.0] - 2026-12-22

### Pi 1.11 and Pi Roam

- Works with Pi 1.11.0, including `directCallError` hints that point script-only tool calls at `callTool` when the model tries to call them directly.
- Pi Roam plugin (`clothespin.haskell`): in additional mode (default), registers `codemode_haskell` as a direct tool beside Roam's JavaScript `codemode`; with `commitToTheBit`, replaces Roam's `codemode` tool and prompt section with the Haskell runner. The plugin reads `commitToTheBit` and `promptLanguage` from Pi's global settings when a session worker starts.
- In Roam, `codemode_haskell` remains available when Roam code mode is off, while alias mode stays dormant with no `codemode` tool or section.
- Roam scripts bridge to the session's callable Durable tools with the same `listTools`, `describeTool`, `callTool`, `tryTool`, and `concurrentlyTools` API as Pi, including structured outputs and error diagnostics.
- Added Roam test coverage under `test-roam/` (`npm run test:roam`).
- Windows: concurrent sandboxed workers using the prepared compiler share one session-local drive mapping (preferring `X:`) instead of allocating a drive letter per worker. Each worker stages inputs and scratch in its own temporary subdirectory and holds a delete-on-close lease; the mapping is removed when the last worker exits, and the setup mutex is released once the worker's shared-drive read access is granted, so concurrent Pi and Pi Roam session workers no longer serialize or fail on a shared `X:` mapping.
- Tool results are formatted in the terminal: JSON and shown Aeson values (`Object (fromList …)`) are pretty-printed, strings containing newlines appear as real lines, and recognized code and diffs are syntax-highlighted. The model still receives the original plain text.
- New `commitToTheBit` setting: when true, the Haskell runner registers as `codemode` (replacing Pi's JavaScript `codemode`) and its prompts describe the tool as Haskell, not JavaScript. Startup automatically manages the required `-builtin:codemode` entry and reloads when needed, avoiding duplicate-registration warnings without a second manual settings edit. Turning alias mode off removes the managed entry and restores the default tools.

## [0.2.0] - 2026-12-18

First npm release. Platform support expands from Linux-only to four platforms, and the sandbox gains a warm GHCi worker.

### Platforms

- **macOS Intel:** reuses the Apple Silicon Seatbelt launcher with system GHC/Aeson; validated in CI on `macos-15-intel` and an x86-64 macOS VM.
- **Native Windows x64 (interactive):** bundled Less Privileged AppContainer (LPAC) launcher with a prepared GHC/Aeson runtime and precompiled bridge; warm worker support; validated on Windows Server 2022 Core. SSH, services, and Session 0 fail closed.
- **Windows via WSL2:** compatibility checks and setup docs; CI verifies user namespaces, seccomp, the warm worker, cancellation, and the fallback runtime on Ubuntu 24.04.
- **FreeBSD amd64 (experimental):** root-installed jail broker provides a no-network jail per call; installer and setup notes included.

### Sandbox and runtime

- Warm sandboxed GHCi worker per process on Linux, macOS, and Windows: the working directory, environment, and scratch directory reset between scripts and GHC startup is skipped on repeat calls.
- The fallback runtime (release `runtime-9.0.2-2`) ships a precompiled `Pi.Codemode` package database, so workers load the bridge without re-typechecking against Aeson.
- Concurrent tool calls per script raised from 4 to 128.
- `emit` and `emitJson` accept any `ToJSON a`, so idiomatic Aeson code needs no pragmas or extra imports.
- The Linux launcher reports which bind mount failed; WSL2 falls back to recursive binds and hides host-only submounts.

### Prompts

- Prompt language is configurable with `promptLanguage` in settings: `english` (default), `aLittleChinese`, or `veryChinese`.
- The per-turn reminder is delivered as a dedicated system-prompt section instead of a user-role message.
- Extension runtime modules load through jiti so `/reload` refreshes them cleanly.
