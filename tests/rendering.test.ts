import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../src/render/markdown';
import { validateDelimiters } from '../src/lib/preferences';
import {
  displayPath,
  expandHomePath,
  relativeProjectPath,
  resolveLink,
  sortEntries,
} from '../src/lib/paths';
import { framePolicy } from '../src/render/sandbox';
import { renderSource } from '../src/render/source';
import { parseBuildFailure } from '../src/lib/build-diagnostics';
it.each([
  ['typst', '#let x = "hello"'],
  ['latex', '\\section{Hello}'],
])('highlights %s source and escapes markup', (language, code) => {
  const rendered = renderSource(
    `${code}\n<script>alert(1)</script>`,
    language as 'typst' | 'latex',
  );
  expect(rendered.html).toContain('class="hljs-');
  expect(rendered.html).not.toContain('<script>');
  expect(rendered.html).toContain('&lt;script&gt;');
});
describe('failed-build source views', () => {
  const text = '= Intentional Typst error\n\n#let';
  const failure = parseBuildFailure(
    `Compilation failed. Typst compilation failed (exit status: 1): <stdin>:3:4: error: expected pattern`,
    'typst',
    '/work/broken.typ',
  );
  it('renders the inline diagnostics and both mode controls', () => {
    const rendered = renderSource(text, 'typst', {
      path: '/work/broken.typ',
      failure,
      mode: 'inline',
    });
    expect(rendered.html).toContain('build-toolbar');
    expect(rendered.html).toContain('build-inline-diagnostic');
    expect(rendered.html).toContain('data-build-jump="3"');
    expect(rendered.html).toContain('data-build-action="mode"');
    expect(rendered.html).toContain('data-build-mode="inspector"');
  });
  it('renders the inspector rail without duplicate inline cards', () => {
    const rendered = renderSource(text, 'typst', {
      path: '/work/broken.typ',
      failure,
      mode: 'inspector',
    });
    expect(rendered.html).toContain('build-rail');
    expect(rendered.html).toContain('Build inspector');
    expect(rendered.html).toContain('data-build-action="copy-log"');
    expect(rendered.html).toContain('data-build-mode="inspector"');
  });
  it('escapes compiler names inside failed-build views', () => {
    const rendered = renderSource(text, 'latex', {
      path: '/work/broken.tex',
      failure: { ...failure, language: 'latex', compiler: '<img src=x onerror=1>' },
      mode: 'inline',
    });
    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).toContain('&lt;img src=x onerror=1&gt;');
  });
  it('escapes compiler output in both views', () => {
    const unsafe = parseBuildFailure(
      `Compilation failed. Typst compilation failed (exit status: 1):
<stdin>:1:1: error: <script>alert(1)</script>`,
      'typst',
      '/work/broken.typ',
    );
    const rendered = renderSource('#let', 'typst', {
      path: '/work/broken.typ',
      failure: unsafe,
      mode: 'inspector',
    });
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).toContain('&lt;script&gt;');
  });
  it('renders the alert card with the open action beside the location', () => {
    const rendered = renderSource(text, 'typst', {
      path: '/work/broken.typ',
      failure,
      mode: 'inline',
    });
    expect(rendered.html).toContain('build-inline-diagnostic');
    expect(rendered.html).toContain('build-diagnostic-location');
    expect(rendered.html).toContain('build-diagnostic-link-icon');
    expect(rendered.html).toContain('data-build-jump="3"');
    expect(rendered.html).not.toContain('data-build-box-select');
    expect(rendered.html).not.toContain('build-diagnostic-actions');
  });
});
describe('Markdown and mathematics', () => {
  it('renders GFM, footnotes, raw HTML, code, and unique heading anchors', () => {
    const result = renderMarkdown(
      '# Hello\n\n# Hello\n\n~~gone~~\n\n- [x] done\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nNote[^x]\n\n[^x]: Footnote\n\n<details><summary>More</summary>HTML</details>\n\n```ts\nconst value = 1;\n```',
    );
    expect(result.html).toMatch(/<table[ >]/);
    expect(result.html).toContain('<s>gone</s>');
    expect(result.html).toContain('type="checkbox"');
    expect(result.html).toContain('footnote');
    expect(result.html).toContain('<details>');
    expect(result.html).toContain('hljs');
    expect(new Set(result.headings.map((h) => h.id)).size).toBe(2);
  });
  it('supports common and arbitrary math delimiters without parsing code', () => {
    const result = renderMarkdown('Inline \\(x^2\\), display $$x+1$$, custom %%y%% and `%%z%%`.', [
      { left: '\\(', right: '\\)', display: false },
      { left: '$$', right: '$$', display: true },
      { left: '%%', right: '%%', display: false },
    ]);
    expect((result.html.match(/class="katex"/g) || []).length).toBe(3);
    expect(result.html).toContain('<code>%%z%%</code>');
    expect(renderMarkdown('Unclosed $$x').html).toContain('$$x');
    expect(renderMarkdown('$$\\unknowncommand$$').html).toContain('mathcolor="#cc0000"');
  });
  it('reports delimiter errors and prioritizes longer openings', () => {
    expect(() => validateDelimiters([{ left: '', right: 'x', display: false }])).toThrow();
    expect(() =>
      validateDelimiters([
        { left: '$', right: '$', display: false },
        { left: '$', right: 'x', display: true },
      ]),
    ).toThrow('Duplicate');
    expect(() => validateDelimiters([{ left: '<', right: '>', display: false }])).toThrow();
    expect(
      validateDelimiters([
        { left: '$', right: '$', display: false },
        { left: '$$', right: '$$', display: true },
      ])[0].left,
    ).toBe('$$');
  });
  it('keeps expensive diagrams deferred, including malformed source', () => {
    for (const format of ['mermaid', 'dot', 'vega', 'vega-lite', 'plantuml'])
      expect(renderMarkdown('```' + format + '\n<invalid>\n```').html).toContain(
        `data-format="${format}"`,
      );
  });
  it('bounds documents', () =>
    expect(() => renderMarkdown('x'.repeat(8 * 1024 * 1024 + 1))).toThrow('8 MiB'));
  it('maps rendered blocks to zero-based source lines', () => {
    const result = renderMarkdown('# Title\n\nParagraph\n\n```ts\nconst value = 1;\n```\n');
    const blocks = [
      ...result.html.matchAll(/data-source-start="(\d+)"[^>]*data-source-end="(\d+)"/g),
    ].map((match) => [Number(match[1]), Number(match[2])]);
    expect(blocks).toContainEqual([0, 1]);
    expect(blocks).toContainEqual([2, 3]);
    expect(blocks).toContainEqual([4, 7]);
  });
});
describe('path resolution and security policy', () => {
  it('abbreviates only the current home directory and expands entered paths', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { __PAPYRI_HOME__: '/home/alice' },
    });
    expect(displayPath('/home/alice/project')).toBe('~/project');
    expect(displayPath('/home/alice')).toBe('~');
    expect(displayPath('/home/alice2/file')).toBe('/home/alice2/file');
    expect(expandHomePath('~/project')).toBe('/home/alice/project');
    expect(expandHomePath('~other/project')).toBe('~other/project');
    Reflect.deleteProperty(globalThis, 'window');
  });
  it('copies relative paths only inside the project root', () => {
    expect(relativeProjectPath('/work', '/work/chapters/a.md')).toBe('chapters/a.md');
    expect(relativeProjectPath('/', '/work/a.md')).toBe('work/a.md');
    expect(relativeProjectPath('/work', '/work')).toBe('.');
    expect(relativeProjectPath('/work', '/workspace/a.md')).toBe('/workspace/a.md');
  });
  it('resolves parent, absolute, encoded links and anchors', () => {
    expect(resolveLink('/notes/one/readme.md', '../two.md#A%20B')).toEqual({
      kind: 'local',
      path: '/notes/two.md',
      anchor: 'A B',
    });
    expect(resolveLink('/notes/a.md', '/elsewhere/a%20b.md')).toEqual({
      kind: 'local',
      path: '/elsewhere/a b.md',
      anchor: '',
    });
    expect(resolveLink('/a.md', '#hi')).toEqual({ kind: 'anchor', anchor: 'hi' });
  });
  it.each([
    'javascript:alert(1)',
    'data:text/html,evil',
    'file:///etc/passwd',
    'content://provider/a',
    '//example.org/x',
    '%00.md',
    '%zz',
    '#%zz',
    'a\\b.md',
  ])('blocks unsafe or malformed link %s', (href) =>
    expect(resolveLink('/a.md', href)).toEqual({ kind: 'blocked' }),
  );
  it('retains hidden and non-Markdown entries and orders folders first', () => {
    const result = sortEntries(
      ['.', '..', '.hidden', 'x.md', 'folder'].map((name) => ({
        name,
        path: '/' + name,
        directory: name === 'folder',
      })),
    );
    expect(result.map((e) => e.name)).toEqual(['folder', '.hidden', 'x.md']);
  });
  it('uses opaque sandbox CSP with no filesystem or default network access', () => {
    expect(framePolicy(false)).toContain("connect-src 'none'");
    expect(framePolicy(false)).not.toContain('http:');
    expect(framePolicy(true)).toContain('https: http:');
    expect(framePolicy(true)).not.toContain('ipc:');
    expect(framePolicy(true)).toContain("form-action 'none'");
  });
});

