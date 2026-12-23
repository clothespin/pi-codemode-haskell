import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ScriptText, splitLine } from './protocol.ts';
import { startWindowsSandbox } from './windows-runtime.ts';

const MAX_FRAME = 1 << 20;
const MAX_OUTPUT = 64 << 10;
const MAX_SOURCE = 128 << 10;
const MAX_REQUESTS = 128;
// Every script gets a prelude: the pragmas scripts expect and the imports
// nearly every script needs, so models do not have to guess (and mis-guess)
// which modules aeson's types come from. The LINE pragmas map diagnostics back
// to the user's own line numbers; the prelude's own lines map to <prelude>.
const PRELUDE_PRAGMAS = [
  '{-# LANGUAGE OverloadedStrings #-}',
  '{-# LANGUAGE ExtendedDefaultRules #-}',
  '{-# LANGUAGE LambdaCase #-}',
  '{-# LANGUAGE TupleSections #-}',
  '{-# LANGUAGE BlockArguments #-}',
  '{-# LANGUAGE ScopedTypeVariables #-}',
  '{-# LANGUAGE MultiWayIf #-}',
  '{-# OPTIONS_GHC -Wno-unused-imports #-}',
];
const PRELUDE_IMPORTS = [
  'import Pi.Codemode',
  'import Data.Aeson',
  'import Data.Aeson.Types (parseEither, parseMaybe)',
  'import qualified Data.Aeson.KeyMap as KM',
  'import Data.Aeson.Key (Key, fromText, toText, fromString)',
  'import Data.Text (Text)',
  'import qualified Data.Text as T',
  'import qualified Data.Vector as V',
  'import Data.Foldable (toList)',
  'import Control.Monad (forM, forM_, when, unless, void, mplus, join)',
  'import Control.Applicative ((<|>))',
  'import Data.Maybe (fromMaybe, mapMaybe, catMaybes, listToMaybe, maybeToList)',
  'import Data.List (sort, sortOn, sortBy, find, partition, intercalate, groupBy, isPrefixOf, isSuffixOf, isInfixOf, elemIndex, nub)',
  'import Data.Char (isDigit, isAlpha, isSpace, isAlphaNum, toLower, toUpper, digitToInt)',
  'import Data.Either (partitionEithers, lefts, rights, isRight, isLeft, fromRight, fromLeft)',
  'import Data.Function (on)',
  'import qualified Data.Map.Strict as Map',
  'import Text.Printf (printf)',
];

/** Nested block-comment depth after scanning one line. */
function scanBlockComment(line: string, depth: number): number {
  let i = 0;
  while (i < line.length) {
    if (line.startsWith('{-', i)) { depth++; i += 2; }
    else if (line.startsWith('-}', i)) { depth = Math.max(0, depth - 1); i += 2; }
    else i++;
  }
  return depth;
}

/**
 * The number of leading lines that must stay ahead of the prelude's imports:
 * blank lines, comments, file-header pragmas, and a module header. Practically
 * every script has none of these, so the prelude goes straight at the top.
 */
function headerLength(lines: readonly string[]): number {
  let i = 0;
  let blockDepth = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (blockDepth > 0) {
      blockDepth = scanBlockComment(line, blockDepth);
      i++;
      continue;
    }
    const trimmed = line.trimStart();
    if (trimmed === '' || trimmed.startsWith('--')) { i++; continue; }
    if (trimmed.startsWith('{-#')) {
      // A file-header pragma, possibly spanning lines.
      while (!lines[i]!.includes('#-}') && i + 1 < lines.length) i++;
      i++;
      continue;
    }
    if (trimmed.startsWith('{-')) {
      blockDepth = scanBlockComment(line, 0);
      i++;
      continue;
    }
    if (/^module\s/.test(trimmed)) {
      // Module header, possibly spanning lines until `where`.
      while (!/\bwhere\b/.test(lines[i]!) && i + 1 < lines.length) i++;
      i++;
      continue;
    }
    break;
  }
  return i;
}

