# Changelog

## Unreleased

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