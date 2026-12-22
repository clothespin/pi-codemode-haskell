import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { bridgeFor } from "../src/bridge.ts";
import { runtimeSelector } from "../src/runtime.ts";
import { runHaskell } from "../src/sandbox.ts";

if (process.platform !== "win32") throw new Error("Run this test from an interactive Windows desktop");
if (process.argv[2]) process.env.PI_HASKELL_WINDOWS_RUNTIME = resolve(process.argv[2]);
await runtimeSelector()(() => {});
const port = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
if (port !== undefined) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "10.0.2.2", port });
    socket.on("error", reject);
    socket.setTimeout(3000, () => socket.destroy(new Error("Unrestricted Windows control could not reach the listener")));
    socket.once("connect", () => { socket.destroy(); resolve(); });
  });
}

const cancel = new AbortController();
let toolAborted = false;
const calls: string[] = [];
const handle = bridgeFor({
  tools: [{ name: "echo", outputSchema: { type: "object" } }, { name: "wait" }],
  async executeTool(name: string, args: unknown, { signal }: { signal: AbortSignal }) {
    calls.push(name);
    if (name === "echo") {
      assert.deepEqual(args, { probe: 42 });
      return { isError: false, result: { content: [], structuredContent: { reply: 7 } } };
    }
    assert.equal(name, "wait");
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { toolAborted = true; reject(signal.reason); }, { once: true });
      queueMicrotask(() => cancel.abort());
    });
  },
} as unknown as ExtensionToolContext, () => []);

const pipeName = `\\\\.\\pipe\\pi-codemode-${randomUUID()}`;
const pipe = createServer(socket => socket.end("x"));
await new Promise<void>((resolve, reject) => { pipe.once("error", reject); pipe.listen(pipeName, resolve); });
await new Promise<void>((resolve, reject) => {
  const socket = createConnection(pipeName);
  socket.on("error", reject);
  socket.once("data", data => { assert.equal(data.toString(), "x"); resolve(); });
});

const home = mkdtempSync(join(homedir(), "pi-codemode-home-test-"));
const privateFile = join(home, "canary.txt");
writeFileSync(privateFile, "private");
const deniedFiles = JSON.stringify([privateFile, resolve("test", "windows-runtime-smoke.mts")]);
const checkNetwork = (indent: string) => port === undefined ? "" : `
${indent}drive <- maybe (fail "missing PI_HASKELL_DRIVE") pure =<< lookupEnv "PI_HASKELL_DRIVE"
${indent}(status, _, diagnostic) <- readProcessWithExitCode (drive ++ "\\\\bin\\\\pi-network-probe.exe") ["10.0.2.2", "${port}"] ""
${indent}if status /= ExitSuccess then fail ("sandbox TCP check failed: " ++ diagnostic) else pure ()`;
const code = `{-# LANGUAGE OverloadedStrings #-}
{-# LANGUAGE TemplateHaskell #-}
import Data.Aeson
import Pi.Codemode
import Language.Haskell.TH.Syntax (runIO)
import System.IO (IOMode(ReadMode), hGetChar, withFile)
import System.IO.Error (isDoesNotExistError, isPermissionError, tryIOError)
${port === undefined ? "" : "import System.Environment (lookupEnv)\nimport System.Exit (ExitCode(..))\nimport System.Process (readProcessWithExitCode)"}
compileDenied :: Bool
compileDenied = $(do
  (ipc, results) <- runIO $ do${checkNetwork("    ")}
    canary <- tryIOError (withFile ${JSON.stringify(pipeName)} ReadMode hGetChar)
    files <- traverse (\\f -> tryIOError (withFile f ReadMode hGetChar)) ${deniedFiles}
    pure (canary, files)
  if either (\\e -> isPermissionError e || isDoesNotExistError e) (const False) ipc
      && all (either isPermissionError (const False)) results
    then [| True |] else fail "compile-time file or named-pipe access was not denied")
main :: IO ()
main = do${checkNetwork("  ")}
  ipc <- tryIOError (withFile ${JSON.stringify(pipeName)} ReadMode hGetChar)
  results <- traverse (\\f -> tryIOError (withFile f ReadMode hGetChar)) ${deniedFiles}
  if compileDenied && either (\\e -> isPermissionError e || isDoesNotExistError e) (const False) ipc
      && all (either isPermissionError (const False)) results
    then do
      result <- callTool "echo" (object ["probe" .= (42 :: Int)])
      emitJson result
      emit "λ"
    else fail "script file or named-pipe access was not denied"
`;

try {
  const completed = await runHaskell(code, handle, undefined, 60_000);
  assert.equal(completed.error, undefined, completed.stderr);
  assert.deepEqual(completed.output, ['{"reply":7}', "λ"]);

  const scratch = await runHaskell(`{-# LANGUAGE OverloadedStrings #-}
import Pi.Codemode
import System.Environment (setEnv)
import System.Directory (getTemporaryDirectory, setCurrentDirectory)
import System.IO (writeFile)
main = do
  t <- getTemporaryDirectory
  writeFile (t ++ "/marker") "private"
  setEnv "CODEMODE_LEAK" "yes"
  setCurrentDirectory ".."
  emit "mutated"`, handle, undefined, 60_000);
  assert.equal(scratch.error, undefined, scratch.stderr);
  assert.deepEqual(scratch.output, ["mutated"]);

  const isolation = await runHaskell(`{-# LANGUAGE OverloadedStrings #-}
import Pi.Codemode
import Data.Aeson (toJSON)
import System.Environment (lookupEnv)
import System.Directory (getTemporaryDirectory, doesFileExist, getCurrentDirectory)
import System.IO.Error (tryIOError)
main = do
  t <- getTemporaryDirectory
  marker <- doesFileExist (t ++ "/marker")
  leak <- lookupEnv "CODEMODE_LEAK"
  cwd <- getCurrentDirectory
  source <- tryIOError (appendFile "../Main.hs" "-- forbidden")
  emitJson (toJSON (marker, leak, cwd /= "C:\\\\", either (const True) (const False) source))`, handle, undefined, 60_000);
  assert.equal(isolation.error, undefined, isolation.stderr);
  assert.equal(isolation.stderr, "");
  assert.equal(isolation.output[0], "[false,null,true,true]");

  const interrupted = await runHaskell(`{-# LANGUAGE OverloadedStrings #-}
import Data.Aeson
import Pi.Codemode
main = callTool "wait" (object []) >> fail "unexpected reply"`, handle, cancel.signal, 60_000);
  assert.equal(interrupted.error, "Cancelled", interrupted.stderr);
  assert.equal(toolAborted, true);
  assert.doesNotMatch(interrupted.stderr, /sandbox:/);
  assert.deepEqual(calls, ["echo", "wait"]);

  const timed = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
import Control.Concurrent (threadDelay)
import Language.Haskell.TH.Syntax (runIO)
import System.IO (hFlush, hPutStrLn, stderr)
main :: IO ()
main = $(do
  runIO (hPutStrLn stderr "splice started" >> hFlush stderr >> threadDelay 60000000)
  [| pure () |])`, handle, undefined, 10_000);
  assert.equal(timed.error, "Script deadline exceeded", timed.stderr);
  assert.match(timed.stderr, /splice started/);
  assert.doesNotMatch(timed.stderr, /sandbox:/);
  console.log("PASS: installed Windows backend verified GHC/Aeson, denied home/checkout/IPC, exchanged tools and cancelled execution and compilation");
  if (port !== undefined) console.log("PASS: compilation and execution both denied TCP to a listener reachable outside LPAC");
} finally {
  pipe.close();
  rmSync(home, { recursive: true, force: true });
}
