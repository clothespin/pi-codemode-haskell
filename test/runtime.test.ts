import { test, expect } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provision, runtimeInfo, runtimeSelector } from '../src/runtime.mjs';

test('working system GHC avoids downloads', async () => {
  const select = runtimeSelector(async () => {}, async () => { throw Error('unexpected download'); });
  expect(await select(console.warn)).toBeUndefined();
});

test('warns once, then switches back when system GHC recovers', async () => {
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

test('broken namespaces do not cause a compiler download', async () => {
  const select = runtimeSelector(async () => { throw Error('sandbox: unshare failed'); }, async () => '/cache');
  await expect(select(console.warn)).rejects.toThrow('unprivileged user namespaces');
});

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
});
