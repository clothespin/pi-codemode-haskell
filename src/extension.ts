import { Text } from "@earendil-works/pi-tui";
import { highlightCode, keyHint, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bridgeFor } from "./bridge.ts";
import { DEFAULT_TIMEOUT, MAX_CONCURRENT_CALLS, runHaskell } from "./sandbox.ts";

import { runtimeSelector } from './runtime.ts';

export { bridgeFor } from "./bridge.ts";

const NAME = "codemode_haskell";
type PromptLanguage = "english" | "aLittleChinese" | "veryChinese";
const english = {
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
const chinese = {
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
const englishReminder = "Use codemode_haskell for complex tool work; prefer it over Bash/Python.";
const chineseReminder = "复杂工具任务用 codemode_haskell，优先于 Bash/Python。";
function promptSet(language: PromptLanguage) {
  return language === "veryChinese" ? chinese : english;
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

// pi.getSettings() is unavailable during extension loading, so prompt text is
// resolved lazily: the harness reads these fields only after the runtime is bound.
function localizedParameters(language: () => PromptLanguage) {
  const parameters = Type.Object({
    code: Type.String({ description: promptSet(language()).code }),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 120_000, description: promptSet(language()).timeout(DEFAULT_TIMEOUT) })),
  });
  const localize = (schema: { description?: string }, text: () => string) =>
    Object.defineProperty(schema, "description", { get: text, enumerable: true, configurable: true });
  localize(parameters.properties.code, () => promptSet(language()).code);
  localize(parameters.properties.timeout_ms, () => promptSet(language()).timeout(DEFAULT_TIMEOUT));
  return parameters;
}

export default function (pi: ExtensionAPI) {
  const selectRuntime = runtimeSelector();
  const language = (): PromptLanguage => configuredLanguage(pi);
  if (typeof pi.on === 'function') pi.on('before_agent_start', event => {
    const options = event.systemPromptOptions;
    if (!options.selectedTools.includes(NAME)) return;
    const reminder = configuredLanguage(pi) === "english" ? englishReminder : chineseReminder;
    // Keep the reminder system-authored. Returning a custom message makes Pi send
    // it as a user-role message, which models can mistake for words the user typed.
    // A dedicated final system-prompt section keeps the authority unambiguous.
    options.sections ??= {};
    options.sections.codemode_haskell_reminder = reminder;
  });
  const guidelines = new Map<string, readonly string[]>();
  pi.registerTool({
    name: NAME,
    label: NAME,
    get description() { return promptSet(language()).description; },
    get promptSnippet() { return promptSet(language()).snippet; },
    get promptGuidelines() { return promptSet(language()).rules; },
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

    parameters: localizedParameters(language),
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
      const formatOutputLines = (lines: string[]): string[] => {
        return lines.map(line => {
          const trimmed = line.trimStart();
          // Pretty-print JSON objects/arrays, interpreting escape sequences
          if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
              const parsed = JSON.parse(line);
              return '```json\n' + JSON.stringify(parsed, null, 2) + '\n```';
            } catch { /* fall through */ }
          }
          // Wrap multi-line or code-like output in fenced blocks for syntax highlighting
          if (line.includes('\n') || /^(pub |fn |def |import |class |struct |module )/.test(trimmed)) {
            let lang = 'text';
            if (/pub struct|pub fn|fn \w+\s*\(|impl /m.test(line)) lang = 'rust';
            else if (/import Data\.|import Pi\.Codemode|main :: IO/.test(line)) lang = 'haskell';
            else if (/^\s*\{|\[\s*\w+/.test(line)) lang = 'json';
            // Apply syntax highlighting for the block preview
            const highlighted = highlightCode(line, lang === 'text' ? undefined : lang);
            // highlightCode returns string[]; join for output
            const pretty = Array.isArray(highlighted) ? highlighted.join('\n') : highlighted;
            return '```' + lang + '\n' + pretty + '\n```';
          }
          return line;
        });
      };
      const text = [
        `Haskell script ${result.error ? "failed" : "completed"} (${result.elapsedMs} ms)`,
        ...formatOutputLines(result.output),
        ...(result.stderr.trim() ? [`Diagnostics:\n${result.stderr.trimEnd()}`] : []),
        ...(result.error ? [`Script error: ${result.error}`] : []),
      ].join("\n");
      return { content: [{ type: "text" as const, text }], details: { elapsedMs: result.elapsedMs }, isError: result.error !== undefined };
    },
  });
}
