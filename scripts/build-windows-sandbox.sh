#!/usr/bin/env bash
# MinGW-w64 cross-compiler for the interactive Windows x64 launcher.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
"${CC:-x86_64-w64-mingw32-gcc}" -std=c11 -Os -s -Wall -Wextra -Werror -municode \
  -o native/sandbox-win32-x64.exe native/sandbox-windows.c -luserenv -ladvapi32 -luser32 -lonecore
