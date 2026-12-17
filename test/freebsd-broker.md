# FreeBSD jail broker

Pi runs on FreeBSD 14.5 amd64 with Node 22.24, GHC 9.12.4, Cabal 3.16, and Aeson 2.2.3.0. Because FreeBSD `jail` and file-system mounts are privileged, Pi stays an ordinary user process and calls a root-installed broker once per script.

`native/sandbox-freebsd-broker.c` implements the broker and `scripts/install-freebsd-broker.sh` is the root installer. The broker is installed root-owned mode 4555 at `/var/lib/pi-codemode/broker`; it accepts only a random hexadecimal session ID plus two caller-owned source files and rejects all caller-supplied jail parameters, executable paths, and template paths. It copies the sources into a root-owned session input directory and builds a jail root from fixed read-only nullfs mounts (`/bin`, `/lib`, `/libexec`, `/sbin`, `/usr/bin`, `/usr/lib`, `/usr/libexec`, `/usr/share`, `/usr/local`), a minimal `/etc`, the root-owned Aeson package store, and a fresh writable scratch directory. The jail runs the fixed `/runner` as the dedicated `pi-codemode` UID/GID (981 by default) with resource limits. The broker unmounts every file system and removes the session tree on normal exit, errors, and SIGTERM/SIGINT/SIGHUP.

## Install

Build Aeson 2.x for the system GHC (for example with `cabal install --lib aeson`), then run the installer once as root with the resulting Cabal store:

```sh
sudo sh scripts/install-freebsd-broker.sh /home/pi/.local/state/cabal/store/ghc-9.12.4-inplace
```

The installer creates the `pi-codemode` user/group, copies the store root-owned and rewrites its package database paths to `/opt/pi-codemode/store/...`, builds the broker, installs the runner and minimal `/etc` template, loads `nullfs`, and records hashes in `/var/lib/pi-codemode/manifest.sha256`. Re-run it as root after upgrading the store or broker source. The extension selects the broker automatically on FreeBSD; no other extension configuration is needed.

## Validation

On the FreeBSD 14.5 VM, run the end-to-end smoke test as the ordinary `pi` user:

```sh
cd /home/pi/pi-codemode-haskell
node --experimental-strip-types test/freebsd-runtime-smoke.mts
```

It verifies GHC/Aeson/Template Haskell, tool round-trips and Unicode output, denial of access to the checkout and a private home file during both compilation and execution, scratch reset between runs, read-only mounted sources, and cancellation/deadline cleanup. After it passes, `jail -l`, `mount | grep pi-codemode`, and `ls /var/run/pi-codemode-sessions` show no leftover jail, mounts, or session directories.

## Limitations

- FreeBSD currently starts a fresh jail per call (no warm GHCi worker).
- The execution account is fixed at UID/GID 981; the installer fails if it is already in use.
- Nullfs mounts expose read-only system trees such as `/usr/local` inside the jail; no home, checkout, or network address is mounted.
- There is no scratch disk quota yet.
- GitHub Actions has no FreeBSD runner, so this test is run manually on the FreeBSD 14.5 QEMU VM rather than in CI.
