# Platform roadmap

Linux x86-64 is the supported target today. The following ports are planned for later updates, in roughly this order.

- [ ] **Linux ARM64:** Build the static launcher and GHC fallback for AArch64. Test both on native ARM64 runners.
- [ ] **macOS (Apple Silicon):** Evaluate supported sandbox APIs for isolating GHC and its subprocesses. Validate resource limits, signing and notarization.
- [ ] **macOS (Intel):** Reuse the Darwin launcher and test an x86-64 runtime on Intel hardware.
- [ ] **Windows via WSL2:** Run Pi inside WSL2. Verify user namespaces, seccomp and cancellation, then document setup and kernel requirements.
- [ ] **Native Windows:** Evaluate AppContainer, filesystem ACLs and Job Objects for compiler isolation, limits and process-tree cleanup.

## Release criteria for every port

Keep the same Haskell bridge and prompt. Prefer a working system GHC, warn on an incompatible installation, and verify any fallback download before use.

Run the shared tests in CI with both compilers. Verify that compilation (including Template Haskell) and execution cannot access the checkout, home directory or network directly. Project access stays behind Pi tools. If isolation is unavailable, refuse to run.
