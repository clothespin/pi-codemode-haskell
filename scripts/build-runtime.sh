#!/usr/bin/env bash
# Run in a Debian bookworm amd64 or arm64 build environment with ghc and libghc-aeson-dev.
set -euo pipefail
export LANG=C.UTF-8
triplet=$(gcc -dumpmachine)
case $triplet in
  aarch64-linux-gnu) arch=arm64; loader=/lib/ld-linux-aarch64.so.1 ;;
  x86_64-linux-gnu) arch=x64; loader=/lib64/ld-linux-x86-64.so.2 ;;
  *) exit 1 ;;
esac
out=$PWD/ghc-linux-$arch.tar.xz
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp scripts/library-path.c "$tmp/"
cp -r haskell/Pi "$tmp/"
cd "$tmp"
mkdir -p root/usr/lib/ghc/package.conf.d root/usr/lib/"$triplet" root/licenses
printf '%s\n' '{-# LANGUAGE TemplateHaskell #-}' 'import Pi.Codemode' 'import Data.Aeson.TH' 'import Control.Monad.Trans.Maybe' 'import Control.Monad.State' 'import System.Directory' 'import Text.Parsec' 'data Item = Item Int' "\$(deriveJSON defaultOptions ''Item)" 'main = pure () :: IO ()' > Main.hs
strace -f -o trace -e trace=openat -s 512 ghc -ignore-dot-ghci -package-env - -package=aeson Main.hs -e main
awk -F '"' '/openat/ && / = [0-9]/ && $2 ~ /^\/(usr\/)?lib\// {print $2}' trace | sort -u > files
while read -r file; do
  [[ -f $file ]] || continue
  case $file in
    /lib/"$triplet"/*) cp -L "$file" root/usr/lib/"$triplet"/ ;;
    *) cp -L --parents "$file" root/ ;;
  esac
done < files
cp -L "$loader" root/usr/lib/
mkdir -p root/usr/bin root/usr/lib/ghc/bin
gcc -Os -s -DTRIPLET=\"$triplet\" library-path.c -o root/usr/bin/"$triplet"-gcc
cp /usr/lib/ghc/bin/ghc root/usr/lib/ghc/bin/
cp /var/lib/ghc/package.conf.d/package.cache root/usr/lib/ghc/package.conf.d/
for dir in root/usr/lib/ghc/* root/usr/lib/haskell-packages/ghc/lib/*-linux-ghc-*/*; do
  [[ -d $dir ]] || continue
  case $dir in */package.conf.d) continue;; esac
  find "${dir#root}" -name '*.dyn_hi' -exec cp --parents -t root {} +
done
while read -r pkg; do
  if [[ -f /usr/share/doc/$pkg/copyright ]]; then cp -L "/usr/share/doc/$pkg/copyright" "root/licenses/$pkg"; fi
done < <(dpkg-query -W -f='${Package}\n' 'libghc-*' ghc libc6 libgmp10 libffi8 libtinfo6 | sort -u)
cp -rL /usr/share/common-licenses root/licenses/
dpkg-query -W -f='${Package} ${Version} ${source:Package} ${source:Version}\n' > root/packages.txt
tar --sort=name --mtime=@0 --owner=0 --group=0 -C root -c usr licenses packages.txt | xz -T2 -3 > "$out"
sha256sum "$out"
