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
export function runtimeInfo(arch = process.arch) {
  const info = runtimes[arch];
  return info ? { ...info, url: `${releaseUrl}/${info.file}` } : null;
}
export const launcher = fileURLToPath(new URL(`../native/sandbox-${process.arch}`, import.meta.url));

export function sandboxArgs(source, runtime) {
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
    await exec(launcher, sandboxArgs(source, runtime), { cwd: dir, env: {}, timeout: 15000, signal });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function provision(cache, notify, signal, download = fetch) {
  const info = runtimeInfo();
  if (!info) throw new Error(`No fallback runtime for ${process.arch}; install system GHC with Aeson 2.x`);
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
      if (typeof e.code === 'string' || e.code === 125 || e.signal || reason.startsWith('sandbox:')) {
        throw new Error(`Cannot start Haskell sandbox. Check the launcher and unprivileged user namespaces: ${reason}`);
      }
      if (!runtimeInfo()) throw new Error(`Install system GHC with Aeson 2.x: ${reason}`);
      if (!warned && hasCompiler()) {
        notify(`Installed GHC failed the sandbox check. Check /usr/bin/ghc, Aeson 2.x and Template Haskell. Trying fallback. ${reason.slice(0, 400)}`, 'warning');
        warned = true;
      }
    }
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pi-codemode-haskell');
    return install(cache, notify, signal);
  };
}