/**
 * User source with the prelude prepended; line numbers still point at the user's own code. The virtual
 * filename is deliberately not "Main.hs": GHC prints a diagnostic's source excerpt by reading the
 * physical file at the reported line, which would otherwise show prelude lines instead of the user's.
 */
export function preludeSource(code: string): string {
  const lines = code.split('\n');
  const head = headerLength(lines);
  const out = [...PRELUDE_PRAGMAS, '{-# LINE 1 "script.hs" #-}', ...lines.slice(0, head)];
  out.push('{-# LINE 1 "<prelude>" #-}', ...PRELUDE_IMPORTS);
  out.push(`{-# LINE ${head + 1} "script.hs" #-}`, ...lines.slice(head));
  return out.join('\n');
}
export const MAX_CONCURRENT_CALLS = 128;
export const DEFAULT_TIMEOUT = 30_000;

export type RequestHandler = (request: Record<string, unknown>, signal: AbortSignal) => Promise<object>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type SandboxOptions = { interactive?: boolean; bridge?: string; workDir?: string };
type SandboxLauncher = (source: string, runtime?: string, options?: SandboxOptions) => {
  child: ChildProcessWithoutNullStreams;
  kill: () => void;
};

interface JobResult {
  output: string[];
  stderr: string;
  error?: string;
  requestsTruncated: boolean;
}

const PROMPT_LINE = "__PI_GHCIDONE__";
const PROMPT_COMMAND = String.raw`:set prompt "\n__PI_GHCIDONE__\n"`;
const RESULT_PREFIX = "\x1ePI_RESULT\t";
const RUN_EXPR = String.raw`PiEnv.getEnvironment >>= (\__env -> PiE.finally (PiE.try main :: IO (Either PiE.SomeException ())) (do { __now <- PiEnv.getEnvironment; mapM_ (PiEnv.unsetEnv . fst) [__x | __x <- __now, lookup (fst __x) __env /= Just (snd __x)]; mapM_ (\(__k, __v) -> PiEnv.setEnv __k __v) __env }) >>= \__r -> case __r of { Left __e -> PiIO.hPutStrLn PiIO.stderr ("Main: " ++ PiE.displayException __e) >> putStrLn "\x1ePI_RESULT\tERR"; Right () -> putStrLn "\x1ePI_RESULT\tOK" })`;

function haskellString(value: string): string {
  return JSON.stringify(value);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function abortedJob(signal: AbortSignal): JobResult {
  return { output: [], stderr: "", error: errorMessage(signal.reason), requestsTruncated: false };
}

class WorkerStartError extends Error {}
class WorkerUnsupportedError extends Error {}

class LineChannel {
  private buffer = "";
  private lines: string[] = [];
  private waiter?: (line: string | null) => void;
  private closed = false;

  constructor(stream: NodeJS.ReadableStream) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => this.push(chunk));
    stream.on("end", () => this.close());
    stream.on("close", () => this.close());
    stream.on("error", () => this.close());
  }

  private push(chunk: string) {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.lines.push(line);
    }
    this.flush();
  }

  private flush() {
    if (!this.waiter) return;
    if (this.lines.length) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(this.lines.shift()!);
    } else if (this.closed) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter(null);
    }
  }

  nextLine(): Promise<string | null> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => { this.waiter = resolve; });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.buffer.length) {
      let line = this.buffer;
      this.buffer = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.lines.push(line);
    }
    this.flush();
  }
}

const liveWorkers = new Set<GhciWorker>();
let exitHookInstalled = false;
function trackWorker(worker: GhciWorker) {
  liveWorkers.add(worker);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const w of liveWorkers) w.killNow();
    });
  }
}

class GhciWorker {
  readonly child: ChildProcessWithoutNullStreams;
  readonly dir: string;
  readonly source: string;
  readonly loadPath: string;
  readonly resetCwd: string;
  readonly cleanupDir: string;
  readonly jobSource: string;
  readonly lines: LineChannel;
  healthy = true;
  closed = false;
  private readonly killChild: () => void;
  private exitCode: number | null = null;
  private spawnError: Error | undefined;
  private readonly childClosed: Promise<void>;
  private collecting = false;
  private stderrBytes = 0;
  private stderrParts = "";
  private stderrTruncated = false;
  private stderrDecoder = new TextDecoder();
  private needsCleanup = false;
  private refCount = 0;
  private disposed = false;

