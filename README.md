# Haskell codemode for Pi

Let Pi call several tools, process their results in Haskell, and return just the answer to the model. By default, `codemode_haskell` runs alongside JavaScript `codemode` without replacing it; `commitToTheBit` can alias it to `codemode` instead.

## Get started

Use Pi with `ctx.executeTool` on Linux x86-64 and ARM64 (kernel 5.9+ with unprivileged user namespaces and seccomp enabled), macOS 15+ on Apple Silicon and Intel, or an interactive Windows x64 session. The extension includes native sandbox launchers; no bubblewrap or prlimit installation is needed.

On Linux, Pi prefers `/usr/bin/ghc` with Aeson 2.x and Template Haskell. If the sandbox check fails, setup tries a verified 35–43 MB runtime download using `tar` and `xz`; the bundled runtime includes a precompiled `Pi.Codemode` package. It warns if it detects an existing compiler, including a home-only GHCup install that the sandbox cannot see. Other Linux architectures require a matching native launcher and system GHC.

On Linux, macOS, and Windows, Pi keeps one warm sandboxed GHCi worker per process; FreeBSD currently starts a fresh jail per call and reloads the user's script for each call, avoiding GHC startup on repeat calls. Between scripts the worker resets the working directory, environment, and scratch directory and reloads `Main`.

On macOS, install Xcode or the Command Line Tools (`xcode-select --install`). Use GHCup or Homebrew to install GHC and Cabal, then install Aeson 2.x for that compiler. With Homebrew, run

```sh
brew install ghc cabal-install
cabal update
cabal install --lib aeson --constraint='aeson >= 2 && < 3'
```

On first use, Pi looks for GHC on `PATH`, then in `~/.ghcup/bin` and the standard Homebrew and system locations. It checks the matching Cabal package database and runs a sandboxed Template Haskell test. If the check fails, fix the installation and retry. macOS requires a local GHC installation.

Linux setup runs at installation or on first use if install scripts were skipped. The fallback stays in `$XDG_CACHE_HOME/pi-codemode-haskell` (default `~/.cache/pi-codemode-haskell`). Each fallback invocation checks system GHC again. A script error never triggers a download or a second execution.

Install from npm or GitHub and restart Pi:

```sh
pi install npm:@clothespin/pi-codemode-haskell
```

Or from GitHub:

```sh
pi install git:github.com/clothespin/pi-codemode-haskell
```

Or try it for one session from a local checkout:

```sh
pi -e ./src/extension.ts --tools +codemode_haskell
```

For a permanent install, run `pi install "$PWD"` here and restart Pi. The extension supplies its own prompt guidance.

> Use codemode_haskell to read README.md and package.json concurrently and show only the first line of each.

Set the prompt language in `~/.pi/agent/settings.json` or the trusted project `.pi/settings.json`:

```json
{"promptLanguage":"english"}
```

Choices: `english` (English startup + English turn reminder; default), `aLittleChinese` (English startup + Simplified Chinese turn reminder), or `veryChinese` (Simplified Chinese for both). The setting is read when the extension loads; restart or reload Pi after changing it.

Set `commitToTheBit` in the same settings files to register the extension under the name `codemode`:

```json
{"commitToTheBit":true}
```

At startup, the extension automatically manages Pi's `-builtin:codemode` setting in the appropriate global or trusted project settings file. It preserves other extension entries and reloads when the built-in extension set needs to change, so no second settings edit is required. When true, the tool replaces Pi's JavaScript `codemode` and its prompts and reminders describe `codemode` as sandboxed Haskell, not JavaScript. For a one-session run in this mode, use `--tools +codemode`:

```sh
pi -e ./src/extension.ts --tools +codemode
```

When unset or `false` (default), the tool is named `codemode_haskell` and JavaScript `codemode` stays available alongside it. Turning alias mode off also removes the managed disable entry and restores the JavaScript tool. The extension tracks its own entries with an internal marker, so an unmarked manual `-builtin:codemode` entry is left alone in default mode. Restart or reload Pi after changing the setting.

