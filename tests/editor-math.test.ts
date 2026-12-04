import { describe, expect, it } from 'vitest';
import {
  findMathAtCursor,
  findPreviewableMathAtCursor,
  renderLatexMathPreview,
  repairLatexMath,
  repairTypstMath,
} from '../src/lib/editor-math';
import { defaults } from '../src/lib/preferences';

describe('findMathAtCursor', () => {
  const delimiters = defaults.delimiters;

  describe('markdown', () => {
    it('detects inline and display math spans around the cursor', () => {
      const doc = 'Before \\(x^2 + 1\\) and $$\\frac{1}{2}$$ after';
      const inlinePos = doc.indexOf('x^2') + 2;
      const inline = findMathAtCursor(doc, inlinePos, 'markdown', delimiters);
      expect(inline).toMatchObject({
        language: 'markdown',
        source: 'x^2 + 1',
        display: false,
        closed: true,
      });

      const displayPos = doc.indexOf('\\frac') + 3;
      const display = findMathAtCursor(doc, displayPos, 'markdown', delimiters);
      expect(display).toMatchObject({
        language: 'markdown',
        source: '\\frac{1}{2}',
        display: true,
        closed: true,
      });

      // Custom single-dollar delimiter works when configured.
      const custom = [...delimiters, { left: '$', right: '$', display: false }];
      expect(findMathAtCursor('Value $a + b$ end', 9, 'markdown', custom)).toMatchObject({
        language: 'markdown',
        source: 'a + b',
        display: false,
        closed: true,
      });

      expect(findMathAtCursor(doc, 2, 'markdown', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.length, 'markdown', delimiters)).toBeNull();
    });

    it('detects unclosed formulas while typing', () => {
      const doc = 'Proof:\n$$\\sum_{i=1}^n x_i';
      const span = findMathAtCursor(doc, doc.length, 'markdown', delimiters);
      expect(span).toMatchObject({
        language: 'markdown',
        source: '\\sum_{i=1}^n x_i',
        display: true,
        closed: false,
      });
    });

    it('skips fenced and inline code regions', () => {
      const doc = 'Code `\\(x + y\\)` and:\n```tex\n$$a + b$$\n```\nReal \\(z\\)';
      expect(findMathAtCursor(doc, doc.indexOf('x + y'), 'markdown', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.indexOf('a + b'), 'markdown', delimiters)).toBeNull();
      expect(
        findMathAtCursor(doc, doc.indexOf('\\(z\\)') + 2, 'markdown', delimiters)?.source,
      ).toBe('z');
    });

    it('distinguishes bare bracket math from Markdown links', () => {
      const doc = 'See [docs](https://example.com)\n\n[\n\\alpha + \\beta\n]';
      expect(findMathAtCursor(doc, doc.indexOf('docs') + 1, 'markdown', delimiters)).toBeNull();
      const bracket = findMathAtCursor(doc, doc.indexOf('\\alpha') + 2, 'markdown', delimiters);
      expect(bracket).toMatchObject({
        language: 'markdown',
        display: true,
        closed: true,
      });
    });
  });

  describe('latex', () => {
    it('detects inline, display, and math environments', () => {
      const doc = [
        '\\documentclass{article}',
        '\\begin{document}',
        'Inline \\(a + b\\) and \\[c + d\\]',
        '\\begin{align*}',
        '  x &= 1 \\\\',
        '  y &= 2',
        '\\end{align*}',
        '\\end{document}',
      ].join('\n');

      const inline = findMathAtCursor(doc, doc.indexOf('a + b') + 1, 'latex', delimiters);
      expect(inline).toMatchObject({ language: 'latex', source: 'a + b', display: false });

      const display = findMathAtCursor(doc, doc.indexOf('c + d') + 1, 'latex', delimiters);
      expect(display).toMatchObject({ language: 'latex', source: 'c + d', display: true });

      const align = findMathAtCursor(doc, doc.indexOf('x &= 1') + 2, 'latex', delimiters);
      expect(align).toMatchObject({
        language: 'latex',
        display: true,
        environment: 'align*',
        closed: true,
      });
    });

    it('ignores math delimiters in comments and verbatim environments', () => {
      const doc = [
        '% $commented$',
        '\\begin{verbatim}',
        '$$verbatim$$',
        '\\end{verbatim}',
        '$real$',
      ].join('\n');
      expect(findMathAtCursor(doc, doc.indexOf('commented'), 'latex', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.indexOf('verbatim$$'), 'latex', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.indexOf('real') + 1, 'latex', delimiters)?.source).toBe(
        'real',
      );
    });

    it('detects unclosed LaTeX math environments while typing', () => {
      const doc = '\\begin{equation}\nE = mc^';
      const span = findMathAtCursor(doc, doc.length, 'latex', delimiters);
      expect(span).toMatchObject({
        language: 'latex',
        display: true,
        environment: 'equation',
        closed: false,
      });
    });
  });

  describe('typst', () => {
    it('distinguishes inline and display Typst math and skips raw/comments/strings', () => {
      const doc = [
        '// $ignored$',
        'let s = "$string$"',
        '`$raw$`',
        'Inline $a + b$ and display $ sum_(i=1)^n x_i $',
      ].join('\n');

      expect(findMathAtCursor(doc, doc.indexOf('ignored'), 'typst', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.indexOf('string'), 'typst', delimiters)).toBeNull();
      expect(findMathAtCursor(doc, doc.indexOf('raw'), 'typst', delimiters)).toBeNull();

      const inline = findMathAtCursor(doc, doc.indexOf('a + b') + 1, 'typst', delimiters);
      expect(inline).toMatchObject({
        language: 'typst',
        source: 'a + b',
        display: false,
        closed: true,
      });

      const display = findMathAtCursor(doc, doc.indexOf('sum_') + 2, 'typst', delimiters);
      expect(display).toMatchObject({
        language: 'typst',
        display: true,
        closed: true,
      });
    });

    it('detects unclosed Typst math while typing', () => {
      const doc = 'Formula: $ frac(1, 2';
      const span = findMathAtCursor(doc, doc.length, 'typst', delimiters);
      expect(span).toMatchObject({
        language: 'typst',
        display: true,
        closed: false,
      });
    });
  });
});

