import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type PromptLanguage = "english" | "aLittleChinese" | "veryChinese";

/** The one script shape every prompt set shows: main, one call, one emit. */
const SKELETON = 'main :: IO (); main = do { v <- callTool "bash" (object ["command" .= "ls"]); emitJson v }';
const SHAPE_EN = `Shape: ${SKELETON}`;
const SHAPE_ZH = `形态：${SKELETON}`;
const PRELUDE_EN = 'Prelude imports Pi.Codemode, Data.Aeson, Data.Aeson.Types (parseEither, parseMaybe), Data.Text (Text, T), Data.Vector (V), Data.Aeson.KeyMap (KM), Data.Aeson.Key (Key, fromText, toText), Data.Map (Map), Data.Foldable (toList), Control.Monad (forM, forM_, when, unless), Data.Maybe (fromMaybe, mapMaybe, catMaybes, listToMaybe), Data.List (sort, sortOn, find, intercalate, isPrefixOf, isInfixOf), Data.Char (isDigit, isSpace, toLower), Data.Either, Data.Function (on), Text.Printf; LambdaCase, TupleSections, BlockArguments, ScopedTypeVariables and MultiWayIf are on.';
const PRELUDE_ZH = '预置导入：Pi.Codemode、Data.Aeson、Data.Aeson.Types（parseEither、parseMaybe）、Data.Text（Text、T）、Data.Vector（V）、Data.Aeson.KeyMap（KM）、Data.Aeson.Key（Key、fromText、toText）、Data.Map（Map）、Data.Foldable（toList）、Control.Monad（forM、forM_、when、unless）、Data.Maybe（fromMaybe、mapMaybe、catMaybes、listToMaybe）、Data.List（sort、sortOn、find、intercalate、isPrefixOf、isInfixOf）、Data.Char（isDigit、isSpace、toLower）、Data.Either、Data.Function（on）、Text.Printf；已启用 LambdaCase、TupleSections、BlockArguments、ScopedTypeVariables、MultiWayIf。';

export interface PromptSet {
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
    'Pi.Codemode and Data.Aeson are pre-imported; emit results with emit or emitJson.',
    'Text is not String: use T.length/T.lines/T.null/T.unpack; KM.lookup takes a Key (fromText).',
    'callTool throws; tryTool returns Either; concurrentlyTools runs up to 128 calls.'
  ].join("\n"),
  rules: [
    'Use codemode_haskell for multi-call, loop, filter, join, or parallel work.',
    'Prefer codemode_haskell over Bash/Python heredocs.',
    'Use direct tools for a single call.',
    'Tool results are aeson Values: read them with (.:), getField or objectKeys; there is no aeson-lens.'
  ],
  snippet: "Run complex tool workflows in sandboxed Haskell.",
  code: `Indented multiline Haskell with ${SKELETON.split(";")[0]}, no fences. ${SHAPE_EN} ${PRELUDE_EN}`,
  timeout: (n: number) => `Includes compilation (default ${n}).`,
};
const chinese: PromptSet = {
  description: [
    '复杂工具任务：多次调用、循环、筛选、合并、并行。',
    '优先于 Bash/Python；单次调用用直接工具。',
    '已预置导入 Pi.Codemode、Data.Aeson；用 emit 或 emitJson 输出。',
    'Text 不是 String：用 T.length、T.lines、T.null、T.unpack；KM.lookup 的参数是 Key（用 fromText）。',
    'callTool 抛错；tryTool 返回 Either；concurrentlyTools 最多并行 128 次。'
  ].join("\n"),
  rules: [
    '复杂工具任务用 codemode_haskell：多次调用、循环、筛选、合并、并行。',
    '优先用 codemode_haskell，避免 Bash/Python heredoc。',
    '单次调用用直接工具。',
    '工具结果是 aeson Value：用 (.:)、getField 或 objectKeys 读取；没有 aeson-lens。'
  ],
  snippet: "用 sandboxed Haskell 执行复杂工具任务。",
  code: `多行 Haskell；必须有 main :: IO ()；不要用 Markdown 代码围栏。${SHAPE_ZH} ${PRELUDE_ZH}`,
  timeout: (n: number) => `包含编译（默认 ${n}）。`,
};
const englishAlias: PromptSet = {
  description: [
    'Runs sandboxed Haskell, not JavaScript. Use codemode for complex tool work: many calls, loops, filters, joins, or parallel calls.',
    'Prefer over Bash/Python. Single call: use the direct tool.',
    'Pi.Codemode and Data.Aeson are pre-imported; emit results with emit or emitJson.',
    'Text is not String: use T.length/T.lines/T.null/T.unpack; KM.lookup takes a Key (fromText).',
    'callTool throws; tryTool returns Either; concurrentlyTools runs up to 128 calls.'
  ].join("\n"),
  rules: [
    'Use codemode for multi-call, loop, filter, join, or parallel work; in this session codemode runs Haskell, not JavaScript.',
    'Prefer codemode over Bash/Python heredocs.',
    'Use direct tools for a single call.',
    'Write Haskell with main :: IO (); do not write JavaScript.',
    'Tool results are aeson Values: read them with (.:), getField or objectKeys; there is no aeson-lens.'
  ],
  snippet: "Run complex tool workflows in sandboxed Haskell (not JavaScript).",
  code: `Indented multiline Haskell (not JavaScript) with ${SKELETON.split(";")[0]}, no fences. ${SHAPE_EN} ${PRELUDE_EN}`,
  timeout: (n: number) => `Includes compilation (default ${n}).`,
};
const chineseAlias: PromptSet = {
  description: [
    '本会话的 codemode 运行 sandboxed Haskell（不是 JavaScript），用于复杂工具任务：多次调用、循环、筛选、合并、并行。',
    '优先于 Bash/Python；单次调用用直接工具。',
    '已预置导入 Pi.Codemode、Data.Aeson；用 emit 或 emitJson 输出。',
    'Text 不是 String：用 T.length、T.lines、T.null、T.unpack；KM.lookup 的参数是 Key（用 fromText）。',
    'callTool 抛错；tryTool 返回 Either；concurrentlyTools 最多并行 128 次。'
  ].join("\n"),
  rules: [
    '复杂工具任务用 codemode（本会话运行 Haskell，不是 JavaScript）：多次调用、循环、筛选、合并、并行。',
    '优先用 codemode，避免 Bash/Python heredoc。',
    '单次调用用直接工具。',
    '编写 Haskell，必须有 main :: IO ()；不要写 JavaScript。',
    '工具结果是 aeson Value：用 (.:)、getField 或 objectKeys 读取；没有 aeson-lens。'
  ],
  snippet: "用 sandboxed Haskell（不是 JavaScript）执行复杂工具任务。",
  code: `多行 Haskell（不是 JavaScript）；必须有 main :: IO ()；不要用 Markdown 代码围栏。${SHAPE_ZH} ${PRELUDE_ZH}`,
  timeout: (n: number) => `包含编译（默认 ${n}）。`,
};
const englishReminder = "Use codemode_haskell for complex tool work; prefer it over Bash/Python.";
const chineseReminder = "复杂工具任务用 codemode_haskell，优先于 Bash/Python。";
const englishAliasReminder = "Use codemode for complex tool work; in this session codemode runs Haskell, not JavaScript; prefer it over Bash/Python.";
const chineseAliasReminder = "复杂工具任务用 codemode（本会话运行 Haskell，不是 JavaScript），优先于 Bash/Python。";

