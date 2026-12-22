export interface HaskellResultInput {
  readonly output: readonly string[];
  readonly stderr: string;
  readonly error?: string;
  readonly elapsedMs: number;
}

/** The text the model reads for one Haskell script execution. */
export function formatHaskellResult(result: HaskellResultInput): string {
  return [
    `Haskell script ${result.error ? "failed" : "completed"} (${result.elapsedMs} ms)`,
    ...result.output,
    ...(result.stderr.trim() ? [`Diagnostics:\n${result.stderr.trimEnd()}`] : []),
    ...(result.error ? [`Script error: ${result.error}`] : []),
  ].join("\n");
}
