import { expect, test } from 'bun:test';
import { initTheme, type ExtensionAPI, type Theme } from '@earendil-works/pi-coding-agent';
import register from '../src/extension.ts';
import { renderOutput } from '../src/render.ts';

test('renders streaming, collapsed and expanded Haskell without the argument envelope', () => {
  initTheme('dark', false);
  let tool!: Parameters<ExtensionAPI['registerTool']>[0];
  register({ registerTool: definition => { tool = definition; }, getSettings: () => ({}) } as unknown as ExtensionAPI);
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
  const render = tool.renderCall!;
  const context = { expanded: false } as Parameters<typeof render>[2];
  const preview = (code?: string) => {
    const view = render({ code, timeout_ms: 500 }, theme, context);
    context.lastComponent = view;
    return view.render(100).map(line => Bun.stripANSI(line).trimEnd()).join('\n');
  };
  expect(preview()).toBe('codemode_haskell');
  const source = 'main = do\n  emit "λ"\n\n  pure ()';
  expect(preview(source)).toBe(`codemode_haskell\n${source}`);
  const long = '-- comment\r\n'.repeat(10) + source;
  expect(preview(long)).toContain('4 more lines');
  expect(preview(long)).not.toContain('main =');
  context.expanded = true;
  expect(preview(long)).toBe(`codemode_haskell\n${long.replaceAll('\r', '')}`);
});

test('previews the aliased codemode title when commitToTheBit is true', () => {
  initTheme('dark', false);
  let tool!: Parameters<ExtensionAPI['registerTool']>[0];
  register({ registerTool: definition => { tool = definition; }, getSettings: () => ({ commitToTheBit: true }) } as unknown as ExtensionAPI);
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
  const context = { expanded: false } as Parameters<NonNullable<typeof tool.renderCall>>[2];
  const view = tool.renderCall!({ code: 'main = pure ()' }, theme, context);
  expect(view.render(100).map(line => Bun.stripANSI(line).trimEnd()).join('\n')).toBe('codemode\nmain = pure ()');
});

test('formats results for the terminal without changing what the model reads', async () => {
  initTheme('dark', false);
  let tool!: Parameters<ExtensionAPI['registerTool']>[0];
  register({ registerTool: definition => { tool = definition; }, getSettings: () => ({}) } as unknown as ExtensionAPI);
  const code = `import Pi.Codemode
import Data.Aeson
main :: IO ()
main = do
  emit (show (object ["output" .= ("pub fn a() {}\\n\\tlet q = \\"\\955\\";" :: String), "ok" .= True]))
  emitJson (object ["n" .= (1 :: Int)])`;
  const result = await tool.execute('1', { code } as never, undefined, undefined, { hasUI: false, tools: [] } as never);
  const text = result.content[0].type === 'text' ? result.content[0].text : '';
  expect(text.split('\n').slice(1)).toEqual([
    String.raw`Object (fromList [("ok",Bool True),("output",String "pub fn a() {}\n\tlet q = \"\955\";")])`,
    '{"n":1}',
  ]);
  const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
  const context = { args: { code }, isError: false, keyHint: () => '' } as unknown as Parameters<NonNullable<typeof tool.renderResult>>[3];
  const view = tool.renderResult!(result, { expanded: true, isPartial: false }, theme, context);
  expect(view.render(100).map(line => Bun.stripANSI(line).trimEnd()).slice(1)).toEqual([
    '{', '  "ok": true,', '  "output": |', '    pub fn a() {}', '        let q = "λ";', '}', '{ "n": 1 }',
  ]);
});

const plainTheme = { fg: (_: string, s: string) => s } as Theme;
const view = (text: string, options: { script?: string; expanded?: boolean; isError?: boolean } = {}) =>
  renderOutput({ text: `status\n${text}`, script: '', expanded: true, isError: false, expandHint: () => 'hint', ...options }, plainTheme);
const visible = (...args: Parameters<typeof view>) => Bun.stripANSI(view(...args)).split('\n').slice(1);

test('leaves ordinary and malformed output alone', () => {
  for (const line of ['plain', '{not json}', '[]', '{}', 'Object (fromList [("a",String "cut of', 'String theory', 'Number (fromList []) x', '"unclosed',
    'Object (fromList [("id",Number 1.2345678901234567e16)])']) {
    expect(visible(line)).toEqual([line]);
  }
});

test('decodes Haskell escapes and nested shown values', () => {
  expect(visible(String.raw`Object (fromList [("a",Array [Number (-1.5),Null,Number 1.0e-2]),("s",String "\SOH\SO\&H\955\&1\x41\n\"x\"")])`)).toEqual([
    '{', '  "a": [-1.5, null, 0.01],', '  "s": |', '    Hλ1A', '    "x"', '}',
  ]);
});

test('never replays terminal escapes found in output', () => {
  const escape = '\x1b[2J\x1b]0;title\x07\x9b31mred\x00';
  const inputs = [escape, JSON.stringify({ a: escape, b: `${escape}\nx`, [escape]: 1 }), String.raw`String "\ESC[2J\ESC]0;title\a\15531mred\NUL\nx"`];
  for (const input of inputs) {
    const shown = view(input).replace(/\x1b\[[0-9;]*m/g, '');
    expect(shown).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(shown).toContain('red');
  }
});

test('highlights code, not prose', () => {
  const color = /\x1b\[38;2;/;
  expect(view('199:pub struct Foo {\n200-    pub moe: MoeShape,')).toMatch(color);
  expect(visible('199:pub struct Foo {\n200-    pub moe: MoeShape,')).toEqual(['199:pub struct Foo {', '200-    pub moe: MoeShape,']);
  expect(view('let x = 1;', { script: 'cat src/main.rs' })).toMatch(color);
  expect(view('import the data from disk\nthen let it run\nclass is in session')).not.toMatch(color);
});

test('colors JSON keys alike before and after a multi-line string', () => {
  const lines = view(JSON.stringify({ a: 1, b: { c: 'x\ny', a: 1 }, d: 1 })).split('\n');
  const color = (key: string) => lines.filter(line => line.includes(`"${key}"`)).map(line => line.split(`"${key}"`)[0].match(/\x1b\[[0-9;]*m/g)!.at(-1));
  expect(new Set([...color('a'), ...color('d')]).size).toBe(1);
});

test('previews long results and keeps the failure visible', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  expect(visible(lines, { expanded: false })).toEqual([...lines.split('\n').slice(0, 10), '… 20 more lines · hint']);
  const failed = visible(`${lines}\nDiagnostics:\nboom\nScript error: Haskell script failed`, { expanded: false, isError: true });
  expect(failed).toEqual([...lines.split('\n').slice(0, 7), 'Diagnostics:', 'boom', 'Script error: Haskell script failed', '… 23 more lines · hint']);
});
