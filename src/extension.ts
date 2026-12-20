import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { getAgentDir, highlightCode, keyHint, ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bridgeFor } from "./bridge.ts";
import { DEFAULT_TIMEOUT, MAX_CONCURRENT_CALLS, runHaskell } from "./sandbox.ts";
import { renderOutput } from "./render.ts";

import { runtimeSelector } from './runtime.ts';

export { bridgeFor } from "./bridge.ts";

const DEFAULT_NAME = "codemode_haskell";
const ALIAS_NAME = "codemode";
type PromptLanguage = "english" | "aLittleChinese" | "veryChinese";
interface PromptSet {
  description: string;
  rules: readonly string[];
  snippet: string;
  code: string;
  timeout: (n: number) => string;
}
const english: PromptSet = {
  description: [
    'Use for complex tool work: many calls, loops, filters, joins, or parallel calls.',
    'Prefer over Bash/Python. Single call: use the direct tool.',
    'Import Pi.Codemode and Data.Aeson; emit results with emit or emitJson.',
    'callTool throws; tryTool returns Either; concurrentlyTools runs up to 128 calls.'
  ].join("\n"),
  rules: [
    'Use codemode_haskell for multi-call, loop, filter, join, or parallel work.',
    'Prefer codemode_haskell over Bash/Python heredocs.',
    'Use direct tools for a single call.'
  ],
  snippet: "Run complex tool workflows in sandboxed Haskell.",
  code: "Indented multiline Haskell with main :: IO (), no fences.",
  timeout: (n: number) => `Includes compilation (default ${n}).`,
};
const chinese: PromptSet = {
  description: [
    '复杂工具任务：多次调用、循环、筛选、合并、并行。',
    '优先于 Bash/Python；单次调用用直接工具。',
    '导入 Pi.Codemode、Data.Aeson；用 emit 或 emitJson 输出。',
    'callTool 抛错；tryTool 返回 Either；concurrentlyTools 最多并行 128 次。'
  ].join("\n"),
  rules: [
    '复杂工具任务用 codemode_haskell：多次调用、循环、筛选、合并、并行。',
    '优先用 codemode_haskell，避免 Bash/Python heredoc。',
    '单次调用用直接工具。'
  ],
  snippet: "用 sandboxed Haskell 执行复杂工具任务。",
  code: "多行 Haskell；必须有 main :: IO ()；不要用 Markdown 代码围栏。",
  timeout: (n: number) => `包含编译（默认 ${n}）。`,
};
const englishAlias: PromptSet = {
  description: [
    'Runs sandboxed Haskell, not JavaScript. Use codemode for complex tool work: many calls, loops, filters, joins, or parallel calls.',
    'Prefer over Bash/Python. Single call: use the direct tool.',
    'Import Pi.Codemode and Data.Aeson; emit results with emit or emitJson.',
    'callTool throws; tryTool returns Either; concurrentlyTools runs up to 128 calls.'
  ].join("\n"),
  rules: [
    'Use codemode for multi-call, loop, filter, join, or parallel work; in this session codemode runs Haskell, not JavaScript.',
    'Prefer codemode over Bash/Python heredocs.',
    'Use direct tools for a single call.',
    'Write Haskell with main :: IO (), importing Pi.Codemode and Data.Aeson; do not write JavaScript.'
  ],
  snippet: "Run complex tool workflows in sandboxed Haskell (not JavaScript).",
  code: "Indented multiline Haskell (not JavaScript) with main :: IO (), no fences.",
  timeout: (n: number) => `Includes compilation (default ${n}).`,
};
const chineseAlias: PromptSet = {
  description: [
    '本会话的 codemode 运行 sandboxed Haskell（不是 JavaScript），用于复杂工具任务：多次调用、循环、筛选、合并、并行。',
    '优先于 Bash/Python；单次调用用直接工具。',
    '导入 Pi.Codemode、Data.Aeson；用 emit 或 emitJson 输出。',
    'callTool 抛错；tryTool 返回 Either；concurrentlyTools 最多并行 128 次。'
  ].join("\n"),
  rules: [
    '复杂工具任务用 codemode（本会话运行 Haskell，不是 JavaScript）：多次调用、循环、筛选、合并、并行。',
    '优先用 codemode，避免 Bash/Python heredoc。',
    '单次调用用直接工具。',
    '编写 Haskell，必须有 main :: IO ()，导入 Pi.Codemode 和 Data.Aeson；不要写 JavaScript。'
  ],
  snippet: "用 sandboxed Haskell（不是 JavaScript）执行复杂工具任务。",
  code: "多行 Haskell（不是 JavaScript）；必须有 main :: IO ()；不要用 Markdown 代码围栏。",
  timeout: (n: number) => `包含编译（默认 ${n}）。`,
};
const englishReminder = "Use codemode_haskell for complex tool work; prefer it over Bash/Python.";
const chineseReminder = "复杂工具任务用 codemode_haskell，优先于 Bash/Python。";
const englishAliasReminder = "Use codemode for complex tool work; in this session codemode runs Haskell, not JavaScript; prefer it over Bash/Python.";
const chineseAliasReminder = "复杂工具任务用 codemode（本会话运行 Haskell，不是 JavaScript），优先于 Bash/Python。";
function promptSet(language: PromptLanguage, alias: boolean): PromptSet {
  if (language === "veryChinese") return alias ? chineseAlias : chinese;
  return alias ? englishAlias : english;
}
function reminder(language: PromptLanguage, alias: boolean): string {
  if (language === "english") return alias ? englishAliasReminder : englishReminder;
  return alias ? chineseAliasReminder : chineseReminder;
}
function configuredLanguage(pi: ExtensionAPI): PromptLanguage {
  let value: unknown;
  try {
    value = typeof pi.getSettings === "function"
      ? (pi.getSettings() as { promptLanguage?: unknown }).promptLanguage
      : undefined;
  } catch {
    // Action methods throw while the extension is still loading; treat that as the default.
    return "english";
  }
  return value === "aLittleChinese" || value === "veryChinese" ? value : "english";
}
function readSettingsFile(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}
function projectTrustedAtLoad(cwd: string, agentDir: string, globalSettings: Record<string, unknown>): boolean {
  try {
    if (existsSync(join(agentDir, "trust.json"))) {
      const decision = new ProjectTrustStore(agentDir).get(cwd);
      if (typeof decision === "boolean") return decision;
    }
  } catch {
    // Ignore a malformed or unreadable trust store and use the configured default.
  }
  return globalSettings.defaultProjectTrust === "always";
}
function commitToTheBit(pi: ExtensionAPI): boolean {
  try {
    if (typeof pi.getSettings === "function") {
      const settings = pi.getSettings() as { commitToTheBit?: unknown } | undefined;
      return settings?.commitToTheBit === true;
    }
  } catch {
    // pi.getSettings() is unavailable while the extension loads. Read the settings
    // files now because the tool name must be known before Pi decides which
    // replaceable built-in extensions to keep.
  }
  try {
    const agentDir = getAgentDir();
    const cwd = process.cwd();
    const globalSettings = readSettingsFile(join(agentDir, "settings.json"));
    const projectSettings = projectTrustedAtLoad(cwd, agentDir, globalSettings)
      ? readSettingsFile(join(cwd, ".pi", "settings.json"))
      : {};
    const value = projectSettings.commitToTheBit !== undefined
      ? projectSettings.commitToTheBit
      : globalSettings.commitToTheBit;
    return value === true;
  } catch {
    return false;
  }
}

