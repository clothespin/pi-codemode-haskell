# Native Windows sandbox feasibility

The extension ships an interactive Windows x64 LPAC launcher. The standalone probe below exercises the isolation primitives separately. Use the [Windows setup in the README](../README.md#windows-setup) for the packaged launcher.

## Run the probe

Build with a Windows SDK toolchain or a MinGW-w64 cross-compiler. For example, from the repository root:

```sh
x86_64-w64-mingw32-gcc -std=c11 -O2 -Wall -Wextra -municode \
  test/windows-sandbox-probe.c -o windows-sandbox-probe.exe -luserenv -ladvapi32 -lws2_32 -lonecore
```

Run `windows-sandbox-probe.exe` from a **standard** Windows account. It uses a temporary AppContainer profile and NTFS scratch directory; it does not need any global ACL, firewall, or loopback-exemption changes. `--lpac` tests a Less Privileged AppContainer without capabilities. `--lpac-registry-read` adds the read-only registry capability needed for subprocess creation and checks that the sandbox still cannot open a private HKCU key. Neither mode adds a network capability. A nonzero exit reports the first failed check.

The test verifies process tokens, inherited stdin/stdout pipes, an allowlisted environment, read-only source, writable scratch, and denial of a private sibling file. A second file, readable by All Application Packages, distinguishes ordinary AppContainer access from LPAC. The parent verifies that an unrestricted client can connect to its loopback listener before testing the sandboxed client. Closing the Job Object must kill both the running sandbox child and its still-running descendant.

To test GHC, extract a **disposable** Windows bindist and run from a standard user's interactive console with `X:` unused:

```bat
windows-sandbox-probe.exe --ghc "C:\path\to\extracted\ghc-9.10.3" 9.10.3
```

The probe temporarily grants its AppContainer SID read/execute access to that bindist alone and maps the directory as `X:` in the caller's logon session. It removes the grant and mapping on normal exit; use only a disposable copy in case the probe is terminated. The GHC version must match `bin\ghc-<version>.exe` in the bindist. The fixture checks that both the Template Haskell splice and the resulting executable get a permission error when trying to read the private file.

For the full Haskell bridge fixture, build Aeson 2.x with the same GHC into a Cabal store at `<bindist>\pi-deps`. For example, use `cabal --store-dir="<bindist>\pi-deps" build --only-dependencies -j1` in an Aeson-dependent project with the bindist's `bin` first on `PATH`. Pass the store subdirectory containing `package.db` and the checkout path:

```bat
windows-sandbox-probe.exe --bridge "C:\path\to\extracted\ghc-9.10.3" 9.10.3 ghc-9.10.3-b42a "C:\path\to\checkout"
```

The bridge test uses LPAC with `registryRead`. It stages copies of `haskell/Pi/Codemode.hs` and `test/windows-bridge-smoke.hs`, exchanges JSON with the real Haskell bridge, checks Unicode output, and kills the live executable while it waits for a second tool reply. Both Template Haskell and execution must be denied access to the original checkout fixture, a private sibling file, and a file readable by All Application Packages.

Run the same LPAC launcher with the real JavaScript protocol runner and Pi tool dispatcher (Node 22.18+):

```bat
node --experimental-strip-types test/windows-host-smoke.mts .\windows-sandbox-probe.exe "C:\path\to\bindist" 9.10.3 ghc-9.10.3-b42a .
```

The test exercises a normal tool round-trip, cancellation of a pending Pi tool and Haskell job, and a deadline during a Template Haskell splice. It uses an explicit test launcher, not the installed extension's Windows runtime selection. This test limits the Windows job to 2 GiB of committed memory, 32 active processes, and 30 seconds of aggregate user-mode CPU time.

## Test the packaged backend

From the checkout after preparing the runtime, run `node --experimental-strip-types test/windows-runtime-smoke.mts "$env:PI_HASKELL_WINDOWS_RUNTIME"` in an interactive Windows PowerShell session. This uses the actual Windows runtime selector, bundled launcher, Pi bridge and job cancellation rather than the probe executable.

On the QEMU guest you can also build `test/windows-network-probe.c` for x64 Windows and copy the result to `<bindist>\bin\pi-network-probe.exe`. Give the smoke script a second argument with the port of a test listener on the Linux host's `127.0.0.1`. The smoke script first proves the listener is reachable via the QEMU gateway `10.0.2.2` outside LPAC, then checks that both Template Haskell and execution are denied the same connection inside LPAC.

## Local results

- **Server 2022 Standard Evaluation, Server Core, x64 build 20348.587**, 1.5 GiB RAM: ordinary AppContainer passed from OpenSSH (Session 0) as a standard user. The sandboxed TCP loopback attempt did not connect. This does not test general network egress, other IPC, or the Windows client SKUs.
- **LPAC without capabilities:** starting the probe, differentiating the All Application Packages grant, and denying private-file access worked. Winsock initialization failed (`WSASYSCALLFAILURE`), and spawning a descendant failed (`ERROR_ACCESS_DENIED`). Adding only `registryRead` fixed descendant creation, while loopback and the private HKCU canary remained inaccessible. `lpacAppExperience` alone did not fix descendant creation.
- **GHC 9.10.3, interactive session:** AppContainer could open the compiler executable, but `GetFinalPathNameByHandleW` denied DOS volume-name lookup (NT volume-name lookup worked). An explicit `-B` bypassed GHC's installation discovery. The bundled Clang's startup expanded its path with `GetLongPathNameW`, which got `ERROR_ACCESS_DENIED` through the normal user-profile path, even for `--version`. A root-level junction did not help. A session-local `X:` mapping let the same API succeed without granting access to the profile directories. Under that mapping, both phases of `--ghc` passed, including private-file denial in the splice and the compiled program.
- **Bridge and Aeson 2.2.3.0, interactive session:** the native bridge probe and the Node 22 host smoke test passed. The LPAC host test exercised the shipping JavaScript protocol parser and tool dispatcher, preserved `λ`, confirmed the nested tool received cancellation, and observed zero active job processes after cancellation of both a tool wait and a running Template Haskell splice.
- **GHC 9.10.3, OpenSSH / Session 0:** the default SSH desktop failed with `0xc0000142` (`STATUS_DLL_INIT_FAILED`). GHC imports `USER32.dll` and `GDI32.dll`; standalone loads of both inside the Session 0 AppContainer returned error `1114`, including with Win32k lockdown. QEMU `cache=none` made no difference. In a separate local experiment, an administrator created a new, noninteractive, Low-labelled window station and desktop in Session 0. With the native launcher's `lpDesktop` pointed there, the full Node/LPAC test passed over SSH as the standard user. The administrator did not run GHC or modify the default window station. Windows requires administrator membership to create a *named* station, so that experiment is not an unprivileged headless setup.

The packaged backend passed on Server 2022 Core with GHC 9.10.3 and Aeson 2.2.3.0. Its smoke test denied direct home and checkout reads, a same-user named pipe, and a TCP listener reachable outside LPAC during both compilation and execution. It also passed the tool round-trip and cancellation of both an active tool call and a Template Haskell splice. The packaged launcher explicitly refuses Session 0. Windows client SKUs, ARM64, a bundled compiler, and a Windows scratch disk quota are outside this first target.
