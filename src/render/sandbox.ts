import type { Source, Preferences } from '../lib/types';
import { resolveLink } from '../lib/paths';
const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};
export function framePolicy(network: boolean) {
  return `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${network ? 'https: http:' : ''}; style-src 'unsafe-inline' ${network ? 'https: http:' : ''}; img-src data: blob: ${network ? 'https: http:' : ''}; font-src data: ${network ? 'https: http:' : ''}; connect-src ${network ? 'https: http:' : "'none'"}; worker-src blob:; frame-src ${network ? 'https: http:' : "'none'"}; form-action 'none'; base-uri 'none';`;
}
let runtime: Promise<[string, string]> | undefined;
let diagramRuntime: Promise<string> | undefined;
let pdfRuntime: Promise<[string, string]> | undefined;
async function loadAsset(file: string): Promise<string> {
  const response = await fetch(new URL(import.meta.env.BASE_URL + file, location.href));
  if (!response.ok) throw new Error(`Could not load bundled renderer: ${response.status}`);
  return response.text();
}
export function loadRuntime() {
  return (runtime ??= (
    Promise.all(['renderer.js', 'renderer.css'].map(loadAsset)) as Promise<[string, string]>
  ).catch((error) => {
    runtime = undefined;
    throw error;
  }));
}
export function loadDiagramRuntime() {
  return (diagramRuntime ??= loadAsset('diagrams.js').catch((error) => {
    diagramRuntime = undefined;
    throw error;
  }));
}
/** Only static image references trigger host reads; the frame cannot request file bytes. */
export async function prepareAssets(html: string, source: Source, path: string): Promise<string> {
  const template = document.createElement('template');
  template.innerHTML = html;
  const fragment = template.content;
  const images = [...fragment.querySelectorAll('img')];
  let remainingBytes = 32 * 1024 * 1024;
  // Sequential and bounded: hostile documents cannot start thousands of parallel reads.
  for (const [index, image] of images.entries()) {
    image.removeAttribute('srcset');
    image.setAttribute('loading', 'lazy');
    const href = image.getAttribute('src') || '';
    if (/^data:image\//i.test(href)) continue;
    const target = resolveLink(path, href);
    if (target.kind !== 'local') {
      if (target.kind !== 'external') image.removeAttribute('src');
      continue;
    }
    const extension = target.path.split('.').pop()?.toLowerCase() || '';
    const mime = IMAGE_MIMES[extension];
    if (!mime || index >= 100 || remainingBytes <= 0) {
      image.removeAttribute('src');
      image.setAttribute('alt', 'Local asset skipped: unsupported format or asset budget exceeded');
      continue;
    }
    try {
      const bytes = await source.asset(target.path);
      remainingBytes -= bytes.length;
      if (remainingBytes < 0) throw new Error('Document image budget exceeds 32 MiB.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([bytes as BlobPart], { type: mime }));
      });
      image.setAttribute('src', data);
    } catch (error) {
      image.removeAttribute('src');
      image.setAttribute('alt', `Image unavailable: ${String(error)}`);
    }
  }
  return template.innerHTML;
}
export async function buildFrame(
  html: string,
  prefs: Preferences,
  trusted: boolean,
  scroll: number,
  channel: string,
  markdown: string,
): Promise<string> {
  const [script, css] = await loadRuntime();
  const nonce = frameNonce();
  const data = JSON.stringify({
    html,
    markdown: trusted ? '' : markdown,
    trusted,
    network: prefs.network,
    theme: prefs.theme,
    documentZoom: prefs.documentZoom,
    uiZoom: prefs.uiZoom,
    fitWidth: prefs.fitWidth,
    textFont: prefs.textFont,
    codeFont: prefs.codeFont,
    mathFont: prefs.mathFont,
    scroll,
    channel,
  }).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en" data-theme="${prefs.theme}" style="background:${prefs.theme === 'latte' ? '#eff1f5' : '#1e1e2e'};color-scheme:${prefs.theme === 'latte' ? 'light' : 'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${framePolicy(prefs.network)}"><style>${css.replace(/<\/style/gi, '<\\/style')}</style></head><body><main id="document"></main><script id="payload" type="application/json">${data}</script><script nonce="${nonce}">${script.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}
/** Isolated opaque-origin frame for the inline editor math preview box. */
export async function buildMathPreviewFrame(
  theme: 'mocha' | 'latte',
  mathFont: string,
  channel: string,
): Promise<string> {
  const [, css] = await loadRuntime();
  const nonce = frameNonce();
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';";
  const payload = JSON.stringify({ channel, theme, mathFont }).replace(/</g, '\\u003c');
  const frameCss = `
    :root { --text: #cdd6f4; --muted: #a6adc8; --math-font: ''; }
    :root[data-theme='latte'] { --text: #4c4f69; --muted: #6c6f85; }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: transparent; color: var(--text); overflow: hidden; }
    body { padding: 6px 12px; font-size: 15px; line-height: 1.4; }
    #math { min-height: 24px; width: max-content; display: flex; align-items: center; }
    #math.display { justify-content: center; padding: 4px 0; }
    #math.inline { justify-content: flex-start; }
    #math .katex-display { margin: 0; }
    #math .katex { font-size: 1.08em; }
    #math svg { display: block; max-width: 100%; height: auto; }
    #math.has-math-font .katex, #math.has-math-font .katex .mathnormal, #math.has-math-font .katex .mathrm, #math.has-math-font .katex .mathbf, #math.has-math-font .katex .mathit { font-family: var(--math-font), KaTeX_Main, serif; }
  `;
  const frameScript = `
    (() => {
      const init = JSON.parse(document.getElementById('payload').textContent);
      const channel = init.channel;
      const target = document.getElementById('math');
      const reportSize = () => {
        const height = Math.ceil(Math.max(target.scrollHeight + 12, document.body.scrollHeight));
        const width = Math.ceil(target.scrollWidth + 24);
        parent.postMessage({ channel, type: 'size', width, height }, '*');
      };
      const applyTheme = (theme, mathFont) => {
        document.documentElement.dataset.theme = theme === 'latte' ? 'latte' : 'mocha';
        document.documentElement.style.colorScheme = theme === 'latte' ? 'light' : 'dark';
        target.style.setProperty('--math-font', mathFont || '');
        target.classList.toggle('has-math-font', Boolean(mathFont));
      };
      applyTheme(init.theme, init.mathFont);
      window.addEventListener('message', (event) => {
        const message = event.data;
        if (!message || message.channel !== channel) return;
        if (message.type === 'render') {
          applyTheme(message.theme, message.mathFont);
          target.classList.toggle('display', Boolean(message.display));
          target.classList.toggle('inline', !message.display);
          target.innerHTML = typeof message.html === 'string' ? message.html : '';
          requestAnimationFrame(reportSize);
        }
      });
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(reportSize).observe(target);
      parent.postMessage({ channel, type: 'ready' }, '*');
    })();
  `;
  return `<!doctype html><html lang="en" data-theme="${theme}" style="color-scheme:${theme === 'latte' ? 'light' : 'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${css.replace(/<\/style/gi, '<\\/style')}${frameCss}</style></head><body><div id="math" class="inline"></div><script id="payload" type="application/json">${payload}</script><script nonce="${nonce}">${frameScript.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}
/**
 * Isolated opaque-origin frame for image previews. Bytes arrive by postMessage and are shown
 * through a blob URL created inside the frame. Scripts cannot run from `<img>`, including SVG,
 * and `img-src blob:` is the only image source the frame permits.
 */
export function buildImagePreviewFrame(theme: 'mocha' | 'latte', channel: string): string {
  const nonce = frameNonce();
  const policy =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';";
  const payload = JSON.stringify({ channel, theme }).replace(/</g, '\\u003c');
  const frameCss = `
    :root { --surface: #1e1e2e; }
    :root[data-theme='latte'] { --surface: #eff1f5; }
    html, body { margin: 0; height: 100%; background: var(--surface); overflow: hidden; }
    #stage { box-sizing: border-box; height: 100%; overflow: auto; display: flex; padding: 16px; }
    #stage img { display: block; margin: auto; max-width: 100%; max-height: 100%; }
    #stage.actual img { max-width: none; max-height: none; }
  `;
  const frameScript = `
    (() => {
      const init = JSON.parse(document.getElementById('payload').textContent);
      const channel = init.channel;
      const stage = document.getElementById('stage');
      const image = document.getElementById('image');
      let objectUrl = '';
      const showImage = (bytes, mime) => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        image.src = objectUrl;
      };
      window.addEventListener('message', (event) => {
        const message = event.data;
        if (!message || message.channel !== channel) return;
        if (message.type === 'image') showImage(message.bytes, message.mime);
        if (message.type === 'display') stage.classList.toggle('actual', Boolean(message.actualSize));
      });
      image.addEventListener('load', () => {
        parent.postMessage({ channel, type: 'info', width: image.naturalWidth, height: image.naturalHeight }, '*');
      });
      image.addEventListener('error', () => parent.postMessage({ channel, type: 'error' }, '*'));
      parent.postMessage({ channel, type: 'ready' }, '*');
    })();
  `;
  return `<!doctype html><html lang="en" data-theme="${theme}" style="color-scheme:${theme === 'latte' ? 'light' : 'dark'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${frameCss}</style></head><body><div id="stage"><img id="image" alt=""></div><script id="payload" type="application/json">${payload}</script><script nonce="${nonce}">${frameScript.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}
function frameNonce(): string {
  const native = '__TAURI_INTERNALS__' in window;
  const candidate =
    document.querySelector<HTMLMetaElement>('meta[name="papyri-script-nonce"]')?.nonce || '';
  const nonce =
    native && /^[a-zA-Z0-9+/_=-]+$/.test(candidate) && !candidate.startsWith('__TAURI_')
      ? candidate
      : '';
  if (native && import.meta.env.PROD && !nonce)
    throw new Error(
      'The native CSP nonce is unavailable. Rebuild Papyri with the pinned Tauri toolchain.',
    );
  return nonce;
}
/** PDF bytes are transferred after the isolated runtime is ready, never embedded as HTML. */
export async function buildPdfFrame(
  prefs: Preferences,
  scroll: number,
  channel: string,
  path: string,
): Promise<string> {
  const [script, css] = await (pdfRuntime ??= (
    Promise.all(['pdf.js', 'pdf.css'].map(loadAsset)) as Promise<[string, string]>
  ).catch((error) => {
    pdfRuntime = undefined;
    throw error;
  }));
  const nonce = frameNonce();
  const data = JSON.stringify({
    channel,
    trace:
      (window as Window & { __PAPYRI_STARTUP_TRACE__?: boolean }).__PAPYRI_STARTUP_TRACE__ === true,
    path,
    scroll,
    theme: prefs.theme,
    pdfZoom: prefs.pdfZoom,
    fitWidth: prefs.fitWidth,
    network: prefs.network,
    uiFont: prefs.uiFont,
  }).replace(/</g, '\\u003c');
  const policy = framePolicy(false)
    .replace("connect-src 'none'", 'connect-src data: blob:')
    .replace("frame-src 'none'", prefs.network ? 'frame-src https: http:' : "frame-src 'none'")
    .replace(
      'img-src data: blob:',
      prefs.network ? 'img-src data: blob: https: http:' : 'img-src data: blob:',
    );
  return `<!doctype html><html lang="en" data-theme="${prefs.theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${css.replace(/<\/style/gi, '<\\/style')}</style><title>PDF preview</title></head><body><nav id="pdf-toolbar" aria-label="PDF pages"><button id="previous-page" aria-label="Previous page" disabled>Previous</button><input id="page-number" type="number" min="1" value="1" aria-label="Page number"><span id="page-count"></span><button id="next-page" aria-label="Next page">Next</button><span id="match-count" role="status"></span></nav><main><div id="viewer-container" tabindex="0" aria-label="PDF document"><div class="pdfViewer"></div></div></main><div id="password-panel" role="group" aria-label="Unlock PDF" hidden><label id="password-label" for="pdf-password">This PDF requires a password</label><input id="pdf-password" type="password" autocomplete="off" required><button id="unlock-pdf" type="button">Unlock PDF</button></div><script id="payload" type="application/json">${data}</script><script nonce="${nonce}">${script.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}
