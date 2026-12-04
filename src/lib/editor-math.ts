import katex from 'katex';
import type { EditorLanguage } from './editor-lsp';
import { defaults as defaultPreferences } from './preferences';
import type { Delimiter } from './types';

export interface ActiveMathSpan {
  language: EditorLanguage;
  source: string;
  display: boolean;
  from: number;
  to: number;
  closed: boolean;
  environment?: string;
}

export interface MathRepairResult {
  repaired: string;
  repairs: string[];
}

export type LatexPreviewResult =
  { ok: true; html: string; repairs: string[] } | { ok: false; error: string; repairs: string[] };

const LATEX_DELIMITERS: readonly Delimiter[] = [
  { left: '$$', right: '$$', display: true },
  { left: '\\[', right: '\\]', display: true },
  { left: '\\(', right: '\\)', display: false },
  { left: '$', right: '$', display: false },
];

const LATEX_MATH_ENVIRONMENTS = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'alignat',
  'alignat*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'flalign',
  'flalign*',
  'eqnarray',
  'eqnarray*',
  'displaymath',
  'math',
]);

const LATEX_VERBATIM_ENVIRONMENTS = new Set([
  'verbatim',
  'Verbatim',
  'lstlisting',
  'minted',
  'comment',
]);

const KATEX_ENVIRONMENT_MAP: Record<string, string | null> = {
  equation: null,
  'equation*': null,
  displaymath: null,
  math: null,
  align: 'aligned',
  'align*': 'aligned',
  alignat: 'alignedat',
  'alignat*': 'alignedat',
  flalign: 'aligned',
  'flalign*': 'aligned',
  eqnarray: 'aligned',
  'eqnarray*': 'aligned',
  gather: 'gathered',
  'gather*': 'gathered',
  multline: 'gathered',
  'multline*': 'gathered',
};

