#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
case $(uname -m) in
  arm64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  *) echo 'Unsupported macOS architecture' >&2; exit 1 ;;
esac
clang -mmacosx-version-min=15.0 -Os -Wall -Werror native/sandbox-darwin.c -o "native/sandbox-darwin-$arch"
codesign --force --sign - "native/sandbox-darwin-$arch"