describe('display blocks and numeric references', () => {
  it('renders the supplied bracketed matrix across blank lines and links its tag', () => {
    const source = String.raw`See (7), citation [1], and unknown [99].

[ \begin{bmatrix}Y_a&I\ O&J_R\end{bmatrix} \begin{bmatrix}\mathbf A\\mathbf B\end{bmatrix}

\begin{bmatrix}\kappa^2\mathbf e_0\\mathbf0\end{bmatrix}. \tag{7} ]

## References

[1] A source with https://example.org.
`;
    const html = renderMarkdown(source).html;
    expect(html).toContain('katex-display');
    expect(html).toContain('id="equation-7"');
    expect(html).toContain('href="#equation-7"');
    expect(html).toContain('href="#reference-1"');
    expect(html).not.toContain('href="#reference-99"');
    expect(html).not.toContain('katex-error');
  });
  it('combines three display delimiters, arbitrary pairs, and inline math', () => {
    const html = renderMarkdown(
      String.raw`$$a^2$$

\[b^2\]

%%c^2

+d^2%%

Inline \(e^2\) and [label](https://example.org).`,
      [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '%%', right: '%%', display: true },
        { left: '\\(', right: '\\)', display: false },
      ],
    ).html;
    expect((html.match(/class="katex-display"/g) || []).length).toBe(3);
    expect((html.match(/class="katex"/g) || []).length).toBe(4);
    expect(html).toContain('href="https://example.org"');
  });
  it('links ordered bibliography entries without changing existing links, code or plain brackets', () => {
    const html = renderMarkdown(
      'Read [1] and `(7) [1]`. [Existing](https://example.org).\n\n## References\n\n1. Author, title.\n2. Other source.\n\n## Appendix\n\n[This is ordinary prose.]',
    ).html;
    expect(html).toContain('href="#reference-1"');
    expect(html).toContain('id="reference-2"');
    expect(html).toContain('<code>(7) [1]</code>');
    expect(html).toContain('[This is ordinary prose.]');
  });
  it('keeps bibliography numbering across nested lists', () => {
    const html = renderMarkdown(
      'See [1], [2], and [3].\n\n## References\n\n1. First\n   1. Detail\n   2. More detail\n2. Second\n   - Note\n3. Third',
    ).html;
    expect(html).toMatch(/<li id="reference-1"[^>]*>First/);
    expect(html).toMatch(/<li id="reference-2"[^>]*>Second/);
    expect(html).toMatch(/<li id="reference-3"[^>]*>Third/);
    expect(html.match(/<li id="reference-1"[^>]*data-papyri-target="reference-1"/)).toBeTruthy();
    expect((html.match(/data-papyri-target="reference-/g) || []).length).toBe(3);
  });
});

it('keeps links, images and trailing prose before later display equations intact', () => {
  const html = renderMarkdown(String.raw`[Next](./next.md)

![Pixel](./image.png)

$$x$$ followed by prose.

[ \begin{matrix}a&b\end{matrix} ]

$$y$$`).html;
  expect(html).toContain('href="./next.md"');
  expect(html).toContain('src="./image.png"');
  expect(html).toContain('followed by prose.');
  expect((html.match(/class="katex"/g) || []).length).toBe(3);
  expect(html).not.toContain('katex-error');
});

it('keeps inline image data URIs, including SVG and raw HTML images', () => {
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1kAAAAASUVORK5CYII=';
  const svg = 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E';
  const html = renderMarkdown(
    `![Pixel](${png})\n\n![Vector](${svg})\n\n<img src="${svg}" alt="Raw vector">`,
  ).html;
  expect(html).toContain(`src="${png}"`);
  expect(html).toContain(`src="${svg}"`);
  expect(html).toContain('alt="Raw vector"');
});

it('maps display math blocks back to their delimited source', () => {
  const html = renderMarkdown(['$$', '\\frac{1}{3}', '$$'].join('\n')).html;
  expect(html).toMatch(
    /<div[^>]*data-source-start="0"[^>]*data-source-end="3"[^>]*class="math-block"/,
  );
});

it('annotates block elements with Markdown source line ranges', () => {
  const html = renderMarkdown(
    ['# Heading', '', 'Paragraph **bold**.', '', '- one', '- two'].join('\n'),
  ).html;
  expect(html).toContain('data-source-start="0"');
  expect(html).toContain('data-source-end="1"');
  expect(html).toContain('data-source-start="2"');
  expect(html).toContain('data-source-end="3"');
  expect(html).toContain('data-source-start="4"');
  expect(html).toContain('data-source-end="6"');
});
