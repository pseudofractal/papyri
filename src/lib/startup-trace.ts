import { invokeHost } from './native';

const traceFlags =
  typeof window === 'undefined'
    ? {}
    : (window as unknown as {
        __PAPYRI_STARTUP_TRACE__?: boolean;
        __PAPYRI_TYPST_TRACE__?: boolean;
      });
const enabled =
  traceFlags.__PAPYRI_STARTUP_TRACE__ === true || traceFlags.__PAPYRI_TYPST_TRACE__ === true;
const recorded = new Set<string>();
type StartupStage =
  | 'shell'
  | 'folder'
  | 'source-ready'
  | 'file-ready'
  | 'preview-start'
  | 'parser-ready'
  | 'renderer-ready'
  | 'assets-ready'
  | 'frame-built'
  | 'pdf-runtime-ready'
  | 'pdf-request-sent'
  | 'pdf-data-received'
  | 'pdf-worker-created'
  | 'pdf-document-loaded'
  | 'pdf-pages-initialized'
  | 'pdf-first-page-rendered'
  | 'document'
  | 'pdf-page'
  | 'typst-preview-module-load-start'
  | 'typst-preview-module-load-ready'
  | 'typst-lsp-connect-start'
  | 'typst-lsp-connected'
  | 'typst-lsp-initialize-start'
  | 'typst-lsp-initialized'
  | 'typst-preview-start-request'
  | 'typst-preview-start-response'
  | 'typst-preview-url-ready'
  | 'typst-preview-frame-loaded'
  | 'typst-refresh-stamp-mismatch'
  | 'typst-refresh-retry';

export function traceStartup(stage: StartupStage) {
  if (!enabled || recorded.has(stage)) return;
  recorded.add(stage);
  void invokeHost('startup_trace', { stage, navigationMs: performance.now() }).catch((error) =>
    console.error('Startup trace failed:', error),
  );
}

export function traceStartupEvent(stage: StartupStage) {
  if (!enabled) return;
  void invokeHost('startup_trace', { stage, navigationMs: performance.now() }).catch((error) =>
    console.error('Startup trace failed:', error),
  );
}

export function traceStartupPaint(stage: StartupStage) {
  if (!enabled || recorded.has(stage)) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => traceStartup(stage));
  });
}
