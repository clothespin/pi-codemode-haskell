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

## Local results

- **Server 2022 Standard Evaluation, Server Core, x64 build 20348.587**, 1.5 GiB RAM: ordinary AppContainer passed from OpenSSH (Session 0) as a standard user. The sandboxed TCP loopback attempt did not connect. This does not test general network egress, other IPC, or the Windows client SKUs.
- **LPAC without capabilities:** starting the probe, differentiating the All Application Packages grant, and denying private-file access worked. Winsock initialization failed (`WSASYSCALLFAILURE`), and the attempt to spawn the descendant failed (`ERROR_ACCESS_DENIED`). This mode did not pass the tree test.
- **GHC 9.10.3 exploratory smoke test:** the official Windows bindist ran outside the container. Under AppContainer over SSH, GHC exited with `0xc0000142` (`STATUS_DLL_INIT_FAILED`). A private-window-station experiment from the standard-user SSH session was denied at `CreateWindowStationW`. From the interactive console session as a standard user, launching versioned GHC with an explicit `-B` reached the compiler toolchain, but the bundled `clang.exe` reported `Permission denied`, including when launched directly. A Template Haskell compile-and-run has not passed.

Before enabling the extension on Windows, validate the compiler and its subprocesses without broad ACL grants, then test Template Haskell and execution against checkout/home, network and IPC canaries. Resource limits, cancellation through the Pi host, Windows client support, and compiler provisioning still need end-to-end validation.
