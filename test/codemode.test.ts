import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import registerExtension, { bridgeFor } from "../src/extension.ts";
import { MAX_CONCURRENT_CALLS, runHaskell as runWithRuntime } from "../src/sandbox.ts";
const runHaskell: typeof runWithRuntime = (code, handler, signal, timeout) =>
  runWithRuntime(code, handler, signal, timeout, process.env.PI_HASKELL_TEST_RUNTIME);

const prelude = `{-# LANGUAGE OverloadedStrings #-}
import Data.Aeson
import Pi.Codemode
`;

const unexpected = async () => { throw new Error("Unexpected request"); };

test("registers only codemode_haskell and leaves JavaScript codemode untouched", () => {
  const registrations: { name: string; exposure?: string }[] = [];
  registerExtension({
    registerTool: (tool: { name: string; exposure?: string }) => registrations.push(tool),
    getSettings: () => ({}),
  } as unknown as ExtensionAPI);
  expect(registrations).toHaveLength(1);
  expect(registrations[0]).toMatchObject({ name: "codemode_haskell", exposure: "model-only" });
});

test("explains when to use Haskell orchestration", () => {
  const registrations: any[] = [];
  const handlers: Record<string, Function> = {};
  registerExtension({
    registerTool: (tool: unknown) => registrations.push(tool),
    on: (name: string, handler: Function) => { handlers[name] = handler; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI);
  expect(registrations[0].description).toContain("Bash/Python");
  expect(registrations[0].promptSnippet).toContain("sandboxed Haskell");
  expect(registrations[0].promptGuidelines).toEqual(expect.arrayContaining([
    expect.stringContaining("codemode_haskell"),
    expect.stringContaining("Bash/Python"),
  ]));
});

test("adds a system reminder section when codemode_haskell is active", () => {
  const handlers: Record<string, Function> = {};
  registerExtension({
    registerTool: () => {},
    on: (name: string, handler: Function) => { handlers[name] = handler; },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI);
  const systemPromptOptions = { selectedTools: ["codemode_haskell"], promptGuidelines: [] as string[], sections: {} as Record<string, string> };
  expect(handlers.before_agent_start({ systemPromptOptions }, {})).toBeUndefined();
  expect(systemPromptOptions.sections.codemode_haskell_reminder).toContain("codemode_haskell");
  expect(systemPromptOptions.sections.codemode_haskell_reminder).toContain("Bash/Python");
  expect(systemPromptOptions.promptGuidelines).toEqual([]);
  const inactive = { selectedTools: ["bash"], promptGuidelines: [] as string[], sections: {} as Record<string, string> };
  expect(handlers.before_agent_start({ systemPromptOptions: inactive }, {})).toBeUndefined();
  expect(inactive.sections).toEqual({});
});

test("selects the configured prompt language", () => {
  const registrations: any[] = [];
  const littleChineseHandlers: Record<string, Function> = {};
  registerExtension({
    registerTool: (tool: unknown) => registrations.push(tool),
    on: (name: string, handler: Function) => { littleChineseHandlers[name] = handler; },
    getSettings: () => ({ promptLanguage: "aLittleChinese" }),
  } as unknown as ExtensionAPI);
  expect(registrations[0].description).toContain("Use for complex tool work");
  expect(registrations[0].promptSnippet).toContain("sandboxed Haskell");
  const reminder = (handlers: Record<string, Function>) => {
    const sections: Record<string, string> = {};
    handlers.before_agent_start({
      systemPromptOptions: { selectedTools: ["codemode_haskell"], promptGuidelines: [], sections },
    }, {});
    return sections.codemode_haskell_reminder;
  };
  expect(reminder(littleChineseHandlers)).toContain("复杂工具任务用 codemode_haskell");
  const veryChinese: any[] = [];
  const veryChineseHandlers: Record<string, Function> = {};
  registerExtension({
    registerTool: (tool: unknown) => veryChinese.push(tool),
    on: (name: string, handler: Function) => { veryChineseHandlers[name] = handler; },
    getSettings: () => ({ promptLanguage: "veryChinese" }),
  } as unknown as ExtensionAPI);
  expect(veryChinese[0].description).toContain("复杂工具任务");
  expect(veryChinese[0].promptSnippet).toContain("执行复杂工具任务");
  expect(reminder(veryChineseHandlers)).toContain("复杂工具任务用 codemode_haskell");
});

test("commitToTheBit false keeps the separate codemode_haskell tool", () => {
  const registrations: any[] = [];
  registerExtension({
    registerTool: (tool: unknown) => registrations.push(tool),
    getSettings: () => ({ commitToTheBit: false }),
  } as unknown as ExtensionAPI);
  expect(registrations).toHaveLength(1);
  expect(registrations[0]).toMatchObject({ name: "codemode_haskell", label: "codemode_haskell" });
  expect(JSON.stringify([registrations[0].description, registrations[0].promptGuidelines])).toContain("codemode_haskell");
});

test("commitToTheBit true aliases codemode and hints that it runs Haskell", () => {
  const registrations: any[] = [];
  const handlers: Record<string, Function> = {};
  registerExtension({
    registerTool: (tool: unknown) => registrations.push(tool),
    on: (name: string, handler: Function) => { handlers[name] = handler; },
    getSettings: () => ({ commitToTheBit: true }),
  } as unknown as ExtensionAPI);
  expect(registrations).toHaveLength(1);
  const tool = registrations[0];
  expect(tool).toMatchObject({ name: "codemode", label: "codemode", exposure: "model-only" });
  expect(tool.description).toContain("Haskell");
  expect(tool.description).toContain("not JavaScript");
  expect(tool.promptSnippet).toContain("Haskell");
  expect(tool.promptGuidelines).toEqual(expect.arrayContaining([
    expect.stringContaining("codemode"),
    expect.stringContaining("Haskell"),
  ]));
  expect(JSON.stringify([tool.description, tool.promptSnippet, tool.promptGuidelines])).not.toContain("codemode_haskell");
  const options = { selectedTools: ["codemode"], promptGuidelines: [], sections: {} as Record<string, string> };
  expect(handlers.before_agent_start({ systemPromptOptions: options }, {})).toBeUndefined();
  expect(options.sections.codemode_reminder).toContain("codemode");
  expect(options.sections.codemode_reminder).toContain("Haskell");
  expect(options.sections.codemode_reminder).not.toContain("codemode_haskell");
  const oldName = { selectedTools: ["codemode_haskell"], promptGuidelines: [], sections: {} as Record<string, string> };
  handlers.before_agent_start({ systemPromptOptions: oldName }, {});
  expect(oldName.sections).toEqual({});
});

test("commitToTheBit true localizes alias prompts", () => {
  const registrations: any[] = [];
  const handlers: Record<string, Function> = {};
  registerExtension({
    registerTool: (tool: unknown) => registrations.push(tool),
    on: (name: string, handler: Function) => { handlers[name] = handler; },
    getSettings: () => ({ commitToTheBit: true, promptLanguage: "veryChinese" }),
  } as unknown as ExtensionAPI);
  const tool = registrations[0];
  expect(tool).toMatchObject({ name: "codemode", label: "codemode" });
  expect(tool.description).toContain("Haskell");
  expect(tool.description).toContain("不是 JavaScript");
  expect(tool.promptGuidelines).toEqual(expect.arrayContaining([expect.stringContaining("codemode")]));
  expect(JSON.stringify([tool.description, tool.promptSnippet, tool.promptGuidelines])).not.toContain("codemode_haskell");
  const sections = {} as Record<string, string>;
  handlers.before_agent_start({ systemPromptOptions: { selectedTools: ["codemode"], promptGuidelines: [], sections } }, {});
  expect(sections.codemode_reminder).toContain("codemode");
  expect(sections.codemode_reminder).toContain("Haskell");
  expect(sections.codemode_reminder).not.toContain("codemode_haskell");
});

test("reads commitToTheBit from settings files during extension loading", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-codemode-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ commitToTheBit: true }));
    process.env.PI_CODING_AGENT_DIR = dir;
    const registrations: any[] = [];
    registerExtension({
      registerTool: (tool: unknown) => registrations.push(tool),
      getSettings: () => { throw new Error("Extension runtime not initialized"); },
    } as unknown as ExtensionAPI);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({ name: "codemode" });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("directCallError points script-only tool calls at callTool", () => {
  const additional: any[] = [];
  registerExtension({
    registerTool: (tool: unknown) => additional.push(tool),
    getSettings: () => ({ commitToTheBit: false }),
  } as unknown as ExtensionAPI);
  const loadout = (declared: string[], callable: string[]) => ({
    declared: declared.map(name => ({ name })),
    callable: callable.map(name => ({ name })),
    registered: [],
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  }) as any;
  expect(additional[0].directCallError("bash", loadout(["codemode_haskell"], ["codemode_haskell", "bash"])))
    .toBe('Tool bash is not available as a direct tool call: call it from a codemode_haskell script, as `callTool "bash" args`');
  // The built-in JavaScript codemode tool keeps its own hint when it is active alongside.
  expect(additional[0].directCallError("bash", loadout(["codemode", "codemode_haskell"], ["codemode", "codemode_haskell", "bash"]))).toBeUndefined();
  expect(additional[0].directCallError("codemode_haskell", loadout(["codemode_haskell"], ["codemode_haskell"]))).toBeUndefined();
  expect(additional[0].directCallError("missing", loadout(["codemode_haskell"], ["codemode_haskell"]))).toBeUndefined();

  const alias: any[] = [];
  registerExtension({
    registerTool: (tool: unknown) => alias.push(tool),
    getSettings: () => ({ commitToTheBit: true }),
  } as unknown as ExtensionAPI);
  expect(alias[0].directCallError("bash", loadout(["codemode"], ["codemode", "bash"])))
    .toBe('Tool bash is not available as a direct tool call: call it from a codemode script, as `callTool "bash" args`');
  expect(alias[0].directCallError("codemode", loadout(["codemode"], ["codemode"]))).toBeUndefined();
});

test("runs Haskell and emits filtered Unicode output", async () => {
  const result = await runHaskell(prelude + `main = do
  emit "λ"
  emitJson (toJSON (filter even [1..8 :: Int]))`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(["λ", "[2,4,6,8]"]);
});

test("discovers tools, sends arguments through Pi, and handles errors", async () => {
  const calls: unknown[] = [];
  const ctx = {
    tools: [
      { name: "echo", description: "Echo", parameters: { type: "object" }, outputSchema: { type: "object" } },
      { name: "blocked", description: "Blocked" },
      { name: "codemode", description: "JavaScript runner" },
      { name: "codemode_haskell", description: "Haskell runner" },
    ],
    async executeTool(name: string, args: unknown, options: { signal: AbortSignal }) {
      calls.push([name, args, options.signal.aborted]);
      return name === "echo"
        ? { isError: false, result: { structuredContent: args, content: [] } }
        : { isError: true, result: { content: [{ type: "text", text: "not approved" }] } };
    },
  } as unknown as ExtensionToolContext;
  const result = await runHaskell(prelude + `main = do
  listTools >>= emitJson
  describeTool "echo" >>= emitJson
  callTool "echo" (object ["n" .= (42 :: Int)]) >>= emitJson
  tryTool "blocked" (object []) >>= either emit emitJson
  tryTool "codemode" (object []) >>= either emit emitJson
  tryTool "codemode_haskell" (object []) >>= either emit emitJson`, bridgeFor(ctx, () => ["test guideline"]));
  expect(result.error).toBeUndefined();
  expect(JSON.parse(result.output[0]).map((tool: {name: string}) => tool.name)).toEqual(["echo", "blocked"]);
  expect(JSON.parse(result.output[1])).toMatchObject({ name: "echo", guidelines: ["test guideline"] });
  expect(result.output.slice(2)).toEqual(['{"n":42}', "not approved", ...Array(2).fill("Tool is not callable; use listTools to discover tools")]);
  expect(calls).toEqual([["echo", { n: 42 }, false], ["blocked", {}, false]]);
});

test("keeps partial output on script failure", async () => {
  const result = await runHaskell(prelude + `main = emit "before" >> fail "boom"`, unexpected);
  expect(result.error).toBeDefined();
  expect(result.output).toEqual(["before"]);
  expect(result.stderr).toContain("boom");
});

test("reports compile errors, without running any calls", async () => {
  const result = await runHaskell(prelude + "main = undefinedName", unexpected);
  expect(result.error).toBeDefined();
  expect(result.stderr).toContain("undefinedName");
});

test("compiles idiomatic Aeson code without pragmas or extra imports", async () => {
  const result = await runHaskell(`import Pi.Codemode
import Data.Aeson

main :: IO ()
main = do
  r <- callTool "echo" (object ["command" .= ("hi" :: String), "timeout" .= (30 :: Int)])
  emit r
  emit (show (length "abc"))`, async req => ({ value: { echoed: req.args } }));
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.output).toEqual(['{"echoed":{"command":"hi","timeout":30}}', "3"]);
});

test("prelude supplies common imports and extensions without writing any", async () => {
  const result = await runHaskell(`getName :: Value -> Maybe Text
getName v = getField v "name" >>= \\case
  String s -> Just s
  _ -> Nothing

main :: IO ()
main = do
  v <- callTool "echo" (object [])
  let users = case v of
        Object o -> KM.lookup (fromText "users") o
        _ -> Nothing
      names = case users of
        Just (Array a) -> sort [ n | o <- toList a, Just n <- [getName o], n /= "bo" ]
        _ -> []
      total = case parseEither (withObject "root" (.: "total")) v :: Either String Int of
        Right n -> n
        Left e -> error e
  forM_ names emit
  emitJson (object ["total" .= total, "keys" .= objectKeys v])`, async () => ({
    value: { total: 7, users: [{ name: "cy" }, { name: "bo" }, { name: "ann" }] },
  }));
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.output).toEqual(["ann", "cy", '{"keys":["total","users"],"total":7}']);
});