The terminal shows a highlighted source preview. Expand the tool row to see the full script.

## Pi Roam

Pi Roam 1.11.0 and newer can load this repository as the plugin `clothespin.haskell`. Install GHC and Aeson as described above for your platform, then add the plugin source:

```sh
pi-roam plugin install npm:@clothespin/pi-codemode-haskell
# or from a local checkout:
pi-roam plugin install "$PWD"
```

You can also add the npm package, git URL, or local folder with **Add plugin** on Pi Roam's Plugins page. Apply changes (or reload/restart the Pi) after installing or changing the plugin or its settings.

In Roam, the plugin follows the same `commitToTheBit` setting in Pi's global settings file, `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`):

- **Additional mode (default):** the model gets the direct `codemode_haskell` tool beside Roam's JavaScript `codemode`, with a reminder section. Scripts call the session's callable tools through the Haskell bridge (`callTool`, `tryTool`, `listTools`, `describeTool`, `concurrentlyTools`). It keeps working when Roam's code mode is switched off.
- **Alias mode (`{"commitToTheBit": true}`):** Roam's `codemode` tool and prompt section are wrapped in place to run sandboxed Haskell instead of JavaScript, and direct-call hints point at `callTool`. When Roam's code mode is off, the alias is dormant: no `codemode` tool or section is shown. Roam handles the alias itself, so the `-builtin:codemode` entry that Pi's extension manages is not needed here.

`promptLanguage` works in both modes. Roam reads `commitToTheBit` and `promptLanguage` from the global Pi settings when a session worker starts, so apply/reload or restart the session after changing them. The plugin uses the same sandboxed GHC/Aeson runtimes and native launchers as the Pi extension.

Roam's UI is only its front end: its server and per-session workers run natively on the same machine, so the plugin has the same per-platform runtime requirements as the Pi extension. Linux and macOS need only the setup above, and a macOS app started from Finder still finds Homebrew, GHCup, and system GHC in their standard locations. On FreeBSD the plugin uses the installed jail broker if Pi Roam is run there. On Windows, set `PI_HASKELL_WINDOWS_RUNTIME` in the environment of the `pi-roam` server before it starts (session workers inherit the server's environment), then restart the server. Each warm worker gets its own sandboxed GHCi process and private temporary input/scratch subdirectory, while concurrent workers using the same prepared compiler share one session-local drive mapping (preferring `X:`) that is removed when the last of them exits. Concurrent Roam sessions and Pi processes can therefore run Haskell side by side without consuming extra drive letters.

To run this package's tests, use `bun test` for the Pi extension and `npm run test:roam` for the Pi Roam plugin tests.

### Windows with WSL2 (preview)

From PowerShell, install or update WSL, then confirm your distro shows `VERSION 2` with `wsl --list --verbose`.

```powershell
wsl --install -d Ubuntu-24.04
wsl --update
wsl --list --verbose
```

Open the distro and run the Linux versions of Pi and its runtime inside WSL as a regular user. Keep Pi, the extension, and its compiler cache on the distro’s Linux filesystem, such as under `~`. Install `tar` and `xz-utils` for the verified fallback, or use the distro’s `ghc` and `libghc-aeson-dev` packages for system GHC. Then run the `pi install` command above from the Linux shell.

WSL2 needs a Linux kernel 5.9 or newer with unprivileged user namespaces and seccomp filtering enabled. Run `unshare --user --map-root-user true` from the distro to check the user namespace requirement. If it fails, check `wsl --list --verbose` and update WSL. With a custom kernel, check `CONFIG_USER_NS`, `CONFIG_SECCOMP`, `CONFIG_SECCOMP_FILTER`, and the distro’s user namespace policy. The launcher checks the remaining sandbox features when Pi first runs Haskell.

