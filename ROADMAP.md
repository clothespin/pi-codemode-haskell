# Platform roadmap

Linux x86-64 and ARM64, and macOS Apple Silicon and Intel are supported. The following ports are planned for later updates, in roughly this order.

- [x] **Linux ARM64:** Static launcher and GHC fallback for AArch64, tested on native ARM64 and x86-64 runners.
- [x] **macOS (Apple Silicon):** Native Seatbelt launcher with ad-hoc signing and system GHC/Aeson support; validated on Apple Silicon CI. No bundled macOS runtime yet.
- [x] **macOS (Intel):** Reuse the Darwin Seatbelt launcher and system GHC/Aeson support, validated on an x86-64 macOS VM and Intel CI. No bundled macOS runtime yet.
- [ ] **Windows via WSL2:** Run Pi inside WSL2. Verify user namespaces, seccomp and cancellation, then document setup and kernel requirements.
- [x] **Native Windows (interactive x64):** Bundled LPAC launcher with a prepared GHC/Aeson runtime, validated on [Server 2022 Core](test/windows-sandbox.md). SSH, services, and Session 0 fail closed; an administrator-provisioned private desktop is an experiment, not a shipped headless backend.
- [ ] **FreeBSD amd64 (experimental):** Pi, Node, GHC, Cabal, and Aeson run on FreeBSD 14.5. A root-installed jail broker is the planned boundary; the [broker prototype](test/freebsd-broker.md) is not enabled until its template mounts, cleanup, installer, and end-to-end bridge test are complete.

## Release criteria for every port

Keep the same Haskell bridge and prompt. Prefer a working system GHC, warn on an incompatible installation, and verify any fallback download before use.

Run the shared tests in CI with both compilers. Verify that compilation (including Template Haskell) and execution cannot access the checkout, home directory or network directly. Project access stays behind Pi tools. If isolation is unavailable, refuse to run.
