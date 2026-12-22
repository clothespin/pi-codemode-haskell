import { fileURLToPath } from 'node:url';
import { createRuntime, launcherFileName } from './runtime-core.ts';

const bridge = fileURLToPath(new URL('../haskell/Pi/Codemode.hs', import.meta.url));
export const launcher = process.platform === 'freebsd'
  ? (process.env.PI_HASKELL_FREEBSD_BROKER || '/var/lib/pi-codemode/broker')
  : fileURLToPath(new URL(`../native/${launcherFileName()}`, import.meta.url));

const runtime = createRuntime({ launcher, bridge });

export { darwinPackageDb, hasPrecompiledBridge, launcherFileName, runtimeInfo } from './runtime-core.ts';
export const sandboxArgs = runtime.sandboxArgs;
export const provision = runtime.provision;
export const runtimeSelector = runtime.runtimeSelector;
