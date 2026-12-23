import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'linux') {
  try {
    // npm installs extract packages under node_modules, where Node refuses to
    // strip TypeScript types. Transform the runtime modules through a local hook.
    // node:module is imported dynamically so older Node versions without
    // registerHooks/stripTypeScriptTypes fall into the catch below instead of
    // failing the install at link time.
    const { registerHooks, stripTypeScriptTypes } = await import('node:module');
    // Keep the experimental-feature notice for stripTypeScriptTypes out of install output.
    process.removeAllListeners('warning');
    process.on('warning', (warning) => { if (warning.name !== 'ExperimentalWarning') console.warn(warning); });
    registerHooks({
      load(url, context, nextLoad) {
        if (url.startsWith('file:') && url.endsWith('.ts')) {
          const source = readFileSync(fileURLToPath(url), 'utf8');
          return { format: 'module', source: stripTypeScriptTypes(source), shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
    const { runtimeSelector } = await import('./runtime.ts');
    await runtimeSelector()((message) => console.warn(message));
  } catch (error) { console.warn(`Haskell setup will retry on first use: ${error.message}`); }
}
