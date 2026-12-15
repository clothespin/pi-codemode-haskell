import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bridge = fileURLToPath(new URL('../haskell/Pi/Codemode.hs', import.meta.url));
const runtimes = {
  x64: {
    file: 'ghc-linux-x64.tar.xz',
    digest: '9ef7e4c83f1f04d1e022e5b9dc04a49304b9dae6602fcbf4de7194c1c3907327',
  },
  arm64: {
    file: 'ghc-linux-arm64.tar.xz',
    digest: '17f33bfc5aa0591062538700430f54be73d79d299e10465f392d1faa13b5c0ae',
  },
};
const releaseUrl = 'https://github.com/clothespin/pi-codemode-haskell/releases/download/runtime-9.0.2-1';
export function runtimeInfo(platform = process.platform, arch = process.arch) {
  if (platform !== 'linux') return null;
  const info = runtimes[arch];
  return info ? { ...info, url: `${releaseUrl}/${info.file}` } : null;
}
export const launcher = fileURLToPath(new URL(process.platform === 'darwin' ? `../native/sandbox-darwin-${process.arch}` : `../native/sandbox-${process.arch}`, import.meta.url));

export function darwinPackageDb(version, stores) {
  const compiler = `ghc-${version}`;
  for (const root of stores) {
    let entries;
    try { entries = readdirSync(root); } catch { continue; }
    // Cabal may append an ABI hash. Never mix packages from different GHC versions.
    for (const name of [compiler, ...entries.filter(name => name.startsWith(`${compiler}-`))]) {
      const db = join(root, name, 'package.db');
      let files;
      try { files = readdirSync(db); } catch { continue; }
      for (const file of files) {
        if (!file.endsWith('.conf')) continue;
        try {
          const config = readFileSync(join(db, file), 'utf8');
          if (/^name:\s+aeson\s*$/m.test(config) && /^version:\s+2\./m.test(config)) return db;
        } catch { /* Skip unreadable package records. */ }
      }
    }
  }
  return ''; // GHC may already have Aeson in its global package database.
}

let darwinCache;
function darwinToolchain() {
  if (darwinCache) return darwinCache;
  const home = homedir();
  const dirs = [
    ...(process.env.PATH?.split(delimiter) ?? []), join(home, '.ghcup', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin',
  ];
  const ghc = dirs.filter(isAbsolute).map(dir => join(dir, 'ghc')).find(path => existsSync(path));
  if (!ghc) throw new Error('No system GHC found.');
  const query = flag => execFileSync(ghc, [flag], { encoding: 'utf8', timeout: 5000 }).trim();
  let libdir, version;
  try {
    libdir = query('--print-libdir');
    version = query('--numeric-version');
  } catch { throw new Error(`Could not query GHC at ${ghc}.`); }
  const stores = [
    process.env.CABAL_DIR && join(process.env.CABAL_DIR, 'store'),
    join(home, '.cabal', 'store'), join(home, 'Library', 'Application Support', 'cabal', 'store'),
    join(process.env.XDG_STATE_HOME || join(home, '.local', 'state'), 'cabal', 'store'),
    join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'cabal', 'store'),
  ];
  const packageDb = darwinPackageDb(version, stores.filter(dir => dir && isAbsolute(dir)));
  darwinCache = { ghc, libdir, packageDb };
  return darwinCache;
}

export function sandboxArgs(source, runtime) {
  if (process.platform === 'darwin') {
    const tool = darwinToolchain();
    return [source, bridge, tool.ghc, tool.packageDb, tool.libdir];
  }
  return [source, bridge, runtime ? join(runtime, 'usr') : ''];
}

const probe = `{-# LANGUAGE TemplateHaskell #-}
import Pi.Codemode
import Data.Aeson
import Data.Aeson.TH
data Check = Check Int
$(deriveJSON defaultOptions ''Check)
main = emitJson (toJSON (Check 1))`;

async function check(runtime, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-ghc-check-'));
  try {
    const source = join(dir, 'Main.hs');
    await writeFile(source, probe);
    // Recheck toolchain paths and Cabal packages on each setup attempt.
    if (process.platform === 'darwin') darwinCache = undefined;
    await exec(launcher, sandboxArgs(source, runtime), { cwd: dir, env: {}, timeout: 15000, signal });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function provision(cache, notify, signal, download = fetch) {
  const info = runtimeInfo();
  if (!info) throw new Error(`No bundled runtime for ${process.platform}-${process.arch}; install system GHC with Aeson 2.x`);
  const { digest, url } = info;
  const dest = join(cache, digest);
  if (existsSync(join(dest, 'usr/lib/ghc/bin/ghc'))) return dest;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.install-'));
  try {
    notify(`Downloading the Haskell fallback runtime (${info.file.includes('arm64') ? '43' : '35'} MB)…`, 'info');
    const response = await download(url, { signal });
    if (!response.ok) throw new Error(`GHC download failed: HTTP ${response.status} (${url})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('GHC runtime checksum mismatch');
    const archive = join(stage, 'runtime.tar.xz');
    await writeFile(archive, bytes);
    await exec('/usr/bin/tar', ['-xJf', archive, '--no-same-owner', '-C', stage], { signal, env: { PATH: '/usr/bin' } });
    await rm(archive);
    await check(stage, signal);
    try { await rename(stage, dest); } catch (e) {
      if (!existsSync(join(dest, 'usr/lib/ghc/bin/ghc'))) throw e; // Another install won the race.
    }
    return dest;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

function detected() {
  return ['/usr/bin/ghc', '/opt/homebrew/bin/ghc', '/usr/local/bin/ghc'].some(path => existsSync(path)) || process.env.PATH?.split(delimiter).some(p => existsSync(join(p, 'ghc')));
}

export function runtimeSelector(probeSystem = check, install = provision, hasCompiler = detected) {
  let usable = false;
  let warned = false;
  return async (notify, parent) => {
    if (!['linux', 'darwin'].includes(process.platform)) throw new Error('Haskell codemode requires Linux or macOS');
    const deadline = AbortSignal.timeout(120000);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    if (usable) return undefined;
    try {
      await probeSystem(undefined, signal);
      usable = true;
      return undefined;
    } catch (e) {
      signal.throwIfAborted();
      const mac = process.platform === 'darwin';
      const reason = String(e.stderr || e.message).trim();
      if (typeof e.code === 'string' || e.code === 125 || e.signal || reason.startsWith('sandbox:')) {
        const hint = mac ? 'the signed macOS Seatbelt launcher' : 'the launcher and unprivileged user namespaces';
        throw new Error(`Cannot start Haskell sandbox. Check ${hint}. ${reason}`);
      }
      if (mac) {
        throw new Error(`macOS GHC check failed. Install GHC, Aeson 2.x (cabal install --lib aeson) and Xcode Command Line Tools. ${reason.slice(0, 400)}`);
      }
      if (!warned && hasCompiler()) {
        notify(`Installed GHC failed the sandbox check. Check GHC, Aeson 2.x and Template Haskell. ${reason.slice(0, 400)}`, 'warning');
        warned = true;
      }
    }
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-codemode-haskell');
    return install(cache, notify, signal);
  };
}
