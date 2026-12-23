// The Pi.Codemode bridge talks to the host over the script's own stdout: one JSON object per line,
// each with an `op` (see haskell/Pi/Codemode.hs). Scripts also have their own stdout (`print`,
// `putStrLn`, `putStr`), so the host has to tell the two apart. A line is a protocol frame only if it
// is a JSON object whose keys are *exactly* those the bridge writes for its `op`; every other byte is
// the script's own output.

export type Frame = Record<string, unknown>;

/** The exact key set of each frame the bridge writes. */
const FRAME_KEYS: Readonly<Record<string, readonly string[]>> = {
  emit: ["op", "value"],
  call: ["args", "name", "op"],
  batch: ["calls", "op"],
  list: ["op"],
  describe: ["name", "op"],
};

/** Where a frame can begin: a quoted key the bridge uses first. aeson orders keys, so any of these may lead. */
const FRAME_START = /\{"(?:op|value|name|args|calls)":/g;

/** Candidates examined when recovering a frame from the tail of a line. */
const MAX_RECOVERY_ATTEMPTS = 64;

function asFrame(text: string): Frame | undefined {
  if (text.charCodeAt(0) !== 0x7b /* { */) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const frame = value as Frame;
  const op = frame.op;
  if (typeof op !== "string" || !Object.hasOwn(FRAME_KEYS, op)) return undefined;
  const expected = FRAME_KEYS[op];
  const keys = Object.keys(frame);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(frame, key)) ? frame : undefined;
}

export interface SplitLine {
  /** Script output on this line, ahead of any frame; empty when the line is only a frame. */
  readonly text: string;
  /** The protocol frame the line ends with, if any. */
  readonly frame?: Frame;
}

/**
 * Split one line of the script's stdout (without its newline) into script output and an optional
 * frame. A script that wrote text without a newline before calling the bridge produces a line like
 * `Loading...{"args":…,"op":"call"}`; the frame is recovered from its tail so the request is not lost.
 */
export function splitLine(line: string): SplitLine {
  const whole = asFrame(line);
  if (whole) return { text: "", frame: whole };
  if (line.endsWith("}")) {
    FRAME_START.lastIndex = 0;
    let attempts = 0;
    for (let match = FRAME_START.exec(line); match && attempts < MAX_RECOVERY_ATTEMPTS; match = FRAME_START.exec(line)) {
      if (match.index === 0) continue;
      attempts++;
      const frame = asFrame(line.slice(match.index));
      if (frame) return { text: line.slice(0, match.index), frame };
    }
  }
  return { text: line };
}

/**
 * What the script wrote to stdout, kept exactly as written and delivered as a single output entry.
 * Entries are joined with a newline downstream, so one trailing newline is left off here; every other
 * newline, blank line and unterminated tail is preserved. Bridge calls between writes do not break it up,
 * so `putStr "a" >> callTool … >> putStrLn "b"` is the line `ab`.
 */
export class ScriptText {
  private parts: string[] = [];
  private size = 0;

  /** Bytes held; used to stop runaway output early. */
  get bytes(): number { return this.size; }

  /** A complete line: the host's line reader consumed its newline. */
  addLine(text: string): void {
    this.parts.push(text, "\n");
    this.size += Buffer.byteLength(text) + 1;
  }

  /** Text with no newline after it (it shared its line with a bridge message or the end of the run). */
  addPartial(text: string): void {
    if (!text) return;
    this.parts.push(text);
    this.size += Buffer.byteLength(text);
  }

  /** Everything written since the last call, or undefined if nothing was. */
  take(): string | undefined {
    if (!this.parts.length) return undefined;
    const text = this.parts.join("");
    this.parts = [];
    this.size = 0;
    return text.endsWith("\n") ? text.slice(0, -1) : text;
  }
}
