# Native Windows sandbox feasibility

This probe exercises Windows isolation primitives, not the Pi extension or a production launcher. Native Windows stays disabled until the shared compiler and execution tests pass under isolation.

## Run the probe

Build with a Windows SDK toolchain or a MinGW-w64 cross-compiler. For example, from the repository root:

```sh
x86_64-w64-mingw32-gcc -std=c11 -O2 -Wall -Wextra -municode \
  test/windows-sandbox-probe.c -o windows-sandbox-probe.exe -luserenv -ladvapi32 -lws2_32
```

Run `windows-sandbox-probe.exe` from a **standard** Windows account. It uses a temporary AppContainer profile and NTFS scratch directory; it does not need any global ACL, firewall, or loopback-exemption changes. Also run `windows-sandbox-probe.exe --lpac` to test a Less Privileged AppContainer. A nonzero exit reports the first failed check.

The test verifies process tokens, inherited stdin/stdout pipes, an allowlisted environment, read-only source, writable scratch, and denial of a private sibling file. A second file, readable by All Application Packages, distinguishes ordinary AppContainer access from LPAC. The parent verifies that an unrestricted client can connect to its loopback listener before testing the sandboxed client. Closing the Job Object must kill both the running sandbox child and its still-running descendant.

To test GHC, extract a **disposable** Windows bindist and run from a standard user's interactive console with `X:` unused:

```bat
windows-sandbox-probe.exe --ghc "C:\path\to\extracted\ghc-9.10.3" 9.10.3
```

The probe temporarily grants its AppContainer SID read/execute access to that bindist alone and maps the directory as `X:` in the caller's logon session. It removes the grant and mapping on normal exit; use only a disposable copy in case the probe is terminated. The GHC version must match `bin\ghc-<version>.exe` in the bindist. The fixture checks that both the Template Haskell splice and the resulting executable get a permission error when trying to read the private file.

## Local results

- **Server 2022 Standard Evaluation, Server Core, x64 build 20348.587**, 1.5 GiB RAM: ordinary AppContainer passed from OpenSSH (Session 0) as a standard user. The sandboxed TCP loopback attempt did not connect. This does not test general network egress, other IPC, or the Windows client SKUs.
- **LPAC without capabilities:** starting the probe, differentiating the All Application Packages grant, and denying private-file access worked. Winsock initialization failed (`WSASYSCALLFAILURE`), and the attempt to spawn the descendant failed (`ERROR_ACCESS_DENIED`). This mode did not pass the tree test.
- **GHC 9.10.3, interactive session:** AppContainer could open the compiler executable, but `GetFinalPathNameByHandleW` denied DOS volume-name lookup (NT volume-name lookup worked). An explicit `-B` bypassed GHC's installation discovery. The bundled Clang's startup expanded its path with `GetLongPathNameW`, which got `ERROR_ACCESS_DENIED` through the normal user-profile path, even for `--version`. A root-level junction did not help. A session-local `X:` mapping let the same API succeed without granting access to the profile directories. Under that mapping, both phases of `--ghc` passed, including private-file denial in the splice and the compiled program.
- **GHC 9.10.3, OpenSSH / Session 0:** the same `--ghc` command exited with `0xc0000142` (`STATUS_DLL_INIT_FAILED`). GHC imports `USER32.dll` and `GDI32.dll`; standalone loads of both inside the Session 0 AppContainer returned error `1114`, including with Win32k lockdown. The standard-user SSH session was also denied at `CreateWindowStationW` when testing a private station. QEMU `cache=none` did not change the observed isolation or startup failures.

Before enabling the extension on Windows, validate Template Haskell and execution against explicit checkout/home, network and IPC canaries beyond these fixtures. Resource limits, cancellation through the Pi host, Windows client support, and compiler provisioning still need end-to-end validation.
