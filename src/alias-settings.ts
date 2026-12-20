import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const DISABLE_BUILTIN_CODEMODE = "-builtin:codemode";
const MANAGED_BUILTIN = "_codemodeHaskellManagedBuiltin";

type Settings = Record<string, unknown>;

interface SettingsFile {
  path: string;
  data: Settings;
  raw: string;
  exists: boolean;
  valid: boolean;
}

export interface AliasSettingsOptions {
  globalPath: string;
  projectPath: string;
  projectTrusted: boolean;
  /** Effective runtime value when a host override differs from the files. */
  aliasOverride?: boolean;
}

export interface AliasSettingsResult {
  alias: boolean;
  /** Whether a settings file was written. */
  changed: boolean;
  /** Whether Pi must reload to apply the new built-in extension set. */
  reload: boolean;
  /** Identifies this settings scope for one-shot reload tracking. */
  key: string;
  error?: string;
}

function loadSettingsFile(path: string): SettingsFile {
  if (!existsSync(path)) return { path, data: {}, raw: "", exists: false, valid: true };
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { path, data: {}, raw, exists: true, valid: false };
    }
    return { path, data: parsed as Settings, raw, exists: true, valid: true };
  } catch {
    return { path, data: {}, raw: "", exists: true, valid: false };
  }
}

function writeSettingsFile(file: SettingsFile, data: Settings): boolean {
  try {
    const bom = file.raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const raw = `${bom}${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(file.path, raw, { encoding: "utf8", mode: 0o600 });
    file.data = data;
    file.raw = raw;
    file.exists = true;
    file.valid = true;
    return true;
  } catch {
    return false;
  }
}

function hasOwn(settings: Settings, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(settings, key);
}

function extensionEntries(file: SettingsFile): unknown[] | undefined {
  const entries = file.data.extensions;
  return Array.isArray(entries) ? entries : undefined;
}

function hasProjectOverride(file: SettingsFile | undefined): boolean {
  if (!file) return false;
  return (extensionEntries(file) ?? []).some(entry =>
    typeof entry === "string" && (/^[+!\-]/.test(entry) || entry.includes("builtin:codemode"))
  );
}

function invalidResult(key: string, path: string): AliasSettingsResult {
  return { alias: false, changed: false, reload: false, key, error: `Invalid settings file: ${path}` };
}

export function projectSettingsMayAffectAlias(settings: Record<string, unknown>): boolean {
  return hasOwn(settings, "commitToTheBit")
    || settings[MANAGED_BUILTIN] === true
    || (Array.isArray(settings.extensions) && settings.extensions.some(entry =>
      typeof entry === "string" && entry.includes("builtin:codemode")
    ));
}

/**
 * Keep Pi's built-in JavaScript codemode disabled exactly while the Haskell
 * alias needs it. The private marker records entries owned by this extension;
 * an unmarked entry is treated as a user's manual choice and is left alone.
 */
export function syncAliasSettings({ globalPath, projectPath, projectTrusted, aliasOverride }: AliasSettingsOptions): AliasSettingsResult {
  const globalFile = loadSettingsFile(globalPath);
  const projectFile = projectTrusted ? loadSettingsFile(projectPath) : undefined;
  const key = globalPath;
  if (!globalFile.valid) return invalidResult(key, globalPath);
  if (projectFile && !projectFile.valid) return invalidResult(key, projectPath);

  const alias = aliasOverride ?? (projectFile && hasOwn(projectFile.data, "commitToTheBit")
    ? projectFile.data.commitToTheBit === true
    : globalFile.data.commitToTheBit === true);

  if (!alias) {
    let changed = false;
    let reload = false;
    let error: string | undefined;
    for (const file of [globalFile, projectFile]) {
      if (!file || file.data[MANAGED_BUILTIN] !== true) continue;
      const currentEntries = extensionEntries(file);
      if (file.data.extensions !== undefined && currentEntries === undefined) {
        error = `Invalid extensions setting: ${file.path}`;
        continue;
      }
      const nextEntries = currentEntries?.filter(entry => entry !== DISABLE_BUILTIN_CODEMODE);
      const entryRemoved = nextEntries !== undefined && currentEntries !== undefined && nextEntries.length !== currentEntries.length;
      const next: Settings = { ...file.data, ...(nextEntries ? { extensions: nextEntries } : {}) };
      delete next[MANAGED_BUILTIN];
      if (writeSettingsFile(file, next)) {
        changed = true;
        reload ||= entryRemoved;
      } else {
        error = `Could not update settings file: ${file.path}`;
      }
    }
    return { alias: false, changed, reload, key, error };
  }

  // A project override has higher precedence than a global one. Manage the
  // project file when it owns the alias or contains a possible codemode
  // override; otherwise update the global file that supplies the setting.
  const target = projectFile && (hasOwn(projectFile.data, "commitToTheBit") || hasProjectOverride(projectFile))
    ? projectFile
    : globalFile;
  const currentEntries = extensionEntries(target);
  if (target.data.extensions !== undefined && currentEntries === undefined) {
    return { alias: true, changed: false, reload: false, key, error: `Invalid extensions setting: ${target.path}` };
  }
  const nextEntries = currentEntries ? [...currentEntries] : [];
  const entryAdded = !nextEntries.includes(DISABLE_BUILTIN_CODEMODE);
  if (entryAdded) nextEntries.push(DISABLE_BUILTIN_CODEMODE);
  const markerAdded = target.data[MANAGED_BUILTIN] !== true;
  if (!entryAdded && !markerAdded) return { alias: true, changed: false, reload: false, key };

  const next: Settings = {
    ...target.data,
    extensions: nextEntries,
    [MANAGED_BUILTIN]: true,
  };
  if (!writeSettingsFile(target, next)) {
    return { alias: true, changed: false, reload: false, key, error: `Could not update settings file: ${target.path}` };
  }
  return { alias: true, changed: true, reload: entryAdded, key };
}