function isEscaped(document: string, position: number): boolean {
  let backslashes = 0;
  for (let index = position - 1; index >= 0 && document[index] === '\\'; index--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function startsBareBracketBlock(document: string, position: number): boolean {
  const lineStart = document.lastIndexOf('\n', position - 1) + 1;
  return !/[^ \t]/.test(document.slice(lineStart, position));
}

function delimiterOpensAt(document: string, position: number, delimiter: Delimiter): boolean {
  if (!document.startsWith(delimiter.left, position)) return false;
  if (delimiter.left === '[' && delimiter.right === ']' && delimiter.display) {
    return startsBareBracketBlock(document, position);
  }
  return true;
}

function unclosedSpanEnd(document: string, from: number, display: boolean): number {
  if (display) {
    const blankLine = document.indexOf('\n\n', from);
    return blankLine >= 0 ? blankLine : document.length;
  }
  const lineEnd = document.indexOf('\n', from);
  return lineEnd >= 0 ? lineEnd : document.length;
}

function findClosingDelimiter(
  document: string,
  bodyStart: number,
  right: string,
  stopAtBlankLine: boolean,
): number {
  for (let index = bodyStart; index < document.length; index++) {
    if (stopAtBlankLine && document[index] === '\n' && document[index + 1] === '\n') {
      return -1;
    }
    const character = document[index];
    if (
      (character !== '\\' || right.startsWith('\\')) &&
      document.startsWith(right, index) &&
      (!right.startsWith('\\') ? !isEscaped(document, index) : !isEscaped(document, index))
    ) {
      return index;
    }
    if (character === '\\') index++;
  }
  return -1;
}

function findMarkdownMath(
  document: string,
  position: number,
  delimiters: readonly Delimiter[],
): ActiveMathSpan | null {
  const pairs = delimiters
    .filter((delimiter) => delimiter.left && delimiter.right)
    .slice()
    .sort((left, right) => right.left.length - left.left.length);
  if (!pairs.length) return null;

  let open: { delimiter: Delimiter; from: number; bodyStart: number } | null = null;
  let fence = '';
  let lineStart = true;

  for (let index = 0; index < position; index++) {
    if (lineStart) {
      const lineEnd = document.indexOf('\n', index);
      const end = lineEnd < 0 ? document.length : lineEnd;
      const line = document.slice(index, end);
      const marker = /^\s*(`{3,}|~{3,})/.exec(line);
      if (marker) {
        const character = marker[1][0];
        if (!fence) fence = character;
        else if (fence === character) fence = '';
        index = end;
        lineStart = true;
        continue;
      }
      lineStart = false;
    }
    if (fence) {
      if (document[index] === '\n') lineStart = true;
      continue;
    }

    const character = document[index];
    if (!open && character === '`') {
      const close = document.indexOf('`', index + 1);
      if (close >= 0 && close < position) {
        index = close;
        continue;
      }
      // Inside an unclosed inline code span; not math.
      return null;
    }

    if (open) {
      const { right } = open.delimiter;
      const closes =
        (character !== '\\' || right.startsWith('\\')) && document.startsWith(right, index);
      if (closes) {
        const closeEnd = index + right.length;
        if (closeEnd > position) {
          return {
            language: 'markdown',
            source: document.slice(open.bodyStart, index),
            display: open.delimiter.display,
            from: open.from,
            to: closeEnd,
            closed: true,
          };
        }
        index = closeEnd - 1;
        open = null;
      } else if (character === '\\') {
        index++;
      } else if (character === '\n') {
        lineStart = true;
      }
      continue;
    }

    if (character === '\\') {
      const opener = pairs.find((delimiter) => delimiterOpensAt(document, index, delimiter));
      if (opener) {
        open = { delimiter: opener, from: index, bodyStart: index + opener.left.length };
        index += opener.left.length - 1;
      } else {
        index++;
      }
      continue;
    }

    const opener = pairs.find((delimiter) => delimiterOpensAt(document, index, delimiter));
    if (opener) {
      open = { delimiter: opener, from: index, bodyStart: index + opener.left.length };
      index += opener.left.length - 1;
      continue;
    }
    if (character === '\n') lineStart = true;
  }

  if (!open) return null;
  const { delimiter, from, bodyStart } = open;
  const bareBracket = delimiter.left === '[' && delimiter.right === ']' && delimiter.display;
  const closeIndex = findClosingDelimiter(document, bodyStart, delimiter.right, !delimiter.display);
  const closed = closeIndex >= position;
  const end = closed ? closeIndex : unclosedSpanEnd(document, position, delimiter.display);
  const source = document.slice(bodyStart, end);

  if (bareBracket) {
    // Avoid activating on Markdown links like `[label](url)` or reference defs `[id]: ...`.
    const afterClose = closed ? document[closeIndex + delimiter.right.length] : '';
    if (afterClose === '(' || afterClose === ':' || afterClose === '[') return null;
    if (!/\\[A-Za-z]+/.test(source) && !/[_^=]/.test(source)) return null;
  }

  return {
    language: 'markdown',
    source,
    display: delimiter.display,
    from,
    to: closed ? closeIndex + delimiter.right.length : end,
    closed,
  };
}

function findLatexMath(document: string, position: number): ActiveMathSpan | null {
  type OpenLatex =
    | { kind: 'delimiter'; delimiter: Delimiter; from: number; bodyStart: number }
    | { kind: 'env'; name: string; display: boolean; from: number; bodyStart: number };

  let open: OpenLatex | null = null;
  let verbatim: string | null = null;

  for (let index = 0; index < position; index++) {
    const character = document[index];

    if (verbatim) {
      const endTag = `\\end{${verbatim}}`;
      if (document.startsWith(endTag, index) && !isEscaped(document, index)) {
        index += endTag.length - 1;
        verbatim = null;
      }
      continue;
    }

    if (character === '%' && !isEscaped(document, index)) {
      const lineEnd = document.indexOf('\n', index);
      if (lineEnd < 0 || lineEnd >= position) return null;
      index = lineEnd;
      continue;
    }

    if (character === '\\' && !isEscaped(document, index)) {
      const beginMatch = /^\\begin\{([^}]+)\}/.exec(document.slice(index));
      if (beginMatch) {
        const name = beginMatch[1].trim();
        const tagEnd = index + beginMatch[0].length;
        if (LATEX_VERBATIM_ENVIRONMENTS.has(name)) {
          verbatim = name;
          index = tagEnd - 1;
          continue;
        }
        if (!open && LATEX_MATH_ENVIRONMENTS.has(name)) {
          open = {
            kind: 'env',
            name,
            display: name !== 'math',
            from: index,
            bodyStart: tagEnd,
          };
          index = tagEnd - 1;
          continue;
        }
      }

      if (open?.kind === 'env') {
        const endTag = `\\end{${open.name}}`;
        if (document.startsWith(endTag, index)) {
          const closeEnd = index + endTag.length;
          if (closeEnd > position) {
            return {
              language: 'latex',
              source: document.slice(open.bodyStart, index),
              display: open.display,
              from: open.from,
              to: closeEnd,
              closed: true,
              environment: open.name,
            };
          }
          index = closeEnd - 1;
          open = null;
          continue;
        }
      }
    }

    if (open?.kind === 'delimiter') {
      const { right } = open.delimiter;
      const closes =
        document.startsWith(right, index) &&
        (right.startsWith('\\') ? !isEscaped(document, index) : !isEscaped(document, index));
      if (closes) {
        const closeEnd = index + right.length;
        if (closeEnd > position) {
          return {
            language: 'latex',
            source: document.slice(open.bodyStart, index),
            display: open.delimiter.display,
            from: open.from,
            to: closeEnd,
            closed: true,
          };
        }
        index = closeEnd - 1;
        open = null;
      } else if (character === '\\') {
        index++;
      }
      continue;
    }

    if (!open) {
      const opener = LATEX_DELIMITERS.find(
        (delimiter) =>
          document.startsWith(delimiter.left, index) &&
          (delimiter.left.startsWith('\\')
            ? !isEscaped(document, index)
            : !isEscaped(document, index)),
      );
      if (opener) {
        open = {
          kind: 'delimiter',
          delimiter: opener,
          from: index,
          bodyStart: index + opener.left.length,
        };
        index += opener.left.length - 1;
      } else if (character === '\\') {
        index++;
      }
    }
  }

  if (!open) return null;

  if (open.kind === 'env') {
    const endTag = `\\end{${open.name}}`;
    const closeIndex = document.indexOf(endTag, open.bodyStart);
    const closed = closeIndex >= position;
    const end = closed ? closeIndex : unclosedSpanEnd(document, position, true);
    return {
      language: 'latex',
      source: document.slice(open.bodyStart, end),
      display: open.display,
      from: open.from,
      to: closed ? closeIndex + endTag.length : end,
      closed,
      environment: open.name,
    };
  }

  const { delimiter, from, bodyStart } = open;
  const closeIndex = findClosingDelimiter(document, bodyStart, delimiter.right, !delimiter.display);
  const closed = closeIndex >= position;
  const end = closed ? closeIndex : unclosedSpanEnd(document, position, delimiter.display);
  return {
    language: 'latex',
    source: document.slice(bodyStart, end),
    display: delimiter.display,
    from,
    to: closed ? closeIndex + delimiter.right.length : end,
    closed,
  };
}

function findTypstMath(document: string, position: number): ActiveMathSpan | null {
  let openFrom = -1;
  let blockCommentDepth = 0;
  let inString = false;
  let rawTicks = 0;

  for (let index = 0; index < position; index++) {
    const character = document[index];

    if (blockCommentDepth > 0) {
      if (character === '/' && document[index + 1] === '*') {
        blockCommentDepth++;
        index++;
      } else if (character === '*' && document[index + 1] === '/') {
        blockCommentDepth--;
        index++;
      }
      continue;
    }

    if (rawTicks > 0) {
      if (character === '`') {
        let count = 0;
        while (document[index + count] === '`') count++;
        if (count >= rawTicks) {
          index += rawTicks - 1;
          rawTicks = 0;
        } else {
          index += count - 1;
        }
      }
      continue;
    }

    if (inString) {
      if (character === '\\') {
        index++;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '/' && document[index + 1] === '/') {
      const lineEnd = document.indexOf('\n', index);
      if (lineEnd < 0 || lineEnd >= position) return null;
      index = lineEnd;
      continue;
    }
    if (character === '/' && document[index + 1] === '*') {
      blockCommentDepth = 1;
      index++;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (openFrom < 0 && character === '`') {
      let count = 0;
      while (document[index + count] === '`') count++;
      rawTicks = count;
      index += count - 1;
      continue;
    }

    if (character === '\\') {
      index++;
      continue;
    }

    if (character === '$') {
      if (openFrom < 0) openFrom = index;
      else openFrom = -1;
    }
  }

  if (openFrom < 0 || blockCommentDepth > 0 || rawTicks > 0) return null;

  const bodyStart = openFrom + 1;
  let closeIndex = -1;
  let scanString = false;
  for (let index = bodyStart; index < document.length; index++) {
    const character = document[index];
    if (scanString) {
      if (character === '\\') index++;
      else if (character === '"') scanString = false;
      continue;
    }
    if (character === '"') {
      scanString = true;
      continue;
    }
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '$') {
      closeIndex = index;
      break;
    }
  }

  const closed = closeIndex >= position;
  const end = closed ? closeIndex : unclosedSpanEnd(document, position, true);
  const body = document.slice(bodyStart, end);
  const leadingSpace = /^\s/.test(body);
  const trailingSpace = /\s$/.test(body);
  const display = body.includes('\n') || (leadingSpace && (trailingSpace || !closed));

  return {
    language: 'typst',
    source: body,
    display,
    from: openFrom,
    to: closed ? closeIndex + 1 : end,
    closed,
  };
}

/** Locate the active math span surrounding the cursor, including unclosed formulas while typing. */
export function findMathAtCursor(
  document: string,
  position: number,
  language: EditorLanguage,
  delimiters: readonly Delimiter[] = defaultPreferences.delimiters,
): ActiveMathSpan | null {
  const clamped = Math.max(0, Math.min(document.length, position));
  if (language === 'markdown') return findMarkdownMath(document, clamped, delimiters);
  if (language === 'latex') return findLatexMath(document, clamped);
  if (language === 'typst') return findTypstMath(document, clamped);
  return null;
}

/**
 * Like {@link findMathAtCursor}, but for the editor preview. A lone `$` appears in prose
 * (prices, shell prompts), so an unclosed `$` opener is not previewed until its closing `$`
 * is typed. Completions keep using {@link findMathAtCursor} and still work in that state.
 */
export function findPreviewableMathAtCursor(
  document: string,
  position: number,
  language: EditorLanguage,
  delimiters: readonly Delimiter[] = defaultPreferences.delimiters,
): ActiveMathSpan | null {
  const span = findMathAtCursor(document, position, language, delimiters);
  if (!span) return null;
  const isUnclosedLoneDollar = !span.closed && !span.display && document[span.from] === '$';
  return isUnclosedLoneDollar ? null : span;
}

/**
 * Temporarily repair incomplete LaTeX/Markdown math expressions so live previews
 * keep rendering between keystrokes (unclosed braces, environments, `\left`, scripts).
 */
export function repairLatexMath(source: string, environment?: string): MathRepairResult {
  const repairs: string[] = [];
  let text = source.replace(/\\label\{[^{}]*\}/g, '').trim();

  // Strip a lone trailing backslash (`x + \`) while keeping explicit row breaks (`\\`).
  if (/(^|[^\\])\\$/.test(text)) {
    text = text.slice(0, -1);
    repairs.push('trimmed trailing \\');
  }

  // Fill an incomplete trailing superscript/subscript (`x^`, `a_`).
  if (/(^|[^\\])[_^]\s*$/.test(text)) {
    text = `${text}{}`;
    repairs.push('completed script');
  }

  // Balance `{ ... }`, `\begin{...}` / `\end{...}`, and `\left` / `\right`.
  let openBraces = 0;
  let openLefts = 0;
  const openEnvironments: string[] = [];

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '\\') {
      const rest = text.slice(index);
      const begin = /^\\begin\{([^}]+)\}/.exec(rest);
      if (begin) {
        openEnvironments.push(begin[1].trim());
        index += begin[0].length - 1;
        continue;
      }
      const end = /^\\end\{([^}]+)\}/.exec(rest);
      if (end) {
        const name = end[1].trim();
        const matchIndex = openEnvironments.lastIndexOf(name);
        if (matchIndex >= 0) openEnvironments.splice(matchIndex, 1);
        index += end[0].length - 1;
        continue;
      }
      if (/^\\left(?![A-Za-z])/.test(rest)) {
        openLefts++;
        index += 4;
        continue;
      }
      if (/^\\right(?![A-Za-z])/.test(rest)) {
        if (openLefts > 0) openLefts--;
        index += 5;
        continue;
      }
      index++;
      continue;
    }
    if (character === '{') openBraces++;
    else if (character === '}' && openBraces > 0) openBraces--;
  }

  if (/\\left\s*$/.test(text)) {
    text = `${text}.`;
    repairs.push('completed \\left');
  }

  if (openBraces > 0) {
    text += '}'.repeat(openBraces);
    repairs.push(openBraces === 1 ? 'closed }' : `closed ${openBraces} }`);
  }

  // Fill a missing second argument on a trailing `\frac{...}` / `\dfrac{...}` / `\tfrac{...}`.
  if (/\\(?:[dt]?frac|binom)\{[^{}]*\}\s*$/.test(text)) {
    text = `${text}{}`;
    repairs.push('completed fraction');
  }

  if (openLefts > 0) {
    text += ' \\right.'.repeat(openLefts);
    repairs.push('closed \\left');
  }

  for (let index = openEnvironments.length - 1; index >= 0; index--) {
    const name = openEnvironments[index];
    text += `\n\\end{${name}}`;
    repairs.push(`closed ${name}`);
  }

  if (environment) {
    const mapped = KATEX_ENVIRONMENT_MAP[environment];
    if (mapped) {
      text = `\\begin{${mapped}}\n${text}\n\\end{${mapped}}`;
    } else if (mapped === undefined) {
      text = `\\begin{${environment}}\n${text}\n\\end{${environment}}`;
    }
  }

  return { repaired: text, repairs };
}

