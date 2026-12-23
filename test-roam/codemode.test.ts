import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { CodemodeKind } from "@earendil-works/pi-roam/v1/harness";
import {
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  thingsStore,
  type TestHarness,
  type TestServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const REPO = fileURLToPath(new URL("../", import.meta.url));

let pluginRoot: string;
let agentDir: string;
let previousAgentDir: string | undefined;
let server: TestServer | undefined;
let harness: TestHarness | undefined;

/**
 * `testServer` links each plugin repository into a fresh root. Our repository root contains
 * `node_modules/@earendil-works/pi-roam/plugins`, which would sit inside the plugin's directory and
 * overlap the built-ins, so tests load a copy without the installed dependencies (Node still resolves
 * them through the linked `node_modules`).
 */
before(() => {
  pluginRoot = mkdtempSync(join(tmpdir(), "pi-codemode-haskell-plugin-"));
  for (const name of ["package.json", "plugin.json", "src", "haskell", "native", "README.md", "CHANGELOG.md"]) {
    cpSync(join(REPO, name), join(pluginRoot, name), { recursive: true });
  }
  symlinkSync(join(REPO, "node_modules"), join(pluginRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
});

after(() => {
  rmSync(pluginRoot, { recursive: true, force: true });
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-codemode-haskell-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
  try {
    await harness?.close(context);
  } finally {
    harness = undefined;
    try {
      await server?.close(context);
    } finally {
      server = undefined;
      rmSync(agentDir, { recursive: true, force: true });
    }
  }
});

async function start(settings: Record<string, unknown>): Promise<TestHarness> {
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
  server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
  harness = await testHarness(server, { plugins: [pluginRoot] }, context);
  return harness;
}

async function switchRoamCodeModeOff(t: TestServer): Promise<void> {
  const store = await thingsStore(t.host, context);
  const places = await store.placesIn(store.pi, context);
  const place = places.find((candidate) => candidate.kind === CodemodeKind.name);
  assert.ok(place, "the seeded code mode thing exists");
  await t.host.root(async (ctx) => {
    const codemode = await ctx.get(CodemodeKind.contract, { workspace: store.pi, thing: place.thing });
    assert.equal(await codemode.switchCodemode({ on: false }, ctx), false);
  }, context);
}

const callWorkspaces = `{-# LANGUAGE OverloadedStrings #-}
import Pi.Codemode
import Data.Aeson
main :: IO ()
main = do
  workspaces <- callTool "pi__things__workspace__workspaces" (object [])
  emit workspaces
  missing <- tryTool "no_such_tool" (object [])
  case missing of
    Left message -> emit ("UNKNOWN: " <> message)
    Right _ -> emit ("unexpected" :: String)
`;

it("additional mode offers codemode_haskell beside JavaScript codemode and calls tools", async () => {
  const h = await start({ commitToTheBit: false });
  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode_haskell", { code: callWorkspaces })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run Haskell", context)).status, "done");
  assert.deepEqual(h.errors, []);
  const results = h.results();
  assert.equal(results.length, 1);
  assert.equal(results[0]!.tool, "codemode_haskell");
  assert.equal(results[0]!.isError, false);
  assert.match(results[0]!.text, /^Haskell script completed \(\d+ ms\)/);
  assert.match(results[0]!.text, /"name":"Agent"/);
  assert.match(results[0]!.text, /UNKNOWN: Tool is not callable; use listTools to discover tools/);
  const sections = h.sections();
  assert.match(sections.get("codemode") ?? "", /pi__things__workspace/);
  assert.match(sections.get("codemode_haskell_reminder") ?? "", /Use codemode_haskell for complex tool work; prefer it over Bash\/Python\./);

  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code: "return 21 * 2;" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run JavaScript", context)).status, "done");
  const javascript = h.results().at(-1)!;
  assert.equal(javascript.tool, "codemode");
  assert.equal(javascript.isError, false);
  assert.match(javascript.text, /42/);
});

