import { test, expect } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { darwinPackageDb, provision, runtimeInfo, runtimeSelector } from '../src/runtime.mjs';

test('working system GHC avoids downloads', async () => {
  const select = runtimeSelector(async () => {}, async () => { throw Error('unexpected download'); });
  expect(await select(console.warn)).toBeUndefined();
});

test.if(process.platform === 'linux')('warns once, then switches back when system GHC recovers', async () => {
  let attempts = 0;
  const warnings: string[] = [];
  const select = runtimeSelector(async () => {
    if (++attempts < 3) throw Error('Aeson missing');
  }, async () => '/cache', () => true);
  const notify = (msg: string) => warnings.push(msg);
  expect(await select(notify)).toBe('/cache');
  expect(await select(notify)).toBe('/cache');
  expect(await select(notify)).toBeUndefined();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('Aeson missing');
});

test('sandbox failures report the platform-specific launcher requirements', async () => {
  const select = runtimeSelector(async () => { throw Error('sandbox: failed'); }, async () => '/cache');
  await expect(select(console.warn)).rejects.toThrow(process.platform === 'darwin' ? 'Seatbelt' : process.platform === 'win32' ? 'Windows GHC sandbox check failed' : 'unprivileged user namespaces');
});

test('macOS selects only Aeson 2.x databases for the current GHC, including hashed stores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cabal-test-'));
  async function add(store: string, compiler: string, version: string) {
    const db = join(store, compiler, 'package.db');
    await mkdir(db, { recursive: true });
    await writeFile(join(db, 'abbreviated.conf'), `name:    aeson\nversion: ${version}\n`);
    return db;
  }
  try {
    const stores = [join(dir, 'old'), join(dir, 'Application Support', 'cabal', 'store')];
    await add(stores[0], 'ghc-9.14.10', '2.3.3.0');
    await add(stores[0], 'ghc-9.14.1', '1.5.6.0');
    expect(darwinPackageDb('9.14.1', stores)).toBe('');
    const hashed = await add(stores[1], 'ghc-9.14.1-caf8', '2.3.3.0');
    expect(darwinPackageDb('9.14.1', stores)).toBe(hashed);
    const exact = await add(stores[1], 'ghc-9.14.1', '2.2.0.0');
    expect(darwinPackageDb('9.14.1', stores)).toBe(exact);
  } finally { await rm(dir, { recursive: true }); }
});

if (process.platform === 'darwin') {
  test('macOS retries discovery after a failed compiler check without downloading', async () => {
    const select = runtimeSelector(undefined, async () => { throw Error('unexpected download'); });
    const dir = await mkdtemp(join(tmpdir(), 'ghc-test-'));
    const path = process.env.PATH;
    try {
      await writeFile(join(dir, 'ghc'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      process.env.PATH = `${dir}:${path}`;
      await expect(select(console.warn)).rejects.toThrow('Could not query GHC');
    } finally {
      process.env.PATH = path;
      await rm(dir, { recursive: true });
    }
    expect(await select(console.warn)).toBeUndefined();
  }, 20000);
}

if (process.platform === 'linux') {
  test('bad checksum is rejected before extraction and leaves no cache entry', async () => {
    const cache = await mkdtemp(join(tmpdir(), 'ghc-test-'));
    try {
      await expect(provision(cache, () => {}, undefined, async () => new Response('bad'))).rejects.toThrow('checksum');
      expect(await readdir(cache)).toEqual([]);
    } finally { await rm(cache, { recursive: true }); }
  });
}

test('uses a verified runtime asset for each supported architecture', () => {
  for (const arch of ['x64', 'arm64']) {
    const info = runtimeInfo('linux', arch);
    expect(info.file).toBe(`ghc-linux-${arch}.tar.xz`);
    expect(info.url).toEndWith(`/runtime-9.0.2-2/${info.file}`);
    expect(info.digest).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(runtimeInfo('linux', 'riscv64')).toBeNull();
  expect(runtimeInfo('darwin', 'arm64')).toBeNull();
  expect(runtimeInfo('darwin', 'x64')).toBeNull();
});
