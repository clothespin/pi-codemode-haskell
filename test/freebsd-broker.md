# FreeBSD broker feasibility

Pi itself runs on FreeBSD: the 14.5 amd64 VM used for this work runs Node 22.24, GHC 9.12.4, Cabal 3.16, and Aeson 2.2.3.0 from the official packages.

The minimum viable strong boundary is a **one-time root-installed jail broker**. Pi remains an ordinary user process for every session. The broker would be installed root-owned and setuid-root (or invoked through a root-owned service), accept only a random per-run hexadecimal session ID plus two caller-owned source files, and reject all jail parameters, executable paths, and template paths from the caller.

`native/sandbox-freebsd-broker.c` is an incomplete prototype and currently fails safely: the fixed jail template is not yet populated with the compiler/runtime, source staging is not yet mounted into the jail, and the privileged installer is not implemented. **Do not install it setuid.** Before installation it still needs:

- a fixed jail template containing the exact GHC/Aeson runtime and a fixed runner;
- a safe template/session layout, preferably with `nullfs` mounts rather than the prototype's shell-based cleanup;
- a root-owned installation path and parent directories;
- an installer that verifies and installs the broker and runtime template root-owned, setuid only on the broker, with protected parent directories and recorded digests;
- a dedicated unprivileged execution UID/GID and supplementary-group clearing;
- explicit resource limits and a tested cancellation protocol;
- installation-time hash/signature verification, with the broker and template immutable to Pi users;
- compilation and end-to-end testing on the target FreeBSD release.

The prototype deliberately keeps the future privileged interface small: no arbitrary jail flags, network addresses, mount sources, commands, or user IDs are accepted. A checksum performed by Pi is not a trust boundary; the eventual installer must set and verify ownership/modes and establish the broker/template digests in root-owned storage.

## Current VM findings

- FreeBSD 14.5 amd64 UFS cloud image boots under QEMU.
- `jail` creation is privileged; a normal user receives `Operation not permitted`.
- A root-created jail with `ip4=disable`, `ip6=disable`, `allow.raw_sockets=0`, `allow.mount=0`, `allow.set_hostname=0`, and `allow.sysvipc=0` starts successfully once a minimal runtime root is supplied.
- `jail -r` removes the jail and reaps its processes. The first minimal test was not yet a complete GHC jail because its root filesystem was intentionally incomplete.
- Aeson 2.2.3.0 builds successfully with the packaged GHC 9.12.4.

BSD support remains experimental and is not enabled by the extension. The broker is the accepted deployment compromise: users do not escalate for each Pi session, but an administrator must install and audit it once.