### FreeBSD setup (experimental)

FreeBSD 14.5 amd64 uses a root-installed jail broker. Install GHC and Cabal with Aeson 2.x built for that GHC, then install the broker once as root:

```sh
sudo sh scripts/install-freebsd-broker.sh /path/to/cabal/store/ghc-9.12.4-inplace
```

The installer creates the dedicated `pi-codemode` account, copies the Aeson package store and runtime template root-owned under `/var/lib/pi-codemode`, installs the setuid-root broker, and loads `nullfs`. Pi then runs each script in a no-network jail with a private scratch directory. Re-run the installer as root after upgrading the Aeson store or the broker source. See [test/freebsd-broker.md](test/freebsd-broker.md) for details.

### Windows setup

Run Pi from an interactive desktop as a standard user. Windows Server 2022 Core x64 is the local test target; SSH, services, Session 0, and Windows ARM64 are not supported. The extension refuses to run if the sandbox check fails.

1. Extract a **dedicated copy** of the [GHC Windows x64 bindist](https://www.haskell.org/ghc/download_ghc_9_10_3.html) into a directory you own. Do not use a shared or system compiler installation, or a directory with junctions. Install Cabal separately. GHC 9.10.3 with Aeson 2.2.3.0 is the tested combination.
2. From a checkout, build the private Cabal store and point Pi at it:

   ```powershell
   .\scripts\prepare-windows-runtime.ps1 -Bindist C:\path\to\ghc-9.10.3
   $env:PI_HASKELL_WINDOWS_RUNTIME = 'C:\path\to\ghc-9.10.3'
   pi -e ./src/extension.ts --tools +codemode_haskell
   ```

   Preparation builds Aeson and the precompiled `Pi.Codemode` package once. Pi checks the prepared compiler inside the sandbox before the first script. There is no automatic Windows compiler download. Keep the prepared directory separate from your project: the launcher grants its sandbox read/execute access to that directory and maps it to a shared drive letter (preferring `X:`) only in your logon session while any sandboxed worker using it is running. Each worker stages its source and scratch in its own temporary subdirectory. For Pi Roam, set `PI_HASKELL_WINDOWS_RUNTIME` before starting or restarting `pi-roam` so its session workers inherit it.

## Why Haskell? Stop at the first match

Suppose Pi needs to find the output limit in this checkout. It knows three places to look, but only needs one answer. **Building a list of Haskell actions doesn't run them.** The model can describe all three reads, then choose how to run them.

```haskell
{-# LANGUAGE OverloadedStrings #-}
import Control.Monad (msum)
import Control.Monad.Trans.Maybe (MaybeT(..))
import Data.Aeson
import Data.List (find)
import qualified Data.Text as T
import Pi.Codemode

probe :: T.Text -> MaybeT IO T.Text
probe path = MaybeT $ do
  emit ("Reading " <> path)
  String src <- callTool "read" (object ["path" .= path])
  pure $ find ("const MAX_OUTPUT =" `T.isPrefixOf`) (T.lines src)

main :: IO ()
main = do
  let files = ["src/extension.ts", "src/sandbox.ts", "test/codemode.test.ts"]
  match <- runMaybeT $ msum (map probe files)
  emit (maybe "Not found" ("Found: " <>) match)
```

```text
Reading src/extension.ts
Reading src/sandbox.ts
Found: const MAX_OUTPUT = 64 << 10;
```

`map probe files` describes the reads. With `MaybeT IO`, `msum` tries them in order: `Nothing` means try the next file; `Just` means stop. The third read **never starts**. A `callTool` error still stops the script; use `tryTool` if you want to handle errors separately.

In JavaScript, `files.map(probe)` calls every async `probe` immediately. A `for…of` loop with `await` and `break` gives the same early exit. Haskell lets you reuse the same `msum` strategy even when each alternative is a different workflow, like checking a local index before querying a remote service.

## When you need every result

Every script is prefixed with a prelude: the language extensions `OverloadedStrings`, `ExtendedDefaultRules`, `LambdaCase`, `TupleSections`, `BlockArguments`, `ScopedTypeVariables` and `MultiWayIf`, and imports of `Pi.Codemode`, `Data.Aeson` (plus `Data.Aeson.Types`), `Data.Text` (as `T`), `Data.Vector` (as `V`), `Data.Aeson.KeyMap` (as `KM`), `Data.Aeson.Key` (`Key`, `fromText`, `toText`), `Data.Map` (as `Map`), `Data.Foldable` (`toList`), `Control.Monad` (`forM`, `forM_`, `when`, `unless`, `void`), `Data.Maybe`, `Data.List`, `Data.Char`, `Data.Either`, `Data.Function` (`on`) and `Text.Printf`. Extra imports are fine, and a leading module header or pragma stays ahead of the prelude's imports. Diagnostics name the virtual `script.hs` at the user's own line and column.

The `code` field takes plain Haskell source, without Markdown fences:

```haskell
{-# LANGUAGE OverloadedStrings #-}
import Data.Aeson
import qualified Data.Text as T
import Pi.Codemode

main :: IO ()
main = do
  let readPath p = ToolCall "read" (object ["path" .= (p :: String)])
  results <- concurrentlyTools (map readPath ["README.md", "package.json"])
  let firstLine (String s) = emit (T.takeWhile (/= '\n') s)
      firstLine other      = emitJson other
  mapM_ (either emit firstLine) results
```

- Discover tools with `listTools` and `describeTool name`. Keep the tools you need active. Neither codemode runner can be nested.
- Use `callTool name args` in `do` order for dependent steps. It returns an Aeson `Value` (structured data or text). Use `tryTool` to handle failures as `Left` instead of stopping.
- `concurrentlyTools` runs up to 128 independent calls at once and returns `Either Text Value` results in input order. Pi allows at most 128 tool/discovery requests per script, so batches above that size are rejected before dispatch. Don't share the bridge across Haskell threads.
- Use `emit` for text and `emitJson` for JSON. Plain `print`, `putStrLn` and `putStr` work too: their output is returned exactly as written, in order with the `emit`s (each `emit` starts its own line). Standard input belongs to the bridge, and a printed line that is exactly one of the bridge's own protocol messages is treated as one. Use stderr for diagnostics.

## Isolation and limits

On Linux, compilation and execution run in private Linux namespaces with read-only compiler files and a disposable `/tmp`. On macOS, they run under a bundled, ad-hoc-signed Seatbelt profile that denies filesystem and network access except the compiler toolchain, staged sources and a private per-run scratch directory (use `TMPDIR`; `/tmp` is not writable). Windows uses a Less Privileged AppContainer with no network capabilities, a minimal environment, read-only inputs and compiler files, and private scratch. Both compilation (including Template Haskell) and execution are sandboxed. There is no unsandboxed fallback. **Nested tools still have their normal Pi permissions.** Cancellation signals active calls; it cannot undo changes.

The deadline includes compilation (30 seconds by default; `timeout_ms` accepts 100–120000). Each run allows 128 tool/discovery requests, 128 KiB of source, 1 MiB per message including a whole batch reply, 64 KiB of output and 8 KiB of diagnostics. Filter before emitting and split large batches. Linux processes are limited to 2 GiB of address space and 30 CPU seconds each, with 64 MiB of scratch space. macOS enforces 30 CPU seconds and a 64 MiB file-size limit; memory is not capped there. The Windows job limits the whole process tree to 2 GiB of committed memory and 32 active processes; the warm worker relies on the wall-clock deadline rather than an aggregate CPU limit. Windows does not impose a scratch disk quota.

To run the tests locally, install the dependencies with `bun install` and run `bun test` (Pi extension) and `npm run test:roam` (Pi Roam plugin).
