import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { getAgentDir, highlightCode, keyHint, ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bridgeFor } from "./bridge.ts";
import { DEFAULT_TIMEOUT, MAX_CONCURRENT_CALLS, runHaskell } from "./sandbox.ts";
import { renderOutput } from "./render.ts";

import { runtimeSelector } from './runtime.ts';
import { projectSettingsMayAffectAlias, syncAliasSettings, type AliasSettingsResult } from "./alias-settings.ts";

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
const RUNTIME_TRUST_KEY = "__piCodemodeHaskellRuntimeTrust";

interface RuntimeTrustState {
  runtime: boolean;
  saved: boolean | null;
}

function runtimeTrustOverrides(): Map<string, RuntimeTrustState> {
  const state = globalThis as unknown as Record<string, unknown>;
  const existing = state[RUNTIME_TRUST_KEY];
  if (existing instanceof Map) return existing as Map<string, RuntimeTrustState>;
  const overrides = new Map<string, RuntimeTrustState>();
  state[RUNTIME_TRUST_KEY] = overrides;
  return overrides;
}

function runtimeTrustKey(cwd: string, agentDir: string): string {
  return `${agentDir}\n${cwd}`;
}

function savedTrust(cwd: string, agentDir: string): boolean | null {
  try {
    if (!existsSync(join(agentDir, "trust.json"))) return null;
    const decision = new ProjectTrustStore(agentDir).get(cwd);
    return typeof decision === "boolean" ? decision : null;
  } catch {
    return null;
  }
}

function setRuntimeTrust(cwd: string, agentDir: string, trusted: boolean): void {
  runtimeTrustOverrides().set(runtimeTrustKey(cwd, agentDir), {
    runtime: trusted,
    saved: savedTrust(cwd, agentDir),
  });
}

function cliProjectTrustOverride(): boolean | undefined {
  let override: boolean | undefined;
  for (const arg of process.argv) {
    if (arg === "--approve" || arg === "-a") override = true;
    else if (arg === "--no-approve" || arg === "-na") override = false;
  }
  return override;
}

function projectTrustedAtLoad(cwd: string, agentDir: string, globalSettings: Record<string, unknown>): boolean {
  const cliOverride = cliProjectTrustOverride();
  if (cliOverride !== undefined) return cliOverride;
  const saved = savedTrust(cwd, agentDir);
  const runtime = runtimeTrustOverrides().get(runtimeTrustKey(cwd, agentDir));
  const fallback = globalSettings.defaultProjectTrust === "always";
  if (runtime) {
    // A saved-trust edit invalidates the cached runtime decision. Otherwise,
    // retain session-only and CLI trust overrides across extension reloads.
    if (saved === runtime.saved) return runtime.runtime;
    return saved ?? fallback;
  }
  return saved ?? fallback;
}
function runtimeCommitToTheBit(pi: ExtensionAPI): boolean | undefined {
  try {
    if (typeof pi.getSettings === "function") {
      const settings = pi.getSettings() as { commitToTheBit?: unknown } | undefined;
      return settings?.commitToTheBit === true;
    }
  } catch {
    // Action methods are unavailable while an extension is loading.
  }
  return undefined;
}

