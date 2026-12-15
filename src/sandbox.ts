import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("../haskell/Pi/Codemode.hs", import.meta.url));
const MAX_FRAME = 1 << 20;
const MAX_OUTPUT = 64 << 10;
const MAX_SOURCE = 128 << 10;
const MAX_REQUESTS = 128;
export const MAX_CONCURRENT_CALLS = 4;
export const DEFAULT_TIMEOUT = 30_000;

export type RequestHandler = (request: Record<string, unknown>, signal: AbortSignal) => Promise<object>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function runHaskell(code: string, handler: RequestHandler, parent?: AbortSignal, timeout = DEFAULT_TIMEOUT) {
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

  try {
    signal.throwIfAborted();
    if (process.platform !== "linux") throw new Error("Haskell codemode requires Linux and bubblewrap");
    if (Buffer.byteLength(code) > MAX_SOURCE) throw new Error("Haskell source exceeds 128 KiB");
    dir = await mkdtemp(join(tmpdir(), "pi-haskell-"));
    const source = join(dir, "Main.hs");
    await writeFile(source, code, { mode: 0o600 });
    signal.throwIfAborted();

    // Both compilation and execution happen inside the sandbox, including TH and GHC plugins.
    const child = spawn("/usr/bin/bwrap", [
      "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
      "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
      "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
      "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
      "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib", "/lib64", "--proc", "/proc", "--dev", "/dev",
      "--size", "67108864", "--tmpfs", "/tmp",
      "--ro-bind", source, "/work/Main.hs", "--ro-bind", bridge, "/work/Pi/Codemode.hs",
      "--chdir", "/work", "--", "/usr/bin/prlimit", "--as=2147483648", "--cpu=30", "--core=0", "--",
      "/usr/bin/runghc", "-ignore-dot-ghci", "-package-env", "-", "-package=aeson", "Main.hs",
    ], { cwd: dir, env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let launchError: Error | undefined;
    child.on("error", (e) => { launchError = e; });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const kill = () => child.kill("SIGKILL");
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
          if (pending.length + part.length > MAX_FRAME) throw new Error("Haskell protocol frame exceeds 1 MiB");
          pending = pending.length ? Buffer.concat([pending, part]) : part;
          if (end === -1) break;
          let request: unknown;
          try { request = JSON.parse(pending.toString("utf8")); }
          catch { throw new Error("Invalid Haskell protocol frame; use emit or emitJson instead of writing to stdout"); }
          pending = Buffer.alloc(0);
          start = end + 1;
          if (!object(request)) throw new Error("Expected a JSON object in Haskell protocol");
          if (request.op === "emit") {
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
      const status = await closed;
      signal.throwIfAborted();
      if (launchError) throw launchError;
      if (status !== 0) throw new Error(`Haskell sandbox exited ${status ?? "after a signal"}`);
      if (pending.length) throw new Error("Incomplete Haskell protocol frame");
    } finally {
      kill();
      await closed;
      signal.removeEventListener("abort", kill);
      stderr += decoder.decode();
      if (diagnosticBytes > 8192) stderr += "\n[Diagnostics truncated]";
    }
  } catch (e) {
    error = (signal.aborted ? signal.reason : e) instanceof Error
      ? (signal.aborted ? signal.reason : e).message : String(e);
  } finally {
    clearTimeout(timer);
    controller.abort();
    parent?.removeEventListener("abort", abort);
    if (dir) await rm(dir, { recursive: true, force: true });
  }
  return { output, stderr, error, elapsedMs: Date.now() - started, requestsTruncated: truncated };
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