export function promptSet(language: PromptLanguage, alias: boolean): PromptSet {
  if (language === "veryChinese") return alias ? chineseAlias : chinese;
  return alias ? englishAlias : english;
}

export function reminder(language: PromptLanguage, alias: boolean): string {
  if (language === "english") return alias ? englishAliasReminder : englishReminder;
  return alias ? chineseAliasReminder : chineseReminder;
}

/**
 * The alias-mode codemode section body: replaces the built-in JavaScript section's docs with the Haskell
 * surface, negating the `tools.*`/`api(...)` idioms that section teaches, and lists the callable tool names
 * (schemas stay on demand via listTools/describeTool).
 */
export function aliasSectionBody(language: PromptLanguage, callableNames: readonly string[]): string {
  // Only veryChinese is fully Chinese, matching promptSet: aLittleChinese keeps the English body
  // so its lone Chinese line is the reminder.
  const lines = language !== "veryChinese"
    ? [
        'Scripts call tools only with callTool (throws), tryTool (returns Either), or concurrentlyTools; there are no tools.* or api(...) functions. Discover schemas with listTools and describeTool.',
        SHAPE_EN,
        PRELUDE_EN,
      ]
    : [
        '脚本只能通过 callTool（抛错）、tryTool（返回 Either）或 concurrentlyTools 调用工具；没有 tools.* 或 api(...) 函数。用 listTools 与 describeTool 查看模式。',
        SHAPE_ZH,
        PRELUDE_ZH,
      ];
  if (callableNames.length) lines.push(language === "english" ? `Callable tools: ${callableNames.join(", ")}` : `可调用的工具：${callableNames.join(", ")}`);
  return lines.join("\n");
}

export function parsePromptLanguage(value: unknown): PromptLanguage {
  return value === "aLittleChinese" || value === "veryChinese" ? value : "english";
}

export function readSettingsFile(path: string): Record<string, unknown> {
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

function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

function normalizeAgentDir(input: string): string {
  let normalized = input;
  if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);
  if (normalized === "~") return homedir();
  if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
    return join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
  return normalized;
}

/** Pi's agent config directory, read at each call (never cached at module load). */
export function piAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return normalizeAgentDir(envDir);
  return join(homedir(), ".pi", "agent");
}