function fileCommitToTheBit(): boolean {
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

function commitToTheBit(pi: ExtensionAPI): boolean {
  return runtimeCommitToTheBit(pi) ?? fileCommitToTheBit();
}

const RELOAD_COMMAND = "codemode-haskell-alias-reload";
const RELOAD_PENDING_KEY = "__piCodemodeHaskellAliasReloadPending";

interface AliasConfiguration {
  alias: boolean;
  sync?: AliasSettingsResult;
  canManage: boolean;
  reconcile: boolean;
}

function canManageAlias(pi: ExtensionAPI): boolean {
  return typeof pi.registerCommand === "function"
    && typeof pi.sendUserMessage === "function"
    && typeof pi.on === "function";
}

/**
 * Pi resolves built-in extension paths before loading file extensions. Alias
 * mode therefore needs a settings update plus a reload when the built-in set
 * changes. Pre-trust extensions can be reused, so session_start also reconciles
 * the effective runtime settings instead of assuming the factory ran again.
 */
function aliasConfiguration(pi: ExtensionAPI): AliasConfiguration {
  const runtimeAlias = runtimeCommitToTheBit(pi);
  const canManage = canManageAlias(pi);
  // Pi exposes settings only after extension loading. Keep the runtime-settings
  // path for embedders and tests; file-backed startup uses the synchronous
  // settings update below.
  if (runtimeAlias !== undefined || !canManage) {
    return { alias: runtimeAlias ?? commitToTheBit(pi), canManage, reconcile: false };
  }
  let reconcile = false;
  try {
    const agentDir = getAgentDir();
    const cwd = process.cwd();
    const globalPath = join(agentDir, "settings.json");
    const globalSettings = readSettingsFile(globalPath);
    const projectTrusted = projectTrustedAtLoad(cwd, agentDir, globalSettings);
    const projectPath = join(cwd, ".pi", "settings.json");
    const projectSettings = readSettingsFile(projectPath);
    reconcile = !projectTrusted && projectSettingsMayAffectAlias(projectSettings);
    const sync = syncAliasSettings({
      globalPath,
      projectPath,
      projectTrusted,
    });
    return { alias: sync.alias, sync, canManage, reconcile };
  } catch {
    return { alias: commitToTheBit(pi), canManage, reconcile };
  }
}

function pendingReloads(): Set<string> {
  const state = globalThis as unknown as Record<string, unknown>;
  const existing = state[RELOAD_PENDING_KEY];
  if (existing instanceof Set) return existing as Set<string>;
  const pending = new Set<string>();
  state[RELOAD_PENDING_KEY] = pending;
  return pending;
}

function claimReload(key: string): boolean {
  const pending = pendingReloads();
  if (pending.has(key)) return false;
  pending.add(key);
  return true;
}

function clearReload(key: string): void {
  pendingReloads().delete(key);
}

interface AliasControllerOptions {
  key: string;
  initialReload: boolean;
  promptAlias: boolean;
  reconcile: boolean;
}

/**
 * Reconcile preloaded extensions and reload through a real command context.
 * sendUserMessage is fire-and-forget in Pi, so the command handler resolves a
 * separate promise after ctx.reload() finishes.
 */
function setupAliasController(pi: ExtensionAPI, options: AliasControllerOptions): void {
  let reloadRequested = false;
  let reloadStarted = false;
  let finishReload: (() => void) | undefined;
  pi.registerCommand(RELOAD_COMMAND, {
    description: "Apply Haskell codemode alias settings",
    handler: async (_args, ctx) => {
      if (!reloadRequested) return;
      reloadRequested = false;
      try {
        await ctx.reload();
      } finally {
        finishReload?.();
      }
    },
  });
  pi.on("session_start", async (event, ctx) => {
    if (reloadStarted || (event.reason !== "startup" && event.reason !== "reload")) return;
    const runtimeAlias = runtimeCommitToTheBit(pi);
    if (runtimeAlias === undefined) return;
    const aliasMismatch = options.promptAlias !== runtimeAlias;
    let fresh: AliasSettingsResult | undefined;
    if (options.initialReload || options.reconcile || aliasMismatch) {
      try {
        const agentDir = getAgentDir();
        fresh = syncAliasSettings({
          globalPath: join(agentDir, "settings.json"),
          projectPath: join(ctx.cwd, ".pi", "settings.json"),
          projectTrusted: ctx.isProjectTrusted(),
          aliasOverride: runtimeAlias,
        });
      } catch {
        // The initial fallback remains usable if the settings cannot be read.
      }
    }
    if (fresh?.error) {
      ctx.ui.notify(`Haskell codemode alias settings could not be updated: ${fresh.error}`, "warning");
    }
    const reloadNeeded = !fresh?.error && (options.initialReload || aliasMismatch || fresh?.reload === true);
    if (!reloadNeeded) {
      clearReload(options.key);
      return;
    }
    if (!claimReload(options.key)) return;
    reloadStarted = true;
    reloadRequested = true;
    const done = new Promise<void>(resolve => { finishReload = resolve; });
    const timeout = setTimeout(() => finishReload?.(), 30_000);
    try {
      const sent = pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true }) as unknown;
      if (sent && typeof (sent as Promise<void>).then === "function") await (sent as Promise<void>);
      await done;
    } catch (error) {
      clearReload(options.key);
      console.error(`Could not reload Pi after updating codemode alias settings: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timeout);
      finishReload = undefined;
    }
  });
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
  const { alias, sync, canManage, reconcile } = aliasConfiguration(pi);
  const reloadNeeded = sync?.reload === true;
  const useFallback = reloadNeeded || sync?.error !== undefined;
  const promptAlias = alias && !useFallback;
  const name = promptAlias ? ALIAS_NAME : DEFAULT_NAME;
  if (sync && canManage && typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      try {
        setRuntimeTrust(ctx.cwd, getAgentDir(), ctx.isProjectTrusted());
      } catch {
        // The saved trust store remains the fallback on the next load.
      }
    });
  }
  const controllerNeeded = canManage && sync !== undefined && (reloadNeeded || alias || reconcile);
  let controllerActive = false;
  if (controllerNeeded && sync) {
    try {
      setupAliasController(pi, { key: sync.key, initialReload: reloadNeeded, promptAlias, reconcile });
      controllerActive = true;
    } catch {
      clearReload(sync.key);
    }
  } else if (sync && !sync.reload) {
    clearReload(sync.key);
  }
  const settingsError = sync?.error;
  if (settingsError && !controllerActive && typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(`Haskell codemode alias settings could not be updated: ${settingsError}`, "warning");
    });
  }
  const selectRuntime = runtimeSelector();
  const language = (): PromptLanguage => configuredLanguage(pi);
  if (typeof pi.on === 'function') pi.on('before_agent_start', event => {
    const options = event.systemPromptOptions;
    if (!options.selectedTools.includes(name)) return;
    // Keep the reminder system-authored. Returning a custom message makes Pi send
    // it as a user-role message, which models can mistake for words the user typed.
    // A dedicated final system-prompt section keeps the authority unambiguous.
    options.sections ??= {};
    options.sections[`${name}_reminder`] = reminder(configuredLanguage(pi), promptAlias);
  });
  const guidelines = new Map<string, readonly string[]>();
  pi.registerTool({
    name,
    label: name,
    get description() { return promptSet(language(), promptAlias).description; },
    get promptSnippet() { return promptSet(language(), promptAlias).snippet; },
    get promptGuidelines() { return promptSet(language(), promptAlias).rules; },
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

    parameters: localizedParameters(language, promptAlias),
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