  private constructor(startSandbox: SandboxLauncher, dir: string, source: string, runtime: string | undefined, code: string, hasPrecompiled: (runtime: string | undefined) => boolean) {
    this.dir = dir;
    this.source = source;
    const win = process.platform === "win32";
    const darwin = process.platform === "darwin";
    const winRoot = win ? join(dir, "win") : "";
    this.loadPath = win || darwin ? "../Main.hs" : "Main.hs";
    this.resetCwd = win ? join(winRoot, "input", "scratch") : darwin ? join(dir, "work", "tmp") : "/work";
    this.cleanupDir = win ? join(winRoot, "input", "scratch") : darwin ? join(dir, "work", "tmp") : "/tmp";
    this.jobSource = win ? join(winRoot, "input", "Main.hs") : darwin ? join(dir, "work", "Main.hs") : source;
    const options: SandboxOptions = { interactive: true };
    if (hasPrecompiled(runtime)) options.bridge = "";
    if (win) options.workDir = winRoot;
    const { child, kill } = startSandbox(source, runtime, options);
    this.child = child;
    this.killChild = kill;
    this.lines = new LineChannel(child.stdout);
    child.stderr.on("data", (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on("error", () => { /* The worker can exit while a reply is being written. */ });
    child.on("error", (error) => {
      this.spawnError = error;
      this.closed = true;
      this.lines.close();
    });
    this.childClosed = new Promise((resolve) => {
      child.once("close", (code) => {
        this.exitCode = code;
        this.closed = true;
        this.lines.close();
        resolve();
      });
    });
    // Bun counts ref()/unref() calls instead of toggling a boolean, so establish
    // an unref'd idle baseline once; jobs ref the handles while active.
    this.unref();
    trackWorker(this);
  }

  static async start(startSandbox: SandboxLauncher, code: string, runtime: string | undefined, signal: AbortSignal, hasPrecompiled: (runtime: string | undefined) => boolean): Promise<GhciWorker> {
    const dir = await mkdtemp(join(tmpdir(), "pi-haskell-"));
    const source = join(dir, "Main.hs");
    try {
      await writeFile(source, preludeSource(code), { mode: 0o600 });
      signal.throwIfAborted();
      const worker = new GhciWorker(startSandbox, dir, source, runtime, code, hasPrecompiled);
      worker.ref();
      try {
        worker.send(PROMPT_COMMAND);
        await worker.readUntilPrompt(signal);
        worker.unref();
        return worker;
      } catch (e) {
        const message = errorMessage(e);
        worker.unref();
        worker.killNow();
        worker.healthy = false;
        if (signal.aborted) throw signal.reason;
        throw new WorkerStartError(message);
      }
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
  }

  private exitedError(): Error {
    const detail = this.spawnError?.message ?? (this.exitCode !== null ? `Haskell worker exited ${this.exitCode}` : "Haskell worker closed");
    return new Error(detail);
  }

  ref() {
    this.refCount++;
    this.child.ref?.();
    (this.child.stdout as unknown as { ref?: () => void }).ref?.();
    this.child.stderr.ref?.();
    (this.child.stdin as unknown as { ref?: () => void }).ref?.();
  }

  unref() {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount > 0) return;
    this.child.unref?.();
    (this.child.stdout as unknown as { unref?: () => void }).unref?.();
    this.child.stderr.unref?.();
    (this.child.stdin as unknown as { unref?: () => void }).unref?.();
  }

  killNow() {
    if (this.disposed) return;
    this.disposed = true;
    this.healthy = false;
    liveWorkers.delete(this);
    try { this.killChild(); } catch { /* The worker may already have exited. */ }
  }

  async dispose() {
    this.killNow();
    const limit = process.platform === "win32" ? 15_000 : 1000;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, limit);
      this.childClosed.then(() => { clearTimeout(timer); resolve(); });
    });
    try {
      await rm(this.dir, { recursive: true, force: true });
    } catch (e) {
      if (process.platform !== "win32") throw e;
    }
  }

  private send(line: string) {
    if (this.closed || this.child.stdin.destroyed) throw this.exitedError();
    this.child.stdin.write(line + "\n");
  }

  private async settle() {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  private onStderr(chunk: Buffer) {
    if (!this.collecting) return;
    const part = chunk.subarray(0, Math.max(0, 8192 - this.stderrBytes));
    this.stderrBytes += chunk.length;
    if (part.length) this.stderrParts += this.stderrDecoder.decode(part, { stream: true });
    if (this.stderrBytes > 8192) this.stderrTruncated = true;
  }

  private beginCapture() {
    this.collecting = true;
    this.stderrBytes = 0;
    this.stderrParts = "";
    this.stderrTruncated = false;
    this.stderrDecoder = new TextDecoder();
  }

  private endCapture(): string {
    if (this.collecting) {
      this.collecting = false;
      this.stderrParts += this.stderrDecoder.decode();
    }
    return this.stderrParts + (this.stderrTruncated ? "\n[Diagnostics truncated]" : "");
  }

  private async readUntilPrompt(signal: AbortSignal): Promise<string[]> {
    const lines: string[] = [];
    while (true) {
      const line = await abortable(this.lines.nextLine(), signal);
      if (line === null) throw this.exitedError();
      if (line === PROMPT_LINE) return lines;
      if (line === "") continue;
      lines.push(line);
    }
  }

  private async command(line: string, signal: AbortSignal): Promise<string[]> {
    this.send(line);
    return this.readUntilPrompt(signal);
  }

  private async writeSource(code: string) {
    const content = preludeSource(code);
    if (process.platform === "win32") {
      await writeFile(this.jobSource, content);
    } else if (process.platform === "darwin") {
      try { await chmod(this.jobSource, 0o600); } catch { /* The launcher creates it before the prompt. */ }
      await writeFile(this.jobSource, content, { mode: 0o600 });
      await chmod(this.jobSource, 0o444);
    } else {
      await writeFile(this.source, content);
    }
  }

  private async cleanup(signal: AbortSignal) {
    await this.command("import qualified System.Directory as PiCodemodeDir", signal);
    const expression = `PiCodemodeDir.getTemporaryDirectory >>= (\\__tmp -> PiCodemodeDir.setCurrentDirectory __tmp >> (PiCodemodeDir.listDirectory "." >>= mapM_ PiCodemodeDir.removePathForcibly) >> PiCodemodeDir.setCurrentDirectory ${haskellString(this.cleanupDir)} >> (PiCodemodeDir.listDirectory "." >>= mapM_ PiCodemodeDir.removePathForcibly) >> PiCodemodeDir.setCurrentDirectory ${haskellString(this.resetCwd)})`;
    await this.command(expression, signal);
  }

  private async childrenOf(pid: number): Promise<number[]> {
    try {
      const text = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
      return text.trim() ? text.trim().split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    } catch {
      return [];
    }
  }

  private async killStrays() {
    if (process.platform !== "linux" || !this.child.pid) return;
    const stack: number[] = [];
    for (const inner of await this.childrenOf(this.child.pid)) stack.push(inner);
    const seen = new Set<number>();
    while (stack.length) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      for (const child of await this.childrenOf(pid)) {
        stack.push(child);
        try { process.kill(child, "SIGKILL"); } catch { /* Already exited. */ }
      }
    }
  }

  async run(code: string, handler: RequestHandler, signal: AbortSignal): Promise<JobResult> {
    const output: string[] = [];
    let bytes = 0;
    let truncated = false;
    let requests = 0;
    let stderr = "";
    let error: string | undefined;
    const emit = (value: unknown) => {
      if (truncated) return;
      const line = typeof value === "string" ? value : JSON.stringify(value);
      const buffer = Buffer.from(line);
      if (output.length) bytes++;
      const remaining = MAX_OUTPUT - bytes;
      if (remaining >= 0) {
        const prefix = buffer.subarray(0, remaining);
        output.push(new TextDecoder("utf8", { ignoreBOM: true }).decode(prefix, { stream: true }));
      }
      bytes += buffer.length;
      truncated = bytes > MAX_OUTPUT;
    };
    // What the script itself writes to stdout (print, putStrLn, putStr) is output, delivered in order with emit.
    // It stays one continuous stream across bridge calls and is only cut where an emit needs ordering.
    const scriptText = new ScriptText();
    const flushText = () => {
      const text = scriptText.take();
      if (text === undefined) return;
      emit(text);
      if (truncated) throw new Error("Haskell output exceeds 64 KiB");
    };
    try {
      signal.throwIfAborted();
      await this.writeSource(code);
      this.beginCapture();
      if (this.needsCleanup) await this.cleanup(signal);
      const loadOut = await this.command(`:load ${this.loadPath}`, signal);
      await this.settle();
      const loaded = loadOut.some((line) => line.trim().startsWith("Ok,"));
      if (!loaded) {
        this.needsCleanup = true;
        error = "Compilation failed";
        stderr = this.endCapture();
        await this.killStrays();
        return { output, stderr, error, requestsTruncated: truncated };
      }
      await this.command("import qualified Control.Exception as PiE", signal);
      await this.command("import qualified System.IO as PiIO", signal);
      await this.command("import qualified System.Environment as PiEnv", signal);
      this.send(RUN_EXPR);
      let status: "ok" | "err" | undefined;
      let resultSeen = false;
      while (true) {
        const line = await abortable(this.lines.nextLine(), signal);
        if (line === null) throw this.exitedError();
        if (line === PROMPT_LINE) { flushText(); break; }
        // The result marker can follow script text that had no newline, so look for it anywhere in the line.
        const marker = line.indexOf(RESULT_PREFIX);
        if (marker !== -1) {
          if (marker > 0) scriptText.addPartial(line.slice(0, marker));
          flushText();
          const value = line.slice(marker + RESULT_PREFIX.length).trim();
          if (value === "OK") status = "ok";
          else if (value === "ERR") status = "err";
          resultSeen = true;
          continue;
        }
        // After the result only GHCi's prompt padding remains.
        if (resultSeen) continue;
        if (Buffer.byteLength(line) > MAX_FRAME) throw new Error("Haskell output line exceeds 1 MiB");
        const { text, frame: request } = splitLine(line);
        if (!request) {
          scriptText.addLine(text);
          if (scriptText.bytes > MAX_OUTPUT) flushText();
          continue;
        }
        // Text ahead of a frame on its line had no newline, so it continues after the call returns.
        if (text) scriptText.addPartial(text);
        if (request.op === "emit") {
          flushText();
          if (!("value" in request)) throw new Error("Missing emit value");
          emit(request.value);
          if (truncated) throw new Error("Haskell output exceeds 64 KiB");
          continue;
        }
        let run: () => Promise<object>;
        if (request.op === "batch") {
          const calls: unknown = request.calls;
          if (!Array.isArray(calls) || !calls.every(object)) throw new Error("Expected a list of tool calls");
          requests += calls.length || 1;
          run = () => executeBatch(calls, handler, signal);
        } else {
          requests++;
          run = () => handler(request, signal);
        }
        if (requests > MAX_REQUESTS) throw new Error("Exceeded 128 tool and discovery requests");
        signal.throwIfAborted();
        const reply = await abortable(run(), signal);
        let frame = JSON.stringify(reply);
        if (Buffer.byteLength(frame) > MAX_FRAME) frame = JSON.stringify({ error: "Pi reply exceeds 1 MiB; narrow the request" });
        await abortable(new Promise<void>((resolve, reject) => {
          this.child.stdin.write(frame + "\n", (e) => e ? reject(e) : resolve());
        }), signal);
      }
      await this.settle();
      this.needsCleanup = true;
      if (status === "err") error = "Haskell script failed";
      else if (!status) error = "Haskell script failed";
      stderr = this.endCapture();
      if (status === "ok") error = undefined;
      await this.killStrays();
      return { output, stderr, error, requestsTruncated: truncated };
    } catch (e) {
      const reason = signal.aborted ? signal.reason : e;
      this.healthy = false;
      let captured = "";
      try { captured = this.endCapture(); } catch { /* Keep partial diagnostics. */ }
      const unsent = scriptText.take();
      if (unsent !== undefined) emit(unsent);
      return {
        output,
        stderr: captured || stderr,
        error: errorMessage(reason),
        requestsTruncated: truncated,
      };
    }
  }
}

