import { runtimeSelector } from './runtime.mjs';
if (process.platform === 'linux') {
  try { await runtimeSelector()((message) => console.warn(message)); }
  catch (error) { console.warn(`Haskell setup will retry on first use: ${error.message}`); }
}
