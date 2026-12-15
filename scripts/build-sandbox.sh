#!/bin/sh
set -eu
cd "$(dirname "$0")/../native"
docker run --rm -v "$PWD:/build" -w /build debian:bookworm-slim sh -ec '
  apt-get update -qq
  apt-get install -y --no-install-recommends musl-tools linux-libc-dev >/dev/null
  case $(uname -m) in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) exit 1 ;; esac
  musl-gcc -static -Os -Wall -Werror -s -Wl,--build-id=none -idirafter /usr/include/$(gcc -dumpmachine) -idirafter /usr/include sandbox.c -o sandbox-$arch
  cp /usr/share/doc/musl/copyright MUSL-LICENSE
'