async function executeBatch(calls: Record<string, unknown>[], handler: RequestHandler, signal: AbortSignal) {
  const replies: object[] = new Array(calls.length);
  let next = 0;
  let failed = false;
  async function worker() {
    try {
      while (!failed && next < calls.length) {
        signal.throwIfAborted();
        const i = next++;
        const { name, args } = calls[i];
        replies[i] = await handler({ op: "call", name, args }, signal);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_CALLS, calls.length) }, worker));
  return { value: replies };
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([promise, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

function createLegacyRunner(startSandbox: SandboxLauncher, checkPlatform: () => void) {
  return async (code: string, handler: RequestHandler, parent?: AbortSignal, timeout = DEFAULT_TIMEOUT, runtime?: string) => {
    const output: string[] = [];
    let bytes = 0;
    let truncated = false;
    const started = Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort(new Error("Cancelled"));
    const timer = setTimeout(() => controller.abort(new Error("Script deadline exceeded")), timeout);
    parent?.addEventListener("abort", abort, { once: true });
    if (parent?.aborted) abort();
    let dir: string | undefined;
    let stderr = "";
    let error: string | undefined;

    function emit(value: unknown) {
      if (truncated) return;
      const line = typeof value === "string" ? value : JSON.stringify(value);
      const buffer = Buffer.from(line);
      // Separators count between emissions, not after the last one.
      if (output.length) bytes++;
      const remaining = MAX_OUTPUT - bytes;
      if (remaining >= 0) {
        const prefix = buffer.subarray(0, remaining);
        output.push(new TextDecoder("utf8", { ignoreBOM: true }).decode(prefix, { stream: true }));
      }
      bytes += buffer.length;
      truncated = bytes > MAX_OUTPUT;
    }

    // What the script itself writes to stdout (print, putStrLn, putStr) is output, delivered in order with emit.
    // It stays one continuous stream across bridge calls and is only cut where an emit needs ordering.
    const scriptText = new ScriptText();
    function flushText() {
      const text = scriptText.take();
      if (text === undefined) return;
      emit(text);
      if (truncated) throw new Error("Haskell output exceeds 64 KiB");
    }

    try {
      signal.throwIfAborted();
      checkPlatform();
      if (Buffer.byteLength(code) > MAX_SOURCE) throw new Error("Haskell source exceeds 128 KiB");
      dir = await mkdtemp(join(tmpdir(), "pi-haskell-"));
      const source = join(dir, "Main.hs");
      await writeFile(source, preludeSource(code), { mode: 0o600 });
      signal.throwIfAborted();

      // Both compilation and execution happen inside the sandbox, including TH and GHC plugins.
      const { child, kill } = startSandbox(source, runtime);
      let launchError: Error | undefined;
      child.on("error", (e) => { launchError = e; });
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      signal.addEventListener("abort", kill, { once: true });
      if (signal.aborted) kill();
      child.stdin.on("error", () => { /* An exiting script can close its input early. */ });
      const decoder = new TextDecoder();
      let diagnosticBytes = 0;
      child.stderr.on("data", (chunk: Buffer) => {
        const part = chunk.subarray(0, Math.max(0, 8192 - diagnosticBytes));
        diagnosticBytes += chunk.length;
        if (part.length) stderr += decoder.decode(part, { stream: true });
      });
      let requests = 0;
      let pending = Buffer.alloc(0);
      try {
        for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
          signal.throwIfAborted();
          let start = 0;
          while (start < chunk.length) {
            const end = chunk.indexOf(10, start);
            const part = chunk.subarray(start, end === -1 ? chunk.length : end);
            if (pending.length + part.length > MAX_FRAME) throw new Error("Haskell output line exceeds 1 MiB");
            pending = pending.length ? Buffer.concat([pending, part]) : part;
            if (end === -1) break;
            const line = pending.toString("utf8").replace(/\r$/, "");
            pending = Buffer.alloc(0);
            start = end + 1;
            const { text, frame: request } = splitLine(line);
            if (!request) {
              scriptText.addLine(text);
              if (scriptText.bytes > MAX_OUTPUT) flushText();
              continue;
            }
            // Text ahead of a frame on its line had no newline, so it continues after the call returns.
            if (text) scriptText.addPartial(text);
            if (request.op === "emit") {
              flushText();
              if (!("value" in request)) throw new Error("Missing emit value");
              emit(request.value);
              if (truncated) throw new Error("Haskell output exceeds 64 KiB");
              continue;
            }
            let run: () => Promise<object>;
            if (request.op === "batch") {
              const calls: unknown = request.calls;
              if (!Array.isArray(calls) || !calls.every(object)) throw new Error("Expected a list of tool calls");
              requests += calls.length || 1;
              run = () => executeBatch(calls, handler, signal);
            } else {
              requests++;
              run = () => handler(request, signal);
            }
            if (requests > MAX_REQUESTS) throw new Error("Exceeded 128 tool and discovery requests");
            signal.throwIfAborted();
            const reply = await abortable(run(), signal);
            let frame = JSON.stringify(reply);
            if (Buffer.byteLength(frame) > MAX_FRAME) frame = JSON.stringify({ error: "Pi reply exceeds 1 MiB; narrow the request" });
            await abortable(new Promise<void>((resolve, reject) => {
              child.stdin.write(frame + "\n", (e) => e ? reject(e) : resolve());
            }), signal);
          }
        }
        // Output after the last frame, including a final line without a newline.
        if (pending.length) scriptText.addPartial(pending.toString("utf8").replace(/\r$/, ""));
        pending = Buffer.alloc(0);
        flushText();
        const status = await closed;
        signal.throwIfAborted();
        if (launchError) throw launchError;
        if (status !== 0) throw new Error(`Haskell sandbox exited ${status ?? "after a signal"}`);
      } finally {
        kill();
        await closed;
        signal.removeEventListener("abort", kill);
        stderr += decoder.decode();
        if (diagnosticBytes > 8192) stderr += "\n[Diagnostics truncated]";
      }
    } catch (e) {
      const unsent = scriptText.take();
      if (unsent !== undefined) emit(unsent);
      error = (signal.aborted ? signal.reason : e) instanceof Error
        ? (signal.aborted ? signal.reason : e).message : String(signal.aborted ? signal.reason : e);
    } finally {
      clearTimeout(timer);
      controller.abort();
      parent?.removeEventListener("abort", abort);
      if (dir) await rm(dir, { recursive: true, force: true });
    }
    return { output, stderr, error, elapsedMs: Date.now() - started, requestsTruncated: truncated };
  };
}

export function createHaskellRunner(
  startSandbox: SandboxLauncher,
  checkPlatform: () => void = () => {},
  options: {
    interactive?: boolean;
    supportsInteractive?: () => boolean | Promise<boolean>;
    hasPrecompiledBridge?: (runtime: string | undefined) => boolean;
  } = {},
) {
  const hasPrecompiled = options.hasPrecompiledBridge ?? (() => false);
  const legacy = createLegacyRunner(startSandbox, checkPlatform);
  if (!options.interactive) return legacy;

  let worker: GhciWorker | undefined;
  let workerRuntime: string | undefined;
  let workerUnsupported = false;
  let supported: boolean | undefined;
  let queue: Promise<void> = Promise.resolve();

  const runOnWorker = async (code: string, handler: RequestHandler, signal: AbortSignal, runtime: string | undefined): Promise<JobResult> => {
    if (worker && (worker.closed || !worker.healthy || workerRuntime !== runtime)) {
      const old = worker;
      worker = undefined;
      void old.dispose();
    }
    if (!worker) {
      try {
        worker = await GhciWorker.start(startSandbox, code, runtime, signal, hasPrecompiled);
      } catch (e) {
        if (e instanceof WorkerStartError) throw new WorkerUnsupportedError(e.message);
        throw e;
      }
      workerRuntime = runtime;
    }
    const current = worker;
    current.ref();
    try {
      const result = await current.run(code, handler, signal);
      if (!current.healthy || current.closed) {
        if (worker === current) worker = undefined;
        void current.dispose();
      }
      return result;
    } finally {
      current.unref();
    }
  };

  return async (code: string, handler: RequestHandler, parent?: AbortSignal, timeout = DEFAULT_TIMEOUT, runtime?: string) => {
    if (supported === undefined) {
      try {
        supported = options.supportsInteractive ? await options.supportsInteractive() : true;
      } catch {
        supported = false;
      }
      if (!supported) workerUnsupported = true;
    }
    if (workerUnsupported) return legacy(code, handler, parent, timeout, runtime);
    const started = Date.now();
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort(new Error("Cancelled"));
    const timer = setTimeout(() => controller.abort(new Error("Script deadline exceeded")), timeout);
    parent?.addEventListener("abort", abort, { once: true });
    if (parent?.aborted) abort();
    const job = queue.then(async (): Promise<JobResult> => {
      if (signal.aborted) return abortedJob(signal);
      try {
        checkPlatform();
        if (Buffer.byteLength(code) > MAX_SOURCE) throw new Error("Haskell source exceeds 128 KiB");
        return await runOnWorker(code, handler, signal, runtime);
      } catch (e) {
        if (e instanceof WorkerUnsupportedError) throw e;
        if (signal.aborted) return abortedJob(signal);
        return { output: [], stderr: "", error: errorMessage(e), requestsTruncated: false };
      }
    });
    queue = job.then(() => undefined, () => undefined);
    try {
      let result: JobResult;
      try {
        result = await job;
      } catch (e) {
        if (e instanceof WorkerUnsupportedError && !signal.aborted) {
          workerUnsupported = true;
          clearTimeout(timer);
          parent?.removeEventListener("abort", abort);
          const remaining = Math.max(1, timeout - (Date.now() - started));
          const fallback = await legacy(code, handler, parent, remaining, runtime);
          return { ...fallback, elapsedMs: Date.now() - started };
        }
        throw e;
      }
      return { ...result, elapsedMs: Date.now() - started };
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    }
  };
}

export interface NativeSandboxRuntime {
  readonly launcher: string;
  sandboxArgs(source: string, runtime?: string, options?: SandboxOptions): string[];
  hasPrecompiledBridge(runtime: string | undefined): boolean;
}

/** The sandboxed Haskell runner over a given native launcher, for Pi and for the Pi Roam worker facet. */
export function createNativeRunner(runtime: NativeSandboxRuntime) {
  return createHaskellRunner((source, runtimeDir, options) => {
    const args = runtime.sandboxArgs(source, runtimeDir, options);
    if (process.platform === "win32") return startWindowsSandbox(runtime.launcher, args);
    const child = spawn(runtime.launcher, args, { cwd: dirname(source), env: {}, stdio: ["pipe", "pipe", "pipe"] });
    return {
      child,
      kill() {
        if (process.platform === "freebsd") {
          try { process.kill(child.pid!, "SIGTERM"); } catch { child.kill("SIGKILL"); }
          const backstop = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } }, 10_000).unref();
          child.once("close", () => clearTimeout(backstop));
          return;
        }
        try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      },
    };
  }, () => {
    if (!["linux", "darwin", "win32", "freebsd"].includes(process.platform)) throw new Error("Haskell codemode requires Linux, macOS, interactive Windows x64, or FreeBSD");
  }, {
    interactive: true,
    hasPrecompiledBridge: runtime.hasPrecompiledBridge,
    supportsInteractive: () => process.platform !== "freebsd" && spawnSync(runtime.launcher, ["--probe-interactive"], { timeout: 2000, stdio: "ignore" }).status === 0,
  });
}
