import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

if (process.platform === 'linux') {
  // npm installs extract packages under node_modules, where Node refuses to
  // strip TypeScript types. Transform the runtime modules through a local hook.
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.ts')) {
        const source = readFileSync(fileURLToPath(url), 'utf8');
        return { format: 'module', source: stripTypeScriptTypes(source), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { runtimeSelector } = await import('./runtime.ts');
    await runtimeSelector()((message) => console.warn(message));
  } catch (error) { console.warn(`Haskell setup will retry on first use: ${error.message}`); }
}
