import type { FileData, Source } from './types';
import { isDocument, isLatex, isTypst, normalize } from './paths';
import { listDirectory } from './directories';
import { traceStartupEvent } from './startup-trace';
export interface AnchorTarget {
  id: string;
  request: number;
}
function describeCompilationFailure(error: string | undefined, retained: boolean): string {
  if (!error) return '';
  return `${error} ${retained ? 'Last preview retained.' : 'Showing source.'}`;
}
export interface Tab {
  path: string;
  text: string;
  /** Preview-only text pushed by an external editor; never written to disk. */
  previewText?: string;
  bytes?: Uint8Array;
  stamp: string;
  scroll: number;
  error: string;
  compilationError?: string;
  retryCompilation?: boolean;
  failedCompilationStamp?: string;
  companion?: boolean;
  revision: number;
}
/** Owns navigation and live refresh; frame messages never have access to this object. */
export class Workspace {
  source = $state.raw<Source | null>(null);
  tabs = $state<Tab[]>([]);
  active = $state('');
  secondary = $state('');
  secondaryScroll = $state<Record<string, number>>({});
  directory = $state('/');
  searchRoot = $state('/');
  recentFiles = $state<string[]>([]);
  error = $state('');
  busy = $state(false);
  openingPath = $state('');
  treeRevision = $state(0);
  anchor = $state<AnchorTarget | null>(null);
  activeTab = $derived(this.tabs.find((tab) => tab.path === this.active));
  secondaryTab = $derived(this.tabs.find((tab) => tab.path === this.secondary));
  secondaryPosition = $derived(
    this.secondaryScroll[this.secondary] ?? this.secondaryTab?.scroll ?? 0,
  );
  private navigation = 0;
  private pendingReads: Record<string, Promise<FileData>> = {};
  canClose?: (path: string) => boolean;
  canChangeSource?: () => boolean;
  private readFile(source: Source, path: string): Promise<FileData> {
    const pending = this.pendingReads[path];
    if (pending) return pending;
    const read = source.read(path).finally(() => {
      if (this.pendingReads[path] === read) delete this.pendingReads[path];
    });
    this.pendingReads[path] = read;
    return read;
  }
  changeSource(source: Source) {
    if (this.source && this.source !== source && this.canChangeSource && !this.canChangeSource())
      return false;
    this.navigation++;
    this.pendingReads = {};
    this.source = source;
    this.tabs = [];
    this.active = '';
    this.secondary = '';
    this.secondaryScroll = {};
    this.anchor = null;
    this.directory = source.root;
    this.searchRoot = source.root;
    this.recentFiles = [];
    this.error = '';
    this.busy = false;
    this.treeRevision++;
    return true;
  }
  /** Select a source and its first document unless a newer source or navigation supersedes it. */
  async selectSource(source: Source) {
    if (!this.changeSource(source)) return;
    const request = this.navigation;
    try {
      const entries = await listDirectory(source, source.root);
      if (request !== this.navigation || source !== this.source) return;
      const first = entries.find((entry) => !entry.directory && isDocument(entry.path));
      if (first) await this.open(first.path);
    } catch (error) {
      if (request === this.navigation && source === this.source) this.error = String(error);
    }
  }
  async open(path: string, anchor = '', sourceOnly = false) {
    path = normalize(path);
    if (!isDocument(path)) {
      this.error = 'Open a Markdown, PDF, image, Typst, or LaTeX document.';
      return;
    }
    const request = ++this.navigation;
    this.anchor = null;
    const existing = this.tabs.find((tab) => tab.path === path);
    if (existing) {
      if (!sourceOnly) existing.companion = false;
      this.active = path;
      this.rememberFile(path);
      this.busy = false;
      this.anchor = anchor ? { id: anchor, request } : null;
      return;
    }
    const source = this.source;
    if (!source) return;
    this.busy = true;
    this.openingPath = path;
    try {
      let file =
        sourceOnly && source.readSource
          ? await source.readSource(path)
          : await this.readFile(source, path);
      if (request !== this.navigation || source !== this.source) return;
      if (sourceOnly && source.stamp && (isTypst(path) || isLatex(path))) {
        const currentStamp = await source.stamp(path);
        if (request !== this.navigation || source !== this.source) return;
        if (currentStamp.split('|', 1)[0] !== file.stamp) {
          throw new Error(
            'Document changed while it was opening. Reopen it to load the latest source.',
          );
        }
        file = { ...file, stamp: currentStamp };
      }
      const loaded = this.tabs.find((tab) => tab.path === path);
      if (!loaded) {
        this.tabs.push({
          path,
          text: file.text,
          bytes: file.bytes,
          stamp: file.stamp,
          scroll: 0,
          error: describeCompilationFailure(file.compilationError, false),
          compilationError: file.compilationError,
          retryCompilation: file.retryCompilation,
          companion: sourceOnly,
          revision: 0,
        });
      }
      this.active = path;
      this.rememberFile(path);
      this.anchor = anchor ? { id: anchor, request } : null;
      this.error = '';
    } catch (error) {
      if (request === this.navigation) this.error = String(error);
    } finally {
      if (request === this.navigation) this.busy = false;
    }
  }
  /** Open text without compiling a PDF, for preview attachments. */
  async openSource(path: string, anchor = '') {
    await this.open(path, anchor, true);
  }
  private rememberFile(path: string) {
    this.recentFiles = [path, ...this.recentFiles.filter((item) => item !== path)].slice(0, 20);
  }
  /** Load a tab without changing the active document, then show it in the split pane. */
  async openSecondary(path: string) {
    path = normalize(path);
    if (!isDocument(path)) {
      this.error = 'Open a Markdown, PDF, image, Typst, or LaTeX document.';
      return;
    }
    if (!this.tabs.some((tab) => tab.path === path)) {
      const source = this.source;
      if (!source) return;
      try {
        const file = await this.readFile(source, path);
        if (this.source !== source) return;
        if (!this.tabs.some((tab) => tab.path === path))
          this.tabs.push({
            path,
            text: file.text,
            bytes: file.bytes,
            stamp: file.stamp,
            scroll: 0,
            error: describeCompilationFailure(file.compilationError, false),
            compilationError: file.compilationError,
            retryCompilation: file.retryCompilation,
            revision: 0,
          });
      } catch (error) {
        this.error = String(error);
        return;
      }
    }
    const tab = this.tabs.find((item) => item.path === path);
    if (tab) tab.companion = false;
    this.secondary = path;
    this.rememberFile(path);
    this.error = '';
  }
  /** Queue a one-time heading command for the active preview, including repeated clicks. */
  navigateAnchor(id: string) {
    if (!this.active) return;
    this.busy = false;
    this.anchor = { id, request: ++this.navigation };
  }
  consumeAnchor(request: number) {
    if (this.anchor?.request === request) this.anchor = null;
  }
  close(path: string) {
    if (this.canClose && !this.canClose(path)) return;
    const index = this.tabs.findIndex((tab) => tab.path === path);
    this.tabs = this.tabs.filter((tab) => tab.path !== path);
    if (this.active === path) {
      this.navigation++;
      this.busy = false;
      this.anchor = null;
      this.active = this.tabs[Math.min(index, this.tabs.length - 1)]?.path || '';
    }
    if (this.secondary === path) this.secondary = '';
    delete this.secondaryScroll[path];
  }
  /** Retire the former companion tab while preserving tabs opened by the reader. */
  closeCompanion(path: string) {
    if (this.secondary !== path && this.tabs.some((tab) => tab.path === path && tab.companion))
      this.close(path);
  }
  setScroll(path: string, y: number) {
    const tab = this.tabs.find((tab) => tab.path === path);
    if (tab) tab.scroll = y;
  }
  setSecondaryScroll(path: string, y: number) {
    if (this.secondary === path) this.secondaryScroll[path] = y;
  }
  async showSource(path: string, reason: string) {
    const source = this.source;
    const tab = this.tabs.find((item) => item.path === path);
    if (!source?.readSource || !tab?.bytes || !(isTypst(path) || isLatex(path))) return;
    const previousBytes = tab.bytes;
    try {
      const file = await source.readSource(path);
      if (this.source !== source || !this.tabs.includes(tab) || tab.bytes !== previousBytes) return;
      tab.text = file.text;
      tab.bytes = undefined;
      tab.compilationError = `PDF preview failed. ${reason}`;
      tab.error = describeCompilationFailure(tab.compilationError, false);
      tab.retryCompilation = false;
      tab.revision++;
    } catch (error) {
      if (this.source === source && this.tabs.includes(tab))
        tab.error = `PDF preview failed. Could not read source. ${String(error)}`;
    }
  }
  async writeText(path: string, text: string): Promise<boolean> {
    const source = this.source;
    const tab = this.tabs.find((item) => item.path === path);
    if (!source?.write || !tab) {
      this.error = 'This document is read-only.';
      return false;
    }
    try {
      const file = await source.write(path, text, { text: tab.text, stamp: tab.stamp });
      tab.text = file.text;
      tab.bytes = file.bytes;
      tab.stamp = file.stamp;
      tab.revision++;
      tab.error = '';
      tab.failedCompilationStamp = undefined;
      this.error = '';
      return true;
    } catch (error) {
      this.error = String(error);
      return false;
    }
  }
  async refresh({ retryFailed = false }: { retryFailed?: boolean } = {}) {
    const source = this.source;
    if (!source) return;
    this.treeRevision++;
    const visiblePaths = [this.active, this.secondary].filter(
      (path, index, paths) => path && paths.indexOf(path) === index,
    );
    for (const path of visiblePaths) {
      const tab = this.tabs.find((tab) => tab.path === path);
      if (!tab) continue;
      try {
        const retry = tab.retryCompilation || (retryFailed && tab.compilationError);
        if (retry && isTypst(path)) traceStartupEvent('typst-refresh-retry');
        if (!retry && source.stamp) {
          const previousAttempt = tab.failedCompilationStamp ?? tab.stamp;
          if ((await source.stamp(path)) === previousAttempt) {
            tab.error = describeCompilationFailure(tab.compilationError, !!tab.bytes);
            continue;
          }
          if (isTypst(path)) traceStartupEvent('typst-refresh-stamp-mismatch');
        }
        const file = await this.readFile(source, path);
        if (source !== this.source || !this.tabs.includes(tab)) continue;
        // A failed compile after a successful one keeps the last PDF visible.
        // Track the attempted inputs separately from the retained PDF.
        if (tab.bytes && file.compilationError && !file.bytes) {
          tab.error = describeCompilationFailure(file.compilationError, true);
          tab.compilationError = file.compilationError;
          tab.retryCompilation = file.retryCompilation;
          tab.failedCompilationStamp = file.stamp;
          continue;
        }
        if (file.stamp !== tab.stamp || file.text !== tab.text || !!file.bytes !== !!tab.bytes) {
          tab.text = file.text;
          tab.bytes = file.bytes;
          tab.stamp = file.stamp;
          tab.revision++;
        }
        tab.failedCompilationStamp = undefined;
        tab.error = describeCompilationFailure(file.compilationError, false);
        tab.compilationError = file.compilationError;
        tab.retryCompilation = file.retryCompilation;
      } catch (error) {
        if (source === this.source)
          tab.error = `${isLatex(path) ? 'LaTeX refresh failed.' : 'File unavailable.'} Last preview retained. ${String(error)}`;
      }
    }
  }
}
