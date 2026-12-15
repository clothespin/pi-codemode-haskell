import { expect, test } from 'bun:test';
import { initTheme, type ExtensionAPI, type Theme } from '@earendil-works/pi-coding-agent';
import register from '../src/extension.ts';

test('renders streaming, collapsed and expanded Haskell without the argument envelope', () => {
  initTheme('dark', false);
  let tool!: Parameters<ExtensionAPI['registerTool']>[0];
  register({ registerTool: definition => { tool = definition; } } as ExtensionAPI);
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
