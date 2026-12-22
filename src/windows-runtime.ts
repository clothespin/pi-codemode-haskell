import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse } from 'node:path';

export function windowsSandboxArgs(source, bridge, configured = process.env.PI_HASKELL_WINDOWS_RUNTIME, options = {}) {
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

export function startWindowsSandbox(exe, args) {
  const source = args[0];
  const env = Object.fromEntries(['APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'WINDIR']
    .flatMap(name => process.env[name] ? [[name, process.env[name]]] : []));
  const child = spawn(exe, args, { cwd: dirname(source), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let requested = false;
  return {
    child,
    kill() {
      if (requested || child.exitCode !== null || child.signalCode !== null) return;
      requested = true;
      // Let the launcher terminate and drain the job, then revoke the temporary ACL and remove the shared drive mapping if this was the last worker.
      try { writeFileSync(`${source}.cancel`, ''); }
      catch { child.kill(); return; }
      const backstop = setTimeout(() => child.kill(), 15_000).unref();
      child.once('close', () => clearTimeout(backstop));
    },
  };
}

export async function checkWindowsSandbox(exe, args, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
  signal.throwIfAborted();
  const { child, kill } = startWindowsSandbox(exe, args);
  let launchError;
  let stderr = '';
  child.on('error', error => { launchError = error; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk.slice(0, Math.max(0, 8192 - stderr.length)); });
  child.stdout.resume();
  child.stdin.on('error', () => {});
  child.stdin.end();
  signal.addEventListener('abort', kill, { once: true });
  if (signal.aborted) kill();
  try {
    const code = await new Promise(resolve => child.once('close', resolve));
    signal.throwIfAborted();
    if (launchError) throw launchError;
    if (code !== 0) throw new Error(stderr.trim() || `Windows sandbox exited ${code}`);
  } finally { signal.removeEventListener('abort', kill); }
}
