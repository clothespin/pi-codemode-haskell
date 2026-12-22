import { createNativeRunner } from './sandbox-core.ts';
import { launcher, sandboxArgs, hasPrecompiledBridge } from './runtime.ts';

export * from './sandbox-core.ts';

/** The Pi extension's runner: the bundled native launcher and bridge bundled with this package. */
export const runHaskell = createNativeRunner({ launcher, sandboxArgs, hasPrecompiledBridge });
