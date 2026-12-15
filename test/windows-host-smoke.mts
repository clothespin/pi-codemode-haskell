import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { bridgeFor } from "../src/bridge.ts";
import { createHaskellRunner } from "../src/sandbox.ts";

const [exe, bindist, version, store, checkout] = process.argv.slice(2);
if (process.platform !== "win32" || !exe || !bindist || !version || !store || !checkout) {
  throw new Error("Run interactively on Windows: node test/windows-host-smoke.mts <probe.exe> <bindist> <version> <store> <checkout>");
}

// Exercise the shipping protocol and tool dispatcher with an explicitly selected test launcher.
const runHaskell = createHaskellRunner(source => {
  const child = spawn(resolve(exe), ["--host", resolve(bindist), version, store, resolve(checkout), source, String(process.pid)], {
    cwd: dirname(source), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let cancellationRequested = false;
  return {
    child,
    kill() {
      if (cancellationRequested || child.exitCode !== null || child.signalCode !== null) return;
      cancellationRequested = true;
      try { writeFileSync(`${source}.cancel`, ""); }
      catch { child.kill(); return; }
      const backstop = setTimeout(() => child.kill(), 15_000).unref();
      child.once("close", () => clearTimeout(backstop));
    },
  };
});

const cancelled = new AbortController();
const calls: string[] = [];
let toolAborted = false;
const context = {
  tools: [
    { name: "echo", outputSchema: { type: "object" } },
    { name: "wait" },
  ],
  async executeTool(name: string, args: unknown, { signal }: { signal: AbortSignal }) {
    calls.push(name);
    if (name === "echo") {
      assert.deepEqual(args, { probe: 42 });
      return { isError: false, result: { content: [], structuredContent: { reply: 7 } } };
    }
    assert.equal(name, "wait");
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        toolAborted = true;
        reject(signal.reason);
      }, { once: true });
      queueMicrotask(() => cancelled.abort());
    });
  },
} as unknown as ExtensionToolContext;
const handle = bridgeFor(context, () => []);

const completed = await runHaskell(`{-# LANGUAGE OverloadedStrings #-}
import Data.Aeson
import Pi.Codemode
main = do
  result <- callTool "echo" (object ["probe" .= (42 :: Int)])
  emitJson result
  emit "λ"`, handle, undefined, 60_000);
assert.equal(completed.error, undefined, completed.stderr);
assert.deepEqual(completed.output, ['{"reply":7}', "λ"]);
assert.deepEqual(calls, ["echo"]);

const fixture = readFileSync(resolve(checkout, "test", "windows-bridge-smoke.hs"), "utf8");
const interrupted = await runHaskell(fixture, handle, cancelled.signal, 60_000);
assert.equal(interrupted.error, "Cancelled", interrupted.stderr);
assert.deepEqual(interrupted.output, ["λ", "bridge-compile-runtime-ok"]);
assert.deepEqual(calls, ["echo", "echo", "wait"]);
assert.equal(toolAborted, true);
assert.match(interrupted.stderr, /Windows sandbox job drained after cancellation/);
const cleanupFailure = /temporary drive mapping|toolchain read access|temporary AppContainer profile|temporary probe directory|scratch cleanup/;
assert.doesNotMatch(interrupted.stderr, cleanupFailure);

const deadline = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
import Control.Concurrent (threadDelay)
import Language.Haskell.TH.Syntax (runIO)
import System.IO (hFlush, hPutStrLn, stderr)
main :: IO ()
main = $(do
  runIO (hPutStrLn stderr "splice started" >> hFlush stderr >> threadDelay 60000000)
  [| pure () |])`, handle, undefined, 10_000);
assert.equal(deadline.error, "Script deadline exceeded", deadline.stderr);
assert.match(deadline.stderr, /splice started/);
assert.match(deadline.stderr, /Windows sandbox job drained after cancellation/);
assert.doesNotMatch(deadline.stderr, cleanupFailure);
console.log("PASS: Windows Pi host dispatched tools, preserved UTF-8, and cancelled both tool wait and compilation");
