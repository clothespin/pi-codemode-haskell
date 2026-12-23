import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { defineFacet, int, obj, opt, str, type Context } from "@earendil-works/pi-roam/v1";
import {
  defineExtension,
  hook,
  section,
  ToolTask,
  wrapSection,
  wrapTool,
  type Extension,
  type JsonObject,
  type PromptSection,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { codemodeHaskellPlugin } from "./plugin.ts";
import { aliasSectionBody, parsePromptLanguage, piAgentDir, promptSet, readSettingsFile, reminder, type PromptLanguage } from "./prompts.ts";
import { formatHaskellResult } from "./result-text.ts";
import { createRuntime, launcherFileName } from "./runtime-core.ts";
import { createNativeRunner, DEFAULT_TIMEOUT } from "./sandbox-core.ts";

const SCRIPT_TOOLS = new Set(["codemode", "codemode_haskell"]);
const NO_ABORT_SIGNAL = new AbortController().signal;
const OUTPUT_LIMITS = { maxBytes: 4 * 1024 * 1024, maxLines: 100_000 };

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function toolParameters(language: PromptLanguage, alias: boolean) {
  const prompt = promptSet(language, alias);
  return obj({
    code: str({ description: prompt.code }),
    timeout_ms: opt(int({ minimum: 100, maximum: 120_000, description: prompt.timeout(DEFAULT_TIMEOUT) })),
  });
}

/** The text of a schema-less tool's collapsed Durable output (as code mode reads it). */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const block = item as { type?: unknown; text?: unknown };
    return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n");
}

type DurableAgent = Awaited<ReturnType<ToolExecutionApi["agent"]>>;

/**
 * The Pi Roam side of the Haskell bridge: JSON-line requests from Pi.Codemode answered from this conversation's
 * callable Durable tools. Mirrors Durable code mode's outcome mapping (structured output for a tool declaring a schema,
 * bounded text for a schema-less one, error diagnostics when a call fails).
 */
function durableBridge(api: ToolExecutionApi, context: Context, callable: DurableAgent["callable"]) {
  const tools = new Map(
    callable.filter((tool) => !SCRIPT_TOOLS.has(tool.name)).map((tool) => [tool.name, tool]),
  );
  return async (request: Record<string, unknown>, signal: AbortSignal): Promise<object> => {
    if (request.op === "list") {
      return { value: Array.from(tools.values(), ({ name, description }) => ({ name, description })) };
    }
    const tool = typeof request.name === "string" ? tools.get(request.name) : undefined;
    if (request.op === "describe") {
      return {
        value: tool
          ? {
              name: tool.name,
              description: tool.description,
              guidelines: [],
              inputSchema: tool.parameters,
              outputSchema: tool.structuredOutputSchema ?? { type: "string" },
            }
          : null,
      };
    }
    if (request.op !== "call") return { error: "Unknown Haskell bridge operation" };
    if (!tool) return { error: "Tool is not callable; use listTools to discover tools" };
    const args = request.args;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { error: "Tool arguments must be a JSON object" };
    }
    signal.throwIfAborted();
    let result;
    try {
      result = await api.executeTool(tool.name, args as JsonObject, context);
    } catch (error) {
      return { error: errorMessage(error) };
    }
    const structured = tool.structuredOutputSchema !== undefined;
    if (structured) {
      if (result.structuredOutput !== undefined) return { value: result.structuredOutput };
      if (result.isError) {
        const message = result.diagnostics
          .filter((diagnostic) => diagnostic.severity === "error")
          .map((diagnostic) => diagnostic.message)
          .join("\n");
        return { error: message || `Tool ${tool.name} failed` };
      }
      return { error: `Tool ${tool.name} returned no structured output` };
    }
    const text = textOf(result.structuredOutput);
    if (!result.isError) return { value: text };
    const diagnostics = result.diagnostics
      .filter((diagnostic) => diagnostic.severity === "error")
      .map((diagnostic) => diagnostic.message)
      .join("\n");
    return { error: text || diagnostics || `Tool ${tool.name} failed` };
  };
}

