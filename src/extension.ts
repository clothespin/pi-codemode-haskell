import { Text } from "@earendil-works/pi-tui";
import { highlightCode, keyHint, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_TIMEOUT, MAX_CONCURRENT_CALLS, runHaskell } from "./sandbox.ts";

import { runtimeSelector } from './runtime.mjs';

const NAME = "codemode_haskell";
const SCRIPT_TOOLS = new Set([NAME, "codemode"]);
const description = [
  'Use for complex tool work: many calls, loops, filters, joins, or parallel calls.',
  'Prefer over Bash/Python orchestration. One simple call: use the direct tool.',
  'Import Pi.Codemode and Data.Aeson; emit results with emit or emitJson.',
  'callTool throws; tryTool returns Either; concurrentlyTools runs up to four calls.',
].join("\n");
const selectionRules = [
  'Use codemode_haskell for multi-call, loop, filter, join, or parallel tool work.',
  'Prefer codemode_haskell over Bash/Python heredocs for tool orchestration.',
  'Use direct tools for one simple call.',
];
const turnReminder = 'Use codemode_haskell for complex tool work; prefer it over Bash/Python orchestration.';

export function bridgeFor(ctx: ExtensionToolContext, guidelines: (name: string) => readonly string[]) {
  const callable = new Map(ctx.tools.filter(tool => !SCRIPT_TOOLS.has(tool.name)).map(tool => [tool.name, tool]));
  return async (request: Record<string, unknown>, signal: AbortSignal) => {
    if (request.op === "list") {
      return { value: Array.from(callable.values(), ({ name, description }) => ({ name, description })) };
    }
    const tool = typeof request.name === "string" ? callable.get(request.name) : undefined;
    if (request.op === "describe") {
      return { value: tool ? {
        name: tool.name, description: tool.description, guidelines: guidelines(tool.name),
        inputSchema: tool.parameters, outputSchema: tool.outputSchema ?? { type: "string" },
      } : null };
    }
    if (request.op !== "call") return { error: "Unknown Haskell bridge operation" };
    if (!tool) return { error: "Tool is not callable; use listTools to discover tools" };
    if (!request.args || typeof request.args !== "object" || Array.isArray(request.args)) {
      return { error: "Tool arguments must be a JSON object" };
    }
    signal.throwIfAborted();
    const { result, isError } = await ctx.executeTool(tool.name, request.args, { signal });
    const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (tool.outputSchema && result.structuredContent !== undefined) return { value: result.structuredContent };
    if (isError) return { error: text || `${tool.name} failed` };
    return { value: text };
  };
}

export default function (pi: ExtensionAPI) {
  const selectRuntime = runtimeSelector();
  if (typeof pi.on === 'function') pi.on('before_agent_start', event => {
    const options = event.systemPromptOptions;
    if (options.selectedTools.includes(NAME) && !options.promptGuidelines.includes(turnReminder)) {
      options.promptGuidelines.push(turnReminder);
    }
  });
  const guidelines = new Map<string, readonly string[]>();
  pi.registerTool({
    name: NAME,
    label: NAME,
    description,
    promptSnippet: "Run complex tool workflows in sandboxed Haskell.",
    promptGuidelines: selectionRules,
    renderCall(args, theme, context) {
      const view = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      const title = theme.fg("toolTitle", theme.bold(NAME));
      const code = typeof args?.code === "string" ? args.code : "";
      // Only normalize the preview. Whitespace is significant to GHC.
      const source = code.replace(/\r\n?/g, "\n").replace(/\t/g, "        ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "").trimEnd();
      const lines = source ? source.split("\n") : [];
      const shown = context.expanded ? lines : lines.slice(0, 10);
      const parts = [title];
      if (shown.length) parts.push(...highlightCode(shown.join("\n"), "haskell"));
      const hidden = lines.length - shown.length;
      if (hidden) parts.push(theme.fg("muted", `… ${hidden} more ${hidden === 1 ? "line" : "lines"} · ${keyHint("app.tools.expand", "to expand")}`));
      view.setText(parts.join("\n"));
      return view;
    },

    parameters: Type.Object({
      code: Type.String({ description: "Indented multiline Haskell with main :: IO (), no fences." }),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 120_000, description: `Includes compilation (default ${DEFAULT_TIMEOUT}).` })),
    }),
    exposure: "model-only",
    executionMode: "sequential",
    reachesTools: () => "all",
    prepareLoadout(loadout) {
      guidelines.clear();
      for (const { name } of loadout.registered) guidelines.set(name, loadout.getPromptGuidelines(name));
      return undefined;
    },
    async execute(_id, { code, timeout_ms }, signal, _onUpdate, ctx) {
      const runtime = await selectRuntime((message: string, level: 'warning' | 'info') => {
        if (ctx.hasUI) ctx.ui.notify(message, level);
        else console.error(message);
      }, signal);
      const result = await runHaskell(code, bridgeFor(ctx, name => guidelines.get(name) ?? []), signal, timeout_ms ?? DEFAULT_TIMEOUT, runtime);
      const text = [
        `Haskell script ${result.error ? "failed" : "completed"} (${result.elapsedMs} ms)`,
        ...result.output,
        ...(result.stderr.trim() ? [`Diagnostics:\n${result.stderr.trimEnd()}`] : []),
        ...(result.error ? [`Script error: ${result.error}`] : []),
      ].join("\n");
      return { content: [{ type: "text" as const, text }], details: { elapsedMs: result.elapsedMs }, isError: result.error !== undefined };
    },
  });
}
