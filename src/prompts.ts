import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type PromptLanguage = "english" | "aLittleChinese" | "veryChinese";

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
    'Import Pi.Codemode and Data.Aeson; emit results with emit or emitJson.',
    'callTool throws; tryTool returns Either; concurrentlyTools runs up to 128 calls.'
  ].join("\n"),
  rules: [
    'Use codemode_haskell for multi-call, loop, filter, join, or parallel work.',
    'Prefer codemode_haskell over Bash/Python heredocs.',
    'Use direct tools for a single call.',
    'Tool results are aeson Values: read them with (.:), getField or keys; there is no aeson-lens.'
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
    '单次调用用直接工具。',
    '工具结果是 aeson Value：用 (.:)、getField 或 keys 读取；没有 aeson-lens。'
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
    'Write Haskell with main :: IO (), importing Pi.Codemode and Data.Aeson; do not write JavaScript.',
    'Tool results are aeson Values: read them with (.:), getField or keys; there is no aeson-lens.'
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
    '编写 Haskell，必须有 main :: IO ()，导入 Pi.Codemode 和 Data.Aeson；不要写 JavaScript。',
    '工具结果是 aeson Value：用 (.:)、getField 或 keys 读取；没有 aeson-lens。'
  ],
  snippet: "用 sandboxed Haskell（不是 JavaScript）执行复杂工具任务。",
  code: "多行 Haskell（不是 JavaScript）；必须有 main :: IO ()；不要用 Markdown 代码围栏。",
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