describe('findPreviewableMathAtCursor', () => {
  it('previews a closed inline dollar span', () => {
    const document = 'Energy $E = mc^2$ here';
    const span = findPreviewableMathAtCursor(document, 12, 'markdown', defaults.delimiters);
    expect(span).toMatchObject({ source: 'E = mc^2', display: false, closed: true });
  });

  it('does not preview an unclosed lone dollar while it is being typed', () => {
    const document = 'Costs $E = m';
    expect(
      findPreviewableMathAtCursor(document, document.length, 'markdown', defaults.delimiters),
    ).toBeNull();
    expect(
      findMathAtCursor(document, document.length, 'markdown', defaults.delimiters),
    ).not.toBeNull();
  });

  it('keeps previewing an unclosed display block', () => {
    const document = '$$\\frac{1}{2';
    const span = findPreviewableMathAtCursor(
      document,
      document.length,
      'markdown',
      defaults.delimiters,
    );
    expect(span).toMatchObject({ display: true, closed: false });
  });
});

describe('repair and rendering', () => {
  it('auto-repairs incomplete LaTeX expressions for live preview', () => {
    expect(repairLatexMath('\\frac{1')).toMatchObject({
      repaired: '\\frac{1}{}',
    });
    expect(repairLatexMath('x^')).toMatchObject({
      repaired: 'x^{}',
    });
    expect(repairLatexMath('\\left(a + b')).toMatchObject({
      repaired: '\\left(a + b \\right.',
    });
    expect(repairLatexMath('\\begin{bmatrix} 1 & 2')).toMatchObject({
      repaired: '\\begin{bmatrix} 1 & 2\n\\end{bmatrix}',
    });
    expect(repairLatexMath('E = mc^2 \\label{eq:einstein}', 'equation').repaired).toBe('E = mc^2');
    expect(repairLatexMath('a &= b', 'align').repaired).toBe(
      '\\begin{aligned}\na &= b\n\\end{aligned}',
    );
  });

  it('renders valid and partially typed LaTeX via KaTeX', () => {
    const partial = findMathAtCursor('$$\\frac{1}{2', 12, 'markdown', defaults.delimiters)!;
    const rendered = renderLatexMathPreview(partial);
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.html).toContain('katex');
    }
    expect(rendered.repairs.length).toBeGreaterThan(0);

    const invalid = findMathAtCursor(
      '\\(\\notarealcommand\\)',
      6,
      'markdown',
      defaults.delimiters,
    )!;
    const failed = renderLatexMathPreview(invalid);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error).toBeTruthy();
    }
  });

  it('auto-repairs incomplete Typst math snippets', () => {
    const repaired = repairTypstMath(' frac(1, (a + b', true);
    expect(repaired.repaired).toBe('$ frac(1, (a + b)) $');
    expect(repaired.repairs.length).toBeGreaterThan(0);

    const closed = repairTypstMath('x^2', false);
    expect(closed.repaired).toBe('$x^2$');
    expect(closed.repairs).toEqual([]);
  });
});
