import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { bridgeFor } from "../src/bridge.ts";
import { runtimeSelector } from "../src/runtime.mjs";
import { runHaskell } from "../src/sandbox.ts";

if (process.platform !== "freebsd") throw new Error("Run this test on FreeBSD");

await runtimeSelector()(() => {});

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

const home = mkdtempSync(join(homedir(), "pi-codemode-home-test-"));
const privateFile = join(home, "canary.txt");
writeFileSync(privateFile, "private");
const deniedFiles = JSON.stringify([privateFile, resolve("test", "freebsd-runtime-smoke.mts")]);

const prelude = `{-# LANGUAGE OverloadedStrings #-}
import Pi.Codemode
import Data.Aeson
`;
const completed = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
` + prelude + `import Language.Haskell.TH.Syntax (runIO)
import System.IO (IOMode(ReadMode), hGetChar, withFile)
import System.IO.Error (isDoesNotExistError, isPermissionError, tryIOError)
compileDenied :: Bool
compileDenied = $(do
  result <- runIO $ mapM (\\f -> tryIOError (withFile f ReadMode hGetChar)) ${deniedFiles}
  if all (either (\\e -> isPermissionError e || isDoesNotExistError e) (const False)) result then [| True |] else fail "compile-time file access was not denied")
main :: IO ()
main = do
  result <- traverse (\\f -> tryIOError (withFile f ReadMode hGetChar)) ${deniedFiles}
  if compileDenied && all (either (\\e -> isPermissionError e || isDoesNotExistError e) (const False)) result
    then do
      reply <- callTool "echo" (object ["probe" .= (42 :: Int)])
      emitJson reply
      emit "λ"
    else fail "script file access was not denied"`, handle, undefined, 60_000);
assert.equal(completed.error, undefined, completed.stderr);
assert.deepEqual(completed.output, ['{"reply":7}', "λ"]);

const scratch = await runHaskell(prelude + `import System.Directory (getTemporaryDirectory)
import System.IO (writeFile)
main = do
  t <- getTemporaryDirectory
  writeFile (t ++ "/marker") "private"
  emit "mutated"`, handle, undefined, 60_000);
assert.equal(scratch.error, undefined, scratch.stderr);
assert.deepEqual(scratch.output, ["mutated"]);

const isolation = await runHaskell(prelude + `import System.Environment (lookupEnv)
import System.Directory (getTemporaryDirectory, doesFileExist)
import System.IO.Error (tryIOError)
main = do
  t <- getTemporaryDirectory
  marker <- doesFileExist (t ++ "/marker")
  user <- lookupEnv "USER"
  source <- tryIOError (appendFile "/work/Main.hs" "-- forbidden")
  emitJson (toJSON (marker, user, either (const True) (const False) source))`, handle, undefined, 60_000);
assert.equal(isolation.error, undefined, isolation.stderr);
assert.equal(isolation.output[0], "[false,null,true]");

const interrupted = await runHaskell(prelude + `main = callTool "wait" (object []) >> fail "unexpected reply"`, handle, cancel.signal, 60_000);
assert.equal(interrupted.error, "Cancelled", interrupted.stderr);
assert.equal(toolAborted, true);
assert.deepEqual(calls, ["echo", "wait"]);

const timed = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
import Control.Concurrent (threadDelay)
import Language.Haskell.TH.Syntax (runIO)
import System.IO (hFlush, hPutStrLn, stderr)
main :: IO ()
main = $(do
  runIO (hPutStrLn stderr "splice started" >> hFlush stderr >> threadDelay 60000000)
  [| pure () |])`, handle, undefined, 3_000);
assert.equal(timed.error, "Script deadline exceeded", timed.stderr);
assert.match(timed.stderr, /splice started/);

console.log("PASS: FreeBSD broker verified GHC/Aeson, denied home/checkout access, exchanged tools, reset scratch, and cancelled execution and compilation");
rmSync(home, { recursive: true, force: true });
