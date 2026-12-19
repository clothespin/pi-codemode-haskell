import { stripVTControlCharacters } from "node:util";
import { getLanguageFromPath, highlightCode, type Theme } from "@earendil-works/pi-coding-agent";

// Presentation only. The model always receives the plain text built by
// `execute`; this module turns that same text into something readable.

const INLINE_WIDTH = 80;
const PREVIEW_LINES = 10;
const MIN_DENSITY = 0.08;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface Block { lang?: string; indent: number; lines: string[] }

/** Decoded strings can carry terminal escapes from tool output; never replay them. */
function clean(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n?/g, "\n"))
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

const ASCII_ESCAPES = [
  "NUL", "SOH", "STX", "ETX", "EOT", "ENQ", "ACK", "BEL", "BS", "HT", "LF", "VT", "FF", "CR", "SO", "SI",
  "DLE", "DC1", "DC2", "DC3", "DC4", "NAK", "SYN", "ETB", "CAN", "EM", "SUB", "ESC", "FS", "GS", "RS", "US", "SP",
];
const CHAR_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", '"': '"', "'": "'", "&": "",
};
// SO is a prefix of SOH, so longer names must be tried first.
const ESCAPE = new RegExp(
  String.raw`\\(?:([abfnrtv\\"'&])|(\d+)|x([0-9a-fA-F]+)|o([0-7]+)|\^([@-_])|(DEL|${[...ASCII_ESCAPES].sort((a, b) => b.length - a.length).join("|")})|\s+\\)`, "g");

function unescapeHaskell(body: string): string {
  return body.replace(ESCAPE, (_all, char, dec, hex, oct, control, name) => {
    if (char !== undefined) return CHAR_ESCAPES[char];
    if (control !== undefined) return String.fromCharCode(control.charCodeAt(0) - 64);
    if (name !== undefined) return name === "DEL" ? "\x7f" : String.fromCharCode(ASCII_ESCAPES.indexOf(name));
    const code = dec !== undefined ? parseInt(dec, 10) : hex !== undefined ? parseInt(hex, 16) : oct !== undefined ? parseInt(oct, 8) : undefined;
    return code === undefined ? "" : String.fromCodePoint(code);
  });
}

/** Parses the `show` form of an Aeson Value (or of a string). Throws on anything else. */
function parseShown(source: string): Json {
  let at = 0;
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (!match) return undefined;
    at = pattern.lastIndex;
    return match[0];
  };
  const expect = (pattern: RegExp): string => {
    const token = take(pattern);
    if (token === undefined) throw new Error("Not a shown Aeson value");
    return token;
  };
  const string = () => unescapeHaskell(expect(/"(?:[^"\\]|\\[^])*"/y).slice(1, -1));
  const list = <T>(item: () => T): T[] => {
    const items: T[] = [];
    expect(/\[/y);
    if (take(/\]/y)) return items;
    do items.push(item()); while (take(/,/y));
    expect(/\]/y);
    return items;
  };
  const value = (): Json => {
    switch (expect(/Object \(fromList |Array |String |Number |Bool (?:True|False)|Null/y)) {
      case "Object (fromList ": {
        const entries = list((): [string, Json] => {
          expect(/\(/y);
          const key = string();
          expect(/,/y);
          const item = value();
          expect(/\)/y);
          return [key, item];
        });
        expect(/\)/y);
        return Object.fromEntries(entries);
      }
      case "Array ": return list(value);
      case "String ": return string();
      case "Number ": {
        const raw = expect(/\(-[\d.e-]+\)|-?[\d.e-]+/y).replace(/[()]/g, "");
        // Show the original rather than a number JavaScript would round.
        if (raw.replace(/e.*|\D/g, "").length > 15 || !Number.isFinite(Number(raw))) throw new Error("Unsafe number");
        return Number(raw);
      }
      case "Bool True": return true;
      case "Bool False": return false;
      default: return null;
    }
  };
  const result = source.startsWith('"') ? string() : value();
  if (at !== source.length) throw new Error("Trailing text");
  return result;
}

