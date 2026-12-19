#!/bin/sh
# Install the root-owned FreeBSD jail broker and fixed runtime template.
# Usage: sudo sh scripts/install-freebsd-broker.sh <cabal-store-dir-containing-aeson>
set -eu
if [ "$(id -u)" -ne 0 ]; then echo "Run as root" >&2; exit 1; fi
if [ $# -ne 1 ]; then echo "Usage: $0 <store-dir>" >&2; exit 2; fi
store_src=$(cd "$1" && pwd)
[ -d "$store_src/package.db" ] || { echo "Store has no package.db: $store_src" >&2; exit 1; }
ls "$store_src/package.db"/aeson-*.conf >/dev/null 2>&1 || { echo "Store does not contain Aeson: $store_src" >&2; exit 1; }
root_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
prefix=/var/lib/pi-codemode
store_name=$(basename "$store_src")
store_jail=/opt/pi-codemode/store/$store_name
if ! pw groupshow pi-codemode >/dev/null 2>&1; then pw groupadd pi-codemode -g 981; fi
if ! pw usershow pi-codemode >/dev/null 2>&1; then
  pw useradd pi-codemode -u 981 -g 981 -c "Pi codemode sandbox" -d /nonexistent -s /usr/sbin/nologin
fi
exec_uid=$(id -u pi-codemode); exec_gid=$(id -g pi-codemode)
[ "$exec_uid" -ne 0 ] && [ "$exec_gid" -ne 0 ] || { echo "Invalid execution account" >&2; exit 1; }
mkdir -p "$prefix"
chown root:wheel "$prefix"; chmod 0755 "$prefix"
rm -rf "$prefix/store" "$prefix/etc" "$prefix/broker" "$prefix/runner"
mkdir -p "$prefix/store" "$prefix/etc" /var/run/pi-codemode-sessions
cp -R "$store_src" "$prefix/store/$store_name"
chown -R root:wheel "$prefix/store"
chmod -R go-w "$prefix/store"
# Rewrite path references to the fixed read-only jail location.
for conf in "$prefix/store/$store_name/package.db/"*.conf; do
  sed -i '' "s|$store_src|$store_jail|g" "$conf"
done
/usr/local/bin/ghc-pkg --package-db="$prefix/store/$store_name/package.db" recache
chmod 0644 "$prefix/store/$store_name/package.db/"*.conf
chmod 0644 "$prefix/store/$store_name/package.db/package.cache"
for f in passwd group nsswitch.conf localtime hosts services protocols; do
  if [ -f "/etc/$f" ]; then cp -p "/etc/$f" "$prefix/etc/$f"; fi
done
: > "$prefix/etc/resolv.conf"
chown -R root:wheel "$prefix/etc"; chmod 0755 "$prefix/etc"; chmod 0644 "$prefix/etc"/*
cc -O2 -Wall -Wextra -Werror -o "$prefix/broker" "$root_dir/native/sandbox-freebsd-broker.c"
chown root:wheel "$prefix/broker"; chmod 4555 "$prefix/broker"
cat > "$prefix/runner" <<RUNNER
#!/bin/sh
set -eu
exec /usr/local/bin/ghc -ignore-dot-ghci -package-env - -package-db $store_jail/package.db -package aeson -i/work /work/Main.hs -e main
RUNNER
chown root:wheel "$prefix/runner"; chmod 0555 "$prefix/runner"
kldload nullfs >/dev/null 2>&1 || true
kldstat -n nullfs >/dev/null 2>&1 || { echo "nullfs module is not available" >&2; exit 1; }
chown root:wheel /var/run/pi-codemode-sessions; chmod 0700 /var/run/pi-codemode-sessions
chmod 0755 "$prefix"
( cd "$prefix" && find broker runner etc -type f -print | sort | xargs sha256sum > manifest.sha256 )
chown root:wheel "$prefix/manifest.sha256"; chmod 0644 "$prefix/manifest.sha256"
echo "Installed FreeBSD codemode broker at $prefix/broker (exec uid=$exec_uid gid=$exec_gid, store=$store_name)"
