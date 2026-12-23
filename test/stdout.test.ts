import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { createHaskellRunner, runHaskell as warm } from "../src/sandbox.ts";
import { launcher, sandboxArgs } from "../src/runtime.ts";

// A script's own stdout (print, putStrLn, putStr) is output, not an error, on both execution paths:
// the warm GHCi worker and the one-shot runner.
const oneShot = createHaskellRunner((source, runtimeDir, options) => {
  const child = spawn(launcher, sandboxArgs(source, runtimeDir, options), { cwd: dirname(source), env: {}, stdio: ["pipe", "pipe", "pipe"] });
  return { child, kill() { try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); } } };
});

const prelude = `{-# LANGUAGE OverloadedStrings #-}
import Data.Aeson
import Pi.Codemode
`;

const unexpected = async () => { throw new Error("Unexpected request"); };
const runtime = process.env.PI_HASKELL_TEST_RUNTIME;

const runners = [
  ["warm worker", warm],
  ["one-shot", oneShot],
] as const;

for (const [name, run] of runners) {
  const go = (code: string, handler = unexpected, timeout?: number) => run(code, handler, undefined, timeout, runtime);

  describe(name, () => {
    test("print, putStrLn and putStr are output", async () => {
      const result = await go(`main :: IO ()
main = do
  putStrLn "hello"
  print (2 ^ 100 :: Integer)
  print ("quoted" :: String)
  print [1, 2, 3 :: Int]
  print True`);
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      expect(result.output).toEqual(['hello\n1267650600228229401496703205376\n"quoted"\n[1,2,3]\nTrue']);
    });

    test("the 200th Fibonacci number, printed", async () => {
      const result = await go(`main :: IO ()
main = do
  let fibs = 0 : 1 : zipWith (+) fibs (tail fibs) :: [Integer]
  print (fibs !! 200)`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["280571172992510140037611932413038677189525"]);
    });

    test("printed text and emit keep their order", async () => {
      const result = await go(`main :: IO ()
main = do
  putStrLn "a"
  putStrLn "b"
  emit ("c" :: String)
  putStrLn "d"
  emitJson (toJSON (1 :: Int))
  putStr "e"`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["a\nb", "c", "d", "1", "e"]);
    });

    test("a line spanning a bridge call stays one line", async () => {
      const result = await go(prelude + `main :: IO ()
main = do
  putStr "listing... "
  r <- callTool "echo" (object ["n" .= (1 :: Int)])
  putStrLn "done"
  print (2 ^ 100 :: Integer)
  emitJson r`, async (req) => ({ value: { echoed: req.args } }));
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["listing... done\n1267650600228229401496703205376", '{"echoed":{"n":1}}']);
    });

    test("printed text is unchanged by the bridge calls between it", async () => {
      const result = await go(prelude + `main :: IO ()
main = do
  putStr "a"
  _ <- callTool "echo" (object [])
  putStr "b"
  _ <- listTools
  putStrLn "c"
  putStrLn "d"
  _ <- callTool "echo" (object [])
  putStrLn "e"
  [Right _] <- concurrentlyTools [ToolCall "echo" (object [])]
  putStr "f"`, async () => ({ value: {} }));
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["abc\nd\ne\nf"]);
    });

    test("an emit starts its own line after printed text", async () => {
      const result = await go(`main :: IO ()
main = putStr "abc" >> emit ("done" :: String) >> putStrLn "x" >> putStr "y"`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["abc", "done", "x\ny"]);
    });

    test("text printed before a tool call survives a failure after it", async () => {
      const result = await go(prelude + `main :: IO ()
main = do
  putStr "before "
  _ <- callTool "echo" (object [])
  putStr "after"
  fail "boom"`, async () => ({ value: {} }));
      expect(result.error).toBeDefined();
      expect(result.output).toEqual(["before after"]);
    });

    test("a missing final newline and blank lines survive; unicode too", async () => {
      const result = await go(`main :: IO ()
main = putStrLn "λ" >> putStrLn "" >> putStrLn "x" >> putStr "tail"`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["λ\n\nx\ntail"]);
    });

    test("printed JSON is output, even when it resembles a frame", async () => {
      const result = await go(`main :: IO ()
main = do
  putStrLn "{\\"op\\":\\"emit\\"}"
  putStrLn "{\\"op\\":\\"nope\\",\\"value\\":1}"
  putStrLn "[{\\"op\\":\\"list\\"}]"
  putStrLn "null"`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(['{"op":"emit"}\n{"op":"nope","value":1}\n[{"op":"list"}]\nnull']);
    });

    test("output printed before a failure is kept with the error", async () => {
      const result = await go(`main :: IO ()
main = putStrLn "before" >> fail "boom"`);
      expect(result.output).toEqual(["before"]);
      expect(result.error).toBeDefined();
      expect(result.stderr).toContain("boom");
    });

    test("stderr stays diagnostics, separate from printed output", async () => {
      const result = await go(`import System.IO
main :: IO ()
main = hPutStrLn stderr "diag" >> putStrLn "out"`);
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual(["out"]);
      expect(result.stderr).toContain("diag");
    });

    test("runaway printing hits the output limit and stops", async () => {
      const started = Date.now();
      const result = await go(`main :: IO ()
main = mapM_ print [1 :: Int ..]`, unexpected, 20_000);
      expect(result.error).toContain("exceeds 64 KiB");
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(result.output.join("\n").length).toBeLessThanOrEqual(64 << 10);
    });

    test("the next script starts clean after one that left a partial line", async () => {
      const first = await go(`main :: IO ()
main = putStr "left over"`);
      expect(first.output).toEqual(["left over"]);
      const second = await go(`main :: IO ()
main = emit ("fresh" :: String) >> putStrLn "line"`);
      expect(second.error).toBeUndefined();
      expect(second.output).toEqual(["fresh", "line"]);
    });
  });
}