function parseLine(line: string): Json | undefined {
  try {
    if (/^(?:\{.+\}|\[.+\])$/.test(line)) return JSON.parse(line) as Json;
    if (/^(?:Object \(|Array \[|String "|")/.test(line)) return parseShown(line);
  } catch { /* Ordinary text. */ }
  return undefined;
}

const LANGUAGES: [string, RegExp][] = [
  ["diff", /^(?:diff --git |@@ -\d|--- [ab]\/|\+\+\+ [ab]\/)/],
  ["rust", /^\s*(?:(?:pub(?:\([\w: ]+\))? )?(?:(?:async |unsafe |const )*fn \w+\s*[<(]|(?:struct|enum|trait|mod) \w+|type \w+.* = )|pub \w+: |impl\b.*\{|use [\w:]+::|let (?:mut )?\w+.* = .*;|#!?\[\w+)/],
  ["haskell", /^\s*(?:import (?:qualified )?[A-Z][\w.]*(?:\s+(?:as|hiding|qualified)\b.*|\s*\(.*)?$|module [A-Z][\w.]*|[a-z_][\w']* :: |\{-# |(?:data|newtype|instance|class) .*(?:=|where)|.* <- .*\$)/],
  ["typescript", /^\s*(?:import .* from ['"]|import ['"]|export (?:default |async |const |function |class |type |interface |\{)|const [\w{[].* = |(?:async )?function \w*\(|interface \w+.*\{|type \w+ = )/],
  ["python", /^\s*(?:(?:async )?def \w+\(.*:?$|class \w+.*:$|from [\w.]+ import |import [a-z][\w.]*(?: as \w+)?$|if __name__ ==|(?:elif .*|except.*|try|with .*):$)/],
  ["cpp", /^\s*(?:#\s*(?:include|define|ifn?def|pragma)\b|(?:static |inline |const |extern )*(?:void|int|char|bool|float|double|auto|size_t|u?int\d+_t)\b[\s*&]+\w+\s*(?:\(|=|;|\[)|namespace \w+|template\s*<|typedef )/],
  ["go", /^\s*(?:package \w+$|func (?:\(\w+ \*?\w+\) )?\w+\(|type \w+ (?:struct|interface) \{|\w+(?:, \w+)* := )/],
];
const LANGUAGE_FAMILY: Record<string, string> = { javascript: "typescript", c: "cpp" };
const NUMBERED = /^(?:\d+[:-]|\s*\d+  )/;

/** Languages of the files a script mentions, used to settle weak evidence. */
function mentionedLanguages(script: string): Set<string> {
  const found = new Set<string>();
  for (const path of script.match(/[\w./-]+\.\w+/g) ?? []) {
    const lang = getLanguageFromPath(path);
    if (lang) found.add(LANGUAGE_FAMILY[lang] ?? lang);
  }
  return found;
}

function detectLanguage(lines: string[], mentioned: Set<string>): string | undefined {
  const text = lines.join("\n").trim();
  if (/^[{[]/.test(text)) {
    try { JSON.parse(text); return "json"; } catch { /* Keep looking. */ }
  }
  if (lines.some(line => line.startsWith("```"))) return "markdown";
  const codeLines = lines.filter(line => line.trim()).length;
  let best: string | undefined;
  let bestScore = 0;
  for (const [lang, pattern] of LANGUAGES) {
    const matches = lines.reduce((n, line) => n + (pattern.test(line.replace(NUMBERED, "")) ? 1 : 0), 0);
    // One matching line is a coincidence unless the script named such a file.
    if (matches < (mentioned.has(lang) ? 1 : 2)) continue;
    // Logs and prose can quote some code; hunks of a diff may be mostly context.
    if (lang !== "diff" && matches < codeLines * MIN_DENSITY) continue;
    const score = matches * (mentioned.has(lang) ? 2 : 1);
    if (score > bestScore) [best, bestScore] = [lang, score];
  }
  return best;
}

function formatBlocks(output: string[], script: string): Block[] {
  const mentioned = mentionedLanguages(script);
  const blocks: Block[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length) blocks.push({ lang: detectLanguage(text, mentioned), indent: 0, lines: text });
    text = [];
  };
  const json = (line: string) => {
    const last = blocks.at(-1);
    if (last?.lang === "json" && last.indent === 0) last.lines.push(line);
    else blocks.push({ lang: "json", indent: 0, lines: [line] });
  };
  const multiline = (value: Json): boolean => typeof value === "string" ? value.includes("\n")
    : value !== null && typeof value === "object" && Object.values(value).some(multiline);
  const inline = (value: Json): string => {
    if (typeof value === "string") return JSON.stringify(clean(value));
    if (value === null || typeof value !== "object") return String(value);
    if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
    const entries = Object.entries(value).map(([key, item]) => `${inline(key)}: ${inline(item)}`);
    return entries.length ? `{ ${entries.join(", ")} }` : "{}";
  };
  const write = (value: Json, prefix: string, indent: number, suffix: string) => {
    const pad = " ".repeat(indent);
    if (typeof value === "string" && value.includes("\n")) {
      // Like a YAML literal block: real line breaks, no quoting.
      json(`${pad}${prefix}|`);
      const lines = clean(value).replace(/\n+$/, "").split("\n");
      blocks.push({ lang: detectLanguage(lines, mentioned), indent: indent + 2, lines });
      return;
    }
    if (value === null || typeof value !== "object") return json(pad + prefix + inline(value) + suffix);
    if (!multiline(value)) {
      const line = pad + prefix + inline(value) + suffix;
      if (line.length <= INLINE_WIDTH) return json(line);
    }
    const array = Array.isArray(value);
    const entries = Object.entries(value);
    json(pad + prefix + (array ? "[" : "{"));
    entries.forEach(([key, item], i) =>
      write(item, array ? "" : `${inline(key)}: `, indent + 2, i < entries.length - 1 ? "," : ""));
    json(pad + (array ? "]" : "}") + suffix);
  };

  for (const line of output) {
    const value = parseLine(line);
    if (value === undefined) {
      text.push(...clean(line).split("\n"));
    } else if (typeof value === "string") {
      text.push(...clean(value).replace(/\n+$/, "").split("\n"));
    } else {
      flush();
      write(value, "", 0, "");
    }
  }
  flush();
  return blocks;
}

function paint(block: Block, count: number, theme: Theme): string[] {
  const shown = block.lines.slice(0, count);
  const pad = " ".repeat(block.indent);
  if (!block.lang) return shown.map(line => pad + theme.fg("toolOutput", line));
  if (block.lang === "json" && block.indent === 0) {
    // JSON resumed after a text block: restore its open braces, or keys are colored as strings.
    const depth = (shown[0].length - shown[0].trimStart().length) / 2;
    if (depth >= 1) return highlightCode(['{"":'.repeat(depth - 1) + "{", ...shown].join("\n"), "json").slice(1);
  }
  // `grep -n` and `cat -n` prefixes would otherwise be read as part of the code.
  const numbered = block.lang !== "json" && shown.filter(line => NUMBERED.test(line)).length > shown.length / 2;
  const prefixes = shown.map(line => numbered ? NUMBERED.exec(line)?.[0] ?? "" : "");
  const code = highlightCode(shown.map((line, i) => line.slice(prefixes[i].length)).join("\n"), block.lang);
  return code.map((line, i) => pad + (prefixes[i] ? theme.fg("muted", prefixes[i]) : "") + line);
}

export interface ResultView {
  text: string;
  script: string;
  expanded: boolean;
  isError: boolean;
  expandHint: () => string;
}

/** Renders the text returned by `execute` for the terminal. */
export function renderOutput({ text, script, expanded, isError, expandHint }: ResultView, theme: Theme): string {
  const [status, ...output] = text.split("\n");
  // Diagnostics and the error always come last; keep them apart from output.
  let tail: string[] = [];
  const diagnostics = output.lastIndexOf("Diagnostics:");
  const failure = isError ? output.findLastIndex(line => line.startsWith("Script error: ")) : -1;
  const tailStart = diagnostics !== -1 ? diagnostics : failure;
  if (tailStart !== -1) tail = output.splice(tailStart).map(clean);

  const blocks = formatBlocks(output, script);
  const total = blocks.reduce((n, block) => n + block.lines.length, 0) + tail.length;
  let room = expanded ? Infinity : PREVIEW_LINES;
  const parts = [theme.fg(isError ? "error" : "muted", clean(status))];
  // A failure is why the reader is looking, so a preview always includes it.
  const shownTail = isError ? tail.slice(0, room) : [];
  room -= shownTail.length;
  let shown = shownTail.length;
  for (const block of blocks) {
    if (room <= 0) break;
    const lines = paint(block, room, theme);
    parts.push(...lines);
    room -= lines.length;
    shown += lines.length;
  }
  if (!isError && room > 0) {
    const rest = tail.slice(0, room);
    parts.push(...rest.map(line => theme.fg("muted", line)));
    shown += rest.length;
  }
  parts.push(...shownTail.map(line => theme.fg(line.startsWith("Script error: ") ? "error" : "toolOutput", line)));
  const hidden = total - shown;
  if (hidden > 0) parts.push(theme.fg("muted", `… ${hidden} more ${hidden === 1 ? "line" : "lines"} · ${expandHint()}`));
  return parts.join("\n");
}