// pi.getSettings() is unavailable during extension loading, so prompt text is
// resolved lazily: the harness reads these fields only after the runtime is bound.
function localizedParameters(language: () => PromptLanguage, alias: boolean) {
  const parameters = Type.Object({
    code: Type.String({ description: promptSet(language(), alias).code }),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 120_000, description: promptSet(language(), alias).timeout(DEFAULT_TIMEOUT) })),
  });
  const localize = (schema: { description?: string }, text: () => string) =>
    Object.defineProperty(schema, "description", { get: text, enumerable: true, configurable: true });
  localize(parameters.properties.code, () => promptSet(language(), alias).code);
  localize(parameters.properties.timeout_ms, () => promptSet(language(), alias).timeout(DEFAULT_TIMEOUT));
  return parameters;
}

export default function (pi: ExtensionAPI) {
  const alias = commitToTheBit(pi);
  const name = alias ? ALIAS_NAME : DEFAULT_NAME;
  const selectRuntime = runtimeSelector();
  const language = (): PromptLanguage => configuredLanguage(pi);
  if (typeof pi.on === 'function') pi.on('before_agent_start', event => {
    const options = event.systemPromptOptions;
    if (!options.selectedTools.includes(name)) return;
    // Keep the reminder system-authored. Returning a custom message makes Pi send
    // it as a user-role message, which models can mistake for words the user typed.
    // A dedicated final system-prompt section keeps the authority unambiguous.
    options.sections ??= {};
    options.sections[`${name}_reminder`] = reminder(configuredLanguage(pi), alias);
  });
  const guidelines = new Map<string, readonly string[]>();
  pi.registerTool({
    name,
    label: name,
    get description() { return promptSet(language(), alias).description; },
    get promptSnippet() { return promptSet(language(), alias).snippet; },
    get promptGuidelines() { return promptSet(language(), alias).rules; },
    renderCall(args, theme, context) {
      const view = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      const title = theme.fg("toolTitle", theme.bold(name));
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
    // Formatting belongs here, not in execute: the model reads execute's text.
    renderResult(result, { expanded }, theme, context) {
      const view = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
      const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
      view.setText(renderOutput({
        text,
        script: typeof context.args?.code === "string" ? context.args.code : "",
        expanded,
        isError: context.isError,
        expandHint: () => context.keyHint("app.tools.expand", "to expand"),
      }, theme));
      return view;
    },

    parameters: localizedParameters(language, alias),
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