/** Wraps the built-in codemode tool and section as the Haskell runner while Roam's code mode is on. */
function aliasExtension(
  name: string,
  language: PromptLanguage,
  run: (code: string, timeout: number | undefined, api: ToolExecutionApi, context: Context) => Promise<ToolExecutionResult>,
): Extension {
  const prompt = promptSet(language, true);
  const parameters = toolParameters(language, true);
  const tool = wrapTool({ name: "codemode" } as unknown as ToolRegistration, (base) => ({
    ...base,
    name: "codemode",
    description: prompt.description,
    parameters,
    // The base tool's Lark grammar parses JavaScript; Haskell source must not be constrained to it.
    constrainedSampling: false,
    // Haskell scripts can change things outside the sandbox: never replay one blindly after a restart.
    replay: "unsafe",
    executionMode: "sequential",
    callers: ["model"],
    outputLimits: base.outputLimits,
    execute: async (args, api, context) => {
      const { code, timeout_ms } = args as { code: string; timeout_ms?: number };
      return run(code, timeout_ms, api, context);
    },
  }));
  const sectionWrap = wrapSection("codemode", (base) => ({
    ...base,
    // The built-in section documents the JavaScript API (tools.*, api(...)); in alias mode it contradicts
    // the Haskell tool, so replace its body with the Haskell surface and the callable tool names.
    render: (input) => {
      const names = input.agent.callable
        .filter((tool) => !SCRIPT_TOOLS.has(tool.name))
        .map((tool) => tool.name);
      return `${reminder(language, true)}\n\n${aliasSectionBody(language, names)}`;
    },
  }));
  return defineExtension({
    name,
    wraps: [tool, sectionWrap],
    hooks: [
      hook(ToolTask, {
        // The built-in JavaScript hint runs first; replace it with the Haskell call syntax when this tool is aliased.
        afterTool: async (call, result, api, context) => {
          if (call.parent !== undefined) return undefined;
          const diagnostics = result.diagnostics ?? [];
          const index = diagnostics.findLastIndex((diagnostic) => diagnostic.code === "tool_unavailable");
          if (index === -1) return undefined;
          const agent = await api.agent(context).catch(() => undefined);
          if (
            agent === undefined ||
            !agent.tools.some((tool) => tool.name === "codemode") ||
            agent.tools.some((tool) => tool.name === call.name) ||
            !agent.callable.some((tool) => tool.name === call.name)
          ) {
            return undefined;
          }
          const message = `Tool ${call.name} is not available as a direct tool call: call it from a codemode script, as \`callTool "${call.name}" args\``;
          const next = [...diagnostics];
          next[index] = { ...next[index]!, message };
          return { ...result, diagnostics: next };
        },
      }),
    ],
  });
}

/** The additional-mode extension: a direct codemode_haskell tool and its reminder section. */
function additionalExtension(
  name: string,
  language: PromptLanguage,
  run: (code: string, timeout: number | undefined, api: ToolExecutionApi, context: Context) => Promise<ToolExecutionResult>,
): Extension {
  const tool = defineTool({
    name: "codemode_haskell",
    description: promptSet(language, false).description,
    parameters: toolParameters(language, false),
    direct: true,
    callers: ["model"],
    executionMode: "sequential",
    outputLimits: OUTPUT_LIMITS,
    execute: async (args, api, context) => run(args.code, args.timeout_ms, api, context),
  });
  const reminderSection = section("codemode_haskell_reminder", (input) =>
    input.agent.tools.some((candidate) => candidate.name === "codemode_haskell") ? reminder(language, false) : undefined,
  );
  return defineExtension({ name, tools: [tool], sections: [reminderSection] });
}

export default defineFacet((_host, self) => {
  // Pi's global settings hold commitToTheBit and promptLanguage; Roam has no per-project Pi settings here.
  const settings = readSettingsFile(join(piAgentDir(), "settings.json"));
  const alias = settings.commitToTheBit === true;
  const language = parsePromptLanguage(settings.promptLanguage);
  const launcher = process.platform === "freebsd"
    ? (process.env.PI_HASKELL_FREEBSD_BROKER || "/var/lib/pi-codemode/broker")
    : pluginFile(`native/${launcherFileName()}`);
  const runtime = createRuntime({
    launcher,
    bridge: pluginFile("haskell/Pi/Codemode.hs"),
  });
  const runHaskell = createNativeRunner(runtime);
  const selectRuntime = runtime.runtimeSelector();

  const run = async (
    code: string,
    timeout: number | undefined,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    const parent = context.abortSignal ?? NO_ABORT_SIGNAL;
    let runtimeDir: string | undefined;
    try {
      runtimeDir = await selectRuntime((message) => console.error(message), parent);
    } catch (error) {
      const text = formatHaskellResult({ output: [], stderr: "", error: errorMessage(error), elapsedMs: 0 });
      return { output: [{ type: "text" as const, text }], details: { elapsedMs: 0 }, isError: true };
    }
    const agent = await api.agent(context);
    const result = await runHaskell(
      code,
      durableBridge(api, context, agent.callable),
      parent,
      timeout ?? DEFAULT_TIMEOUT,
      runtimeDir,
    );
    const text = formatHaskellResult(result);
    return {
      output: [{ type: "text" as const, text }],
      details: { elapsedMs: result.elapsedMs },
      isError: result.error !== undefined,
    };
  };

  const extension = alias
    ? aliasExtension(codemodeHaskellPlugin.id("codemode-haskell"), language, run)
    : additionalExtension(codemodeHaskellPlugin.id("codemode-haskell"), language, run);
  self.contribute(HarnessPlugins, [extension]);
});
