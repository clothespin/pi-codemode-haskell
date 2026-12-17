import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';

function windowsSandboxArgs(source, bridge, configured = process.env.PI_HASKELL_WINDOWS_RUNTIME, options = {}) {
  if (process.arch !== 'x64') throw new Error('Native Windows codemode currently requires x86-64');
  if (!configured || !isAbsolute(configured)) {
    throw new Error('Set PI_HASKELL_WINDOWS_RUNTIME to an absolute path to a dedicated, prepared Windows GHC runtime');
  }
  const root = realpathSync.native(configured);
  if (!/^[A-Za-z]:\\/.test(root) || root === parse(root).root) throw new Error('Use a dedicated compiler directory on a local Windows drive');
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(root, '.pi-codemode-windows.json'), 'utf8')); }
  catch { throw new Error('Windows GHC runtime is not prepared; see README for setup'); }
  const { version, store, bridge: bridgePackage } = manifest ?? {};
  if (typeof version !== 'string' || !/^\d+(\.\d+)+$/.test(version) || typeof store !== 'string' ||
      !new RegExp(`^ghc-${version.replaceAll('.', '\\.')}(-[a-f0-9]+)?$`).test(store) ||
      !existsSync(join(root, 'bin', `ghc-${version}.exe`)) || !existsSync(join(root, 'pi-deps', store, 'package.db', 'package.cache'))) {
    throw new Error('Prepared Windows GHC runtime is missing its matching compiler or Aeson package database');
  }
  const hasBridgePackage = bridgePackage === 'pi-codemode-0.1.0' &&
    existsSync(join(root, 'pi-deps', store, 'package.db', 'pi-codemode-0.1.0.conf')) &&
    existsSync(join(root, 'pi-deps', store, 'pi-codemode-0.1.0', 'Pi', 'Codemode.hi'));
  const args = [source, hasBridgePackage ? '' : bridge, root, version, store, String(process.pid)];
  if (options.interactive) {
    if (typeof options.workDir !== 'string' || !isAbsolute(options.workDir)) {
      throw new Error('Interactive Windows workers require an absolute work directory');
    }
    args.push('--interactive', options.workDir);
  }
  return args;
}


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
export const launcher = process.platform === 'freebsd'
  ? (process.env.PI_HASKELL_FREEBSD_BROKER || '/var/lib/pi-codemode/broker')
  : fileURLToPath(new URL(`../native/${launcherFile}`, import.meta.url));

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
          if (/^name:\s*aeson\s*$/m.test(config) && /^version:\s+2\./m.test(config)) return db;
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

export function sandboxArgs(source, runtime, options = {}) {
  const bridgePath = options.bridge ?? bridge;
  const interactive = options.interactive ? '--interactive' : '';
  if (process.platform === 'freebsd') return [randomBytes(16).toString('hex'), source, bridgePath];
  if (process.platform === 'win32') return windowsSandboxArgs(source, bridgePath, undefined, options);
  if (process.platform === 'darwin') {
    const tool = darwinToolchain();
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

