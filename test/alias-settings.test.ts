import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectSettingsMayAffectAlias, syncAliasSettings } from "../src/alias-settings.ts";

const MARKER = "_codemodeHaskellManagedBuiltin";
const DISABLE = "-builtin:codemode";

function fixture(global: unknown, project?: unknown, trusted = false) {
  const dir = mkdtempSync(join(tmpdir(), "pi-codemode-alias-settings-"));
  const globalPath = join(dir, "settings.json");
  const projectPath = join(dir, ".pi", "settings.json");
  writeFileSync(globalPath, typeof global === "string" ? global : JSON.stringify(global));
  if (project !== undefined) {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(projectPath, typeof project === "string" ? project : JSON.stringify(project));
  }
  return { dir, globalPath, projectPath, trusted };
}

function read(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

test("adds the built-in disable once and preserves other settings", () => {
  const f = fixture({ commitToTheBit: true, extensions: ["read"], custom: { keep: true } });
  try {
    const first = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false });
    expect(first.alias).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.reload).toBe(true);
    expect(first.error).toBeUndefined();
    const saved = read(f.globalPath);
    expect(saved.extensions).toEqual(["read", DISABLE]);
    expect(saved[MARKER]).toBe(true);
    expect(saved.custom).toEqual({ keep: true });

    const second = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false });
    expect(second.changed).toBe(false);
    expect(second.reload).toBe(false);
  } finally {
    cleanup(f.dir);
  }
});

test("adopts an existing disable entry without a reload", () => {
  const f = fixture({ commitToTheBit: true, extensions: [DISABLE] });
  try {
    const result = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false });
    expect(result.changed).toBe(true);
    expect(result.reload).toBe(false);
    expect(read(f.globalPath)[MARKER]).toBe(true);
  } finally {
    cleanup(f.dir);
  }
});

test("removes only managed entries when alias mode is disabled", () => {
  const f = fixture(
    { commitToTheBit: false, extensions: [DISABLE, "read"], [MARKER]: true },
    { extensions: [DISABLE] },
    true,
  );
  try {
    const result = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: true });
    expect(result.alias).toBe(false);
    expect(result.reload).toBe(true);
    expect(read(f.globalPath).extensions).toEqual(["read"]);
    expect(read(f.globalPath)[MARKER]).toBeUndefined();
    // The project entry has no ownership marker and is a manual choice.
    expect(read(f.projectPath).extensions).toEqual([DISABLE]);
    expect(read(f.projectPath)[MARKER]).toBeUndefined();
  } finally {
    cleanup(f.dir);
  }
});

test("leaves an unmarked manual disable alone in default mode", () => {
  const f = fixture({ commitToTheBit: false, extensions: [DISABLE] });
  try {
    const result = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false });
    expect(result.changed).toBe(false);
    expect(result.reload).toBe(false);
    expect(read(f.globalPath).extensions).toEqual([DISABLE]);
  } finally {
    cleanup(f.dir);
  }
});

test("manages a trusted project override and restores it on toggle-back", () => {
  const f = fixture(
    { commitToTheBit: true },
    { extensions: ["+builtin:codemode"] },
    true,
  );
  try {
    const first = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: true });
    expect(first.reload).toBe(true);
    expect(read(f.projectPath).extensions).toEqual(["+builtin:codemode", DISABLE]);
    expect(read(f.projectPath)[MARKER]).toBe(true);
    expect(read(f.globalPath).extensions).toBeUndefined();

    writeFileSync(f.projectPath, JSON.stringify({ ...read(f.projectPath), commitToTheBit: false }));
    const second = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: true });
    expect(second.alias).toBe(false);
    expect(second.reload).toBe(true);
    expect(read(f.projectPath).extensions).toEqual(["+builtin:codemode"]);
    expect(read(f.projectPath)[MARKER]).toBeUndefined();
  } finally {
    cleanup(f.dir);
  }
});

test("detects project entries that need reconciliation after trust changes", () => {
  expect(projectSettingsMayAffectAlias({ extensions: [DISABLE], [MARKER]: true })).toBe(true);
  expect(projectSettingsMayAffectAlias({ extensions: ["read"] })).toBe(false);
  expect(projectSettingsMayAffectAlias({ commitToTheBit: false })).toBe(true);
});

test("uses the effective runtime alias for synchronization", () => {
  const f = fixture({ commitToTheBit: false });
  try {
    const result = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false, aliasOverride: true });
    expect(result.alias).toBe(true);
    expect(result.reload).toBe(true);
    expect(read(f.globalPath).extensions).toEqual([DISABLE]);
  } finally {
    cleanup(f.dir);
  }
});

test("does not overwrite malformed settings", () => {
  const f = fixture("{not json");
  try {
    const result = syncAliasSettings({ globalPath: f.globalPath, projectPath: f.projectPath, projectTrusted: false });
    expect(result.error).toBeDefined();
    expect(readFileSync(f.globalPath, "utf8")).toBe("{not json");
  } finally {
    cleanup(f.dir);
  }
});