/**
 * Temporarily close unfinished strings, parentheses, brackets, and braces inside
 * a Typst math body so snippet compilation succeeds while typing.
 */
export function repairTypstMath(source: string, display: boolean): MathRepairResult {
  const repairs: string[] = [];
  let text = source;

  if (/(^|[^\\])\\$/.test(text)) {
    text = text.slice(0, -1);
    repairs.push('trimmed trailing \\');
  }

  const stack: string[] = [];
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (character === '\\') index++;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '(') stack.push(')');
    else if (character === '[') stack.push(']');
    else if (character === '{') stack.push('}');
    else if (
      (character === ')' || character === ']' || character === '}') &&
      stack.length > 0 &&
      stack[stack.length - 1] === character
    ) {
      stack.pop();
    }
  }

  if (inString) {
    text += '"';
    repairs.push('closed "');
  }
  if (stack.length > 0) {
    const closing = stack.reverse().join('');
    text += closing;
    repairs.push(`closed ${closing}`);
  }

  const trimmed = text.trim();
  const wrapped = display ? `$ ${trimmed} $` : `$${trimmed}$`;
  return { repaired: wrapped, repairs };
}

/** Render a Markdown or LaTeX math span with KaTeX using keystroke-resilient repair. */
export function renderLatexMathPreview(span: ActiveMathSpan): LatexPreviewResult {
  const { repaired, repairs } = repairLatexMath(span.source, span.environment);
  if (!repaired.trim()) {
    return { ok: true, html: '', repairs };
  }
  const allRepairs = span.closed ? repairs : ['unclosed delimiter', ...repairs];
  try {
    const html = katex.renderToString(repaired, {
      displayMode: span.display,
      trust: false,
      strict: 'ignore',
      throwOnError: true,
      maxExpand: 1000,
      maxSize: 20,
    });
    return { ok: true, html, repairs: allRepairs };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.replace(/^KaTeX parse error:\s*/, '') : String(error);
    return { ok: false, error: message, repairs: allRepairs };
  }
}
