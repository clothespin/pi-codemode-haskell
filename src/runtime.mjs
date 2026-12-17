import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkWindowsSandbox, windowsSandboxArgs } from './windows-runtime.mjs';

const exec = promisify(execFile);
const bridge = fileURLToPath(new URL('../haskell/Pi/Codemode.hs', import.meta.url));
const runtimes = {
  x64: {
    file: 'ghc-linux-x64.tar.xz',
    digest: '1057d4f43726d05848f3567001734f7e82316009facaf9173927a14ff4c52336',
  },
  arm64: {
    file: 'ghc-linux-arm64.tar.xz',
    digest: '8a41877fe88134bea5bf5717c66645abd1a3ad54492097d26067021fb3750d3b',
  },
};
const releaseUrl = 'https://github.com/clothespin/pi-codemode-haskell/releases/download/runtime-9.0.2-2';
export function runtimeInfo(platform = process.platform, arch = process.arch) {
  if (platform !== 'linux') return null;
  const info = runtimes[arch];
  return info ? { ...info, url: `${releaseUrl}/${info.file}` } : null;
}
const launcherFile = process.platform === 'darwin' ? `sandbox-darwin-${process.arch}`
  : process.platform === 'win32' ? `sandbox-win32-${process.arch}.exe` : `sandbox-${process.arch}`;
export const launcher = fileURLToPath(new URL(`../native/${launcherFile}`, import.meta.url));

let darwinCache;
function darwinToolchain() {
  if (darwinCache !== undefined) return darwinCache;
  const dirs = [...new Set([...(process.env.PATH?.split(delimiter) ?? []), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'])];
  let ghc;
  for (const dir of dirs) { const candidate = join(dir, 'ghc'); if (existsSync(candidate)) { ghc = candidate; break; } }
  if (!ghc) return (darwinCache = null);
  let libdir, version;
  try {
    libdir = execFileSync(ghc, ['--print-libdir'], { encoding: 'utf8', timeout: 5000 }).trim();
    version = execFileSync(ghc, ['--numeric-version'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch { return (darwinCache = null); }
  const stores = [process.env.CABAL_DIR && join(process.env.CABAL_DIR, 'store'), join(homedir(), '.cabal', 'store'), join(homedir(), 'Library', 'Application Support', 'cabal', 'store'), join(homedir(), '.local', 'state', 'cabal', 'store'), join(homedir(), '.local', 'share', 'cabal', 'store')].filter(Boolean);
  let packageDb = '';
  for (const root of stores) {
    if (!existsSync(root)) continue;
    let entries;
    try { entries = readdirSync(root).filter(name => name.startsWith('ghc-')); } catch { continue; }
    const ordered = [...entries.filter(name => name === `ghc-${version}`), ...entries.filter(name => name.startsWith(`ghc-${version}-`)), ...entries.filter(name => name !== `ghc-${version}` && !name.startsWith(`ghc-${version}-`))];
    for (const name of ordered) {
      const db = join(root, name, 'package.db');
      try {
        if (existsSync(db) && readdirSync(db).some(file => {
          if (!file.endsWith('.conf')) return false;
          try { return /^name:\s+aeson\s*$/m.test(readFileSync(join(db, file), 'utf8')); } catch { return false; }
        })) { packageDb = db; break; }
      } catch { /* Try the next package database. */ }
    }
    if (packageDb) break;
  }
  darwinCache = { ghc, libdir, packageDb };
  return darwinCache;
}

export function sandboxArgs(source, runtime, options = {}) {
  const bridgePath = options.bridge ?? bridge;
  const interactive = options.interactive ? '--interactive' : '';
  if (process.platform === 'win32') return windowsSandboxArgs(source, bridgePath);
  if (process.platform === 'darwin') {
    const tool = darwinToolchain();
    if (!tool) throw new Error('No system GHC found. Install GHC with Aeson 2.x for macOS.');
    const args = [source, bridgePath, tool.ghc, tool.packageDb, tool.libdir];
    if (interactive) args.push(interactive);
    return args;
  }
  const args = [source, bridgePath, runtime ? join(runtime, 'usr') : ''];
  if (interactive) args.push(interactive);
  return args;
}

export function hasPrecompiledBridge(runtime) {
  return process.platform === 'linux' && !!runtime
    && existsSync(join(runtime, 'usr/lib/ghc/pi-codemode/db/package.cache'));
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
    const args = sandboxArgs(source, runtime);
    if (process.platform === 'win32') await checkWindowsSandbox(launcher, args, signal);
    else await exec(launcher, args, { cwd: dir, env: {}, timeout: 15000, signal });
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
    if (!['linux', 'darwin', 'win32'].includes(process.platform)) throw new Error('Haskell codemode requires Linux, macOS or interactive Windows x64');
    const deadline = AbortSignal.timeout(120000);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    if (usable) return undefined;
    try {
      await probeSystem(undefined, signal);
      usable = true;
      return undefined;
    } catch (e) {
      signal.throwIfAborted();
      const reason = String(e.stderr || e.message).trim();
      if (process.platform === 'win32') throw new Error(`Windows GHC sandbox check failed: ${reason}`);
      if (typeof e.code === 'string' || e.code === 125 || e.signal || reason.startsWith('sandbox:')) {
        throw new Error(`Cannot start Haskell sandbox. Check the launcher and unprivileged user namespaces: ${reason}`);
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
