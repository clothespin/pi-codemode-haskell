# Haskell codemode for Pi

Let Pi call several tools, process their results in Haskell, and return just the answer to the model. `codemode_haskell` runs alongside JavaScript `codemode` without replacing it.

## Get started

Use Pi with `ctx.executeTool` on Linux x86-64 and ARM64 (kernel 5.9+ with unprivileged user namespaces and seccomp enabled), or macOS 15+ on Apple Silicon. The extension includes a native sandbox launcher; no bubblewrap or prlimit installation is needed.

On Linux, Pi prefers `/usr/bin/ghc` with Aeson 2.x and Template Haskell. If the sandbox check fails, setup tries a verified 35–43 MB runtime download using `tar` and `xz`. It warns if it detects an existing compiler, including a home-only GHCup install that the sandbox cannot see. Other Linux architectures require a matching native launcher and system GHC.

On macOS, install GHC with Aeson 2.x and Template Haskell (for example with GHCup and `cabal install --lib aeson`). The extension uses that compiler with the system Command Line Tools or Xcode for linking. There is no bundled macOS runtime yet.

Setup runs at installation or on first use if install scripts were skipped. The fallback stays in `$XDG_CACHE_HOME/pi-codemode-haskell` (default `~/.cache/pi-codemode-haskell`). Each fallback invocation checks system GHC again. A script error never triggers a download or a second execution.

Install from GitHub and restart Pi:

```sh
pi install git:github.com/clothespin/pi-codemode-haskell
```

Or try it for one session from a local checkout:

```sh
pi -e ./src/extension.ts --tools +codemode_haskell
```

For a permanent install, run `pi install "$PWD"` here and restart Pi. The extension supplies its own prompt guidance.

> Use codemode_haskell to read README.md and package.json concurrently and show only the first line of each.

The terminal shows a highlighted source preview. Expand the tool row to see the full script.

### Windows with WSL2 (preview)

From PowerShell, install or update WSL, then confirm your distro shows `VERSION 2` with `wsl --list --verbose`.

```powershell
wsl --install -d Debian
wsl --update
wsl --list --verbose
```

Open Debian and run the Linux versions of Pi and its runtime inside WSL as a regular user. Keep Pi, the extension, and its compiler cache on the distro’s Linux filesystem, such as under `~`. Install `tar` and `xz-utils` for the verified fallback, or use Debian’s `ghc` and `libghc-aeson-dev` packages for system GHC. Then run the `pi install` command above from the Linux shell.

WSL2 needs a Linux kernel 5.9 or newer with unprivileged user namespaces and seccomp filtering enabled. Run `unshare --user --map-root-user true` from the distro to check the user namespace requirement. If it fails, check `wsl --list --verbose` and update WSL. With a custom kernel, check `CONFIG_USER_NS`, `CONFIG_SECCOMP`, `CONFIG_SECCOMP_FILTER`, and the distro’s user namespace policy. The launcher checks the remaining sandbox features when Pi first runs Haskell.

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
- `concurrentlyTools` runs up to four independent calls at once and returns `Either Text Value` results in input order. Don't share the bridge across Haskell threads.
- Use `emit` for text and `emitJson` for JSON. Standard input and output belong to the bridge; use stderr for diagnostics.

## Isolation and limits

On Linux, compilation and execution run in private Linux namespaces with read-only compiler files and a disposable `/tmp`. On macOS, they run under a bundled, ad-hoc-signed Seatbelt profile that denies filesystem and network access except the compiler toolchain, staged sources and a private per-run scratch directory (use `TMPDIR`; `/tmp` is not writable). In both cases the checkout, home directory and host environment are inaccessible, including during Template Haskell compilation. There is no unsandboxed fallback. **Nested tools still have their normal Pi permissions.** Cancellation signals active calls; it cannot undo changes.

The deadline includes compilation (30 seconds by default; `timeout_ms` accepts 100–120000). Each run allows 128 tool/discovery requests, 128 KiB of source, 1 MiB per message including a whole batch reply, 64 KiB of output and 8 KiB of diagnostics. Filter before emitting and split large batches. Linux processes are limited to 2 GiB of address space and 30 CPU seconds each, with 64 MiB of scratch space. macOS enforces 30 CPU seconds and a 64 MiB file-size limit; memory is not capped there.

To run the tests locally, install the peer dependencies with `bun install` and run `bun test`.