it("additional mode still runs with localized prompts when Roam code mode is off", async () => {
  const h = await start({ commitToTheBit: false, promptLanguage: "veryChinese" });
  await switchRoamCodeModeOff(server!);
  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode_haskell", { code: 'import Pi.Codemode\nmain :: IO ()\nmain = emit "off-mode"' })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run Haskell", context)).status, "done");
  assert.deepEqual(h.errors, []);
  const result = h.results().at(-1)!;
  assert.equal(result.tool, "codemode_haskell");
  assert.equal(result.isError, false);
  assert.match(result.text, /off-mode/);
  const sections = h.sections();
  assert.equal(sections.has("codemode"), false);
  assert.match(sections.get("codemode_haskell_reminder") ?? "", /复杂工具任务用 codemode_haskell，优先于 Bash\/Python。/);
});

it("alias mode replaces codemode with Haskell, prepends its reminder, and rewrites direct-call hints", async () => {
  const h = await start({ commitToTheBit: true });
  h.respond([
    fauxAssistantMessage([fauxToolCall("pi__things__workspace__things", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("hinted")]),
  ]);
  assert.equal((await h.ask("call a tool directly", context)).status, "done");
  const hinted = h.results().at(-1)!;
  assert.equal(hinted.isError, true);
  assert.match(
    hinted.text,
    /Tool pi__things__workspace__things is not available as a direct tool call: call it from a codemode script, as `callTool "pi__things__workspace__things" args`/,
  );

  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code: callWorkspaces })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run Haskell", context)).status, "done");
  assert.deepEqual(h.errors, []);
  const result = h.results().at(-1)!;
  assert.equal(result.tool, "codemode");
  assert.equal(result.isError, false);
  assert.match(result.text, /^Haskell script completed \(\d+ ms\)/);
  assert.match(result.text, /"name":"Agent"/);
  assert.match(result.text, /UNKNOWN: Tool is not callable; use listTools to discover tools/);
  const sections = h.sections();
  assert.match(
    sections.get("codemode") ?? "",
    /^<codemode>\nUse codemode for complex tool work; in this session codemode runs Haskell, not JavaScript; prefer it over Bash\/Python\.\n\n/,
  );
  assert.match(sections.get("codemode") ?? "", /pi__things__workspace/);
  // The JavaScript section body is replaced, not kept alongside the Haskell intro.
  assert.match(sections.get("codemode") ?? "", /there are no tools\.\* or api\(\.\.\.\) functions/);
  assert.match(sections.get("codemode") ?? "", /main :: IO \(\); main = do \{ v <- callTool/);
  assert.doesNotMatch(sections.get("codemode") ?? "", /Namespaces of tools scripts can call/);
  assert.equal(sections.has("codemode_haskell_reminder"), false);
});

it("alias mode uses the configured prompt language", async () => {
  const h = await start({ commitToTheBit: true, promptLanguage: "veryChinese" });
  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code: 'import Pi.Codemode\nmain :: IO ()\nmain = emit "ok"' })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run Haskell", context)).status, "done");
  assert.deepEqual(h.errors, []);
  const result = h.results().at(-1)!;
  assert.equal(result.tool, "codemode");
  assert.equal(result.isError, false);
  assert.match(result.text, /ok/);
  assert.match(
    h.sections().get("codemode") ?? "",
    /^<codemode>\n复杂工具任务用 codemode（本会话运行 Haskell，不是 JavaScript），优先于 Bash\/Python。\n\n/,
  );
});

it("alias mode is dormant when Roam code mode is off", async () => {
  const h = await start({ commitToTheBit: true });
  await switchRoamCodeModeOff(server!);
  h.respond([
    fauxAssistantMessage([fauxToolCall("codemode", { code: 'import Pi.Codemode\nmain :: IO ()\nmain = emit "no"' })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  assert.equal((await h.ask("run codemode", context)).status, "done");
  assert.deepEqual(h.errors, []);
  const result = h.results().at(-1)!;
  assert.equal(result.tool, "codemode");
  assert.equal(result.isError, true);
  assert.match(result.text, /Tool codemode is not available/);
  const sections = h.sections();
  assert.equal(sections.has("codemode"), false);
  assert.equal(sections.has("codemode_haskell_reminder"), false);
});
