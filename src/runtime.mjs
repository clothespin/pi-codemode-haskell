import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bridge = fileURLToPath(new URL('../haskell/Pi/Codemode.hs', import.meta.url));
const digest = '9ef7e4c83f1f04d1e022e5b9dc04a49304b9dae6602fcbf4de7194c1c3907327';
const url = 'https://github.com/clothespin/pi-codemode-haskell/releases/download/runtime-9.0.2-1/ghc-linux-x64.tar.xz';
const limits = ['--as=2147483648', '--cpu=30', '--core=0', '--'];

// Apply limits before bwrap: the private runtime doesn't need the host's prlimit or libc.
export function sandboxArgs(source, runtime) {
  return [...limits, '/usr/bin/bwrap',
    '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
    ...(runtime ? ['--ro-bind', join(runtime, 'usr'), '/usr'] :
      ['--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib']),
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--size', '67108864', '--tmpfs', '/tmp',
    '--ro-bind', source, '/work/Main.hs', '--ro-bind', bridge, '/work/Pi/Codemode.hs',
    '--chdir', '/work', '--',
    ...(runtime ? ['/usr/lib/ghc/bin/ghc', '-B/usr/lib/ghc'] : ['/usr/bin/ghc']),
    '-ignore-dot-ghci', '-package-env', '-', '-package=aeson', 'Main.hs', '-e', 'main'];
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
    await exec('/usr/bin/prlimit', sandboxArgs(source, runtime), { cwd: dir, env: {}, timeout: 15000, signal });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function provision(cache, notify, signal, download = fetch) {
  const dest = join(cache, digest);
  if (existsSync(join(dest, 'usr/lib/ghc/bin/ghc'))) return dest;
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(cache, '.install-'));
  try {
    notify('Downloading the Haskell fallback runtime (35 MB)…', 'info');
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
  return existsSync('/usr/bin/ghc') || process.env.PATH?.split(':').some(p => existsSync(join(p, 'ghc')));
}

export function runtimeSelector(probeSystem = check, install = provision, hasCompiler = detected) {
  let usable = false;
  let warned = false;
  return async (notify, parent) => {
    if (process.platform !== 'linux') throw new Error('Haskell codemode requires Linux');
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
      if (e.code === 'ENOENT' || /^(prlimit:|bwrap: (?!execvp))/.test(reason)) throw new Error(`Check bubblewrap and prlimit: ${reason}`);
      if (process.arch !== 'x64') throw new Error(`Install system GHC with Aeson 2.x: ${reason}`);
      if (!warned && hasCompiler()) {
        notify(`Installed GHC failed the sandbox check. Check /usr/bin/ghc, Aeson 2.x and Template Haskell. Trying fallback. ${reason.slice(0, 400)}`, 'warning');
        warned = true;
      }
    }
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-codemode-haskell');
    return install(cache, notify, signal);
  };
}