test("prelude keeps user pragmas and module headers valid", async () => {
  const result = await runHaskell(`-- leading comment
{-# LANGUAGE DeriveGeneric #-}
module Main where
import GHC.Generics (Generic)
data P = P { x :: Int } deriving (Generic, Show)
main :: IO ()
main = emit (show (P 1))`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(["P {x = 1}"]);
});

test("explicit imports still work beside the prelude", async () => {
  const result = await runHaskell(prelude + `import qualified Data.Text as T
main :: IO ()
main = emit (T.pack "ok" :: Text)`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(["ok"]);
});

test("keeps original line numbers in diagnostics", async () => {
  const result = await runHaskell("main = do\n  emit \"a\"\n  undefinedName", unexpected);
  expect(result.stderr).toMatch(/script\.hs:3:/);
});

test("has neither the checkout nor inherited environment", async () => {
  const result = await runHaskell(prelude + `import System.Directory (doesFileExist)
import System.Environment (lookupEnv)
main = do
  doesFileExist ${JSON.stringify(import.meta.path)} >>= emitJson . toJSON
  lookupEnv "USER" >>= emitJson . toJSON`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(["false", "null"]);
});

test("kills a running script at its deadline", async () => {
  const result = await runHaskell(prelude + "main = let loop = loop in loop", unexpected, undefined, 900);
  expect(result.error).toBe("Script deadline exceeded");
}, 5000);

test("cancellation is propagated to an in-flight call", async () => {
  const parent = new AbortController();
  let nested: AbortSignal | undefined;
  const result = await runHaskell(prelude + 'main = callTool "wait" (object []) >>= emitJson', async (_req, signal) => {
    nested = signal;
    parent.abort();
    return new Promise(() => {});
  }, parent.signal, 4000);
  expect(result.error).toBe("Cancelled");
  expect(nested?.aborted).toBe(true);
});

test("runs independent calls concurrently, preserves input order, and sequences the dependent call", async () => {
  let active = 0;
  let peak = 0;
  const finished: number[] = [];
  const result = await runHaskell(prelude + `main = do
  results <- concurrentlyTools [ToolCall "echo" (object ["n" .= n]) | n <- [1..6 :: Int]]
  case results of
    Right first : _ -> callTool "after" (object ["first" .= first]) >>= emitJson
    _ -> fail "Expected first reply"
  mapM_ (either emit emitJson) results`, async req => {
    if (req.name === "after") {
      expect(finished).toHaveLength(6);
      expect(req.args).toEqual({ first: 1 });
      return { value: "after" };
    }
    const { n } = req.args as { n: number };
    peak = Math.max(peak, ++active);
    await Bun.sleep(n === 1 ? 80 : 5);
    finished.push(n);
    active--;
    return n === 3 ? { error: "denied" } : { value: n };
  });
  expect(result.error).toBeUndefined();
  expect(peak).toBe(Math.min(MAX_CONCURRENT_CALLS, 6));
  expect(finished[0]).not.toBe(1);
  expect(result.output).toEqual(["after", "1", "2", "denied", "4", "5", "6"]);
});

test("cancelling a batch aborts active calls without starting queued calls", async () => {
  const parent = new AbortController();
  const active: AbortSignal[] = [];
  const result = await runHaskell(prelude + 'main = concurrentlyTools (replicate 128 (ToolCall "wait" (object []))) >> pure ()', async (_req, signal) => {
    active.push(signal);
    if (active.length === MAX_CONCURRENT_CALLS) parent.abort();
    return new Promise(() => {});
  }, parent.signal, 4000);
  expect(result.error).toBe("Cancelled");
  expect(active).toHaveLength(MAX_CONCURRENT_CALLS);
  expect(active.every(signal => signal.aborted)).toBe(true);
});

test("charges each batch item against the request budget before dispatch", async () => {
  let started = 0;
  const result = await runHaskell(prelude + 'main = concurrentlyTools (replicate 129 (ToolCall "wait" (object []))) >> pure ()', async () => {
    started++;
    return { value: null };
  });
  expect(result.error).toBe("Exceeded 128 tool and discovery requests");
  expect(started).toBe(0);
});

test("accepts exactly 64 KiB of output including separators", async () => {
  const result = await runHaskell(prelude + `import qualified Data.Text as T
main = emit "a" >> emit (T.replicate 65534 "x")`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output.join("\n")).toHaveLength(65536);
});

test("Template Haskell works through the bridge", async () => {
  const result = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
import Data.Aeson
import Data.Aeson.TH
import Pi.Codemode
data Item = Item Int
$(deriveJSON defaultOptions ''Item)
main = emitJson (toJSON (Item 42))`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(['42']);
});

test("Template Haskell cannot see the project or host filesystem", async () => {
  const result = await runHaskell(`{-# LANGUAGE TemplateHaskell #-}
import Language.Haskell.TH.Syntax (runIO)
import System.Directory (doesFileExist)
import Pi.Codemode
import Data.Aeson
main = emitJson (toJSON $(do
  visible <- runIO $ mapM doesFileExist [${JSON.stringify(import.meta.path)}, "/etc/passwd", "/proc/1/environ"]
  if or visible then fail "host files visible during compilation" else [| True |]))`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(['true']);
});

test("environment and working directory changes do not leak between runs", async () => {
  const first = await runHaskell(`import System.Environment (setEnv)
import System.Directory (setCurrentDirectory)
import Pi.Codemode
import Data.Aeson
main = do
  setEnv "CODEMODE_LEAK" "yes"
  setCurrentDirectory "/"
  emitJson (toJSON (1 :: Int))`, unexpected);
  expect(first.error).toBeUndefined();
  expect(first.output).toEqual(["1"]);
  const second = await runHaskell(`import System.Environment (lookupEnv)
import System.Directory (getCurrentDirectory)
import Pi.Codemode
import Data.Aeson
import qualified Data.Text as T
main = do
  lookupEnv "CODEMODE_LEAK" >>= emitJson . toJSON
  getCurrentDirectory >>= emit . T.pack`, unexpected);
  expect(second.output?.[0]).toBe("null");
  expect(second.output?.[1]).not.toBe("/");
});

test("scratch writes are private and mounted sources are read-only", async () => {
  const result = await runHaskell(prelude + `import System.IO.Error (tryIOError)
import System.Directory (getTemporaryDirectory)
import System.Info (os)
main = do
  temp <- getTemporaryDirectory
  writeFile (temp ++ "/marker") "private"
  source <- pure (if os == "darwin" then "../Main.hs" else "Main.hs")
  result <- tryIOError (appendFile source "-- forbidden")
  emitJson (toJSON (either (const True) (const False) result))`, unexpected);
  expect(result.error).toBeUndefined();
  expect(result.output).toEqual(['true']);
  const next = await runHaskell(prelude + `import System.Directory (getTemporaryDirectory, doesFileExist)
main = do
  temp <- getTemporaryDirectory
  doesFileExist (temp ++ "/marker") >>= emitJson . toJSON`, unexpected);
  expect(next.output).toEqual(['false']);
});

test("bounds emitted output", async () => {
  const result = await runHaskell(prelude + `import qualified Data.Text as T
main = emit (T.replicate 70000 "x")`, unexpected);
  expect(result.error).toBe("Haskell output exceeds 64 KiB");
  expect(result.output.join("")).toHaveLength(65536);
});
