import { describe, expect, it } from 'vitest';
import { listDirectory } from '../src/lib/directories';
import { Workspace } from '../src/lib/workspace.svelte';
import type { Entry, FileData, Source } from '../src/lib/types';
function memorySource(): { source: Source; files: Map<string, FileData> } {
  const files = new Map([
    ['/a.md', { text: '# First', stamp: '1' }],
    ['/b.md', { text: '# Second', stamp: '1' }],
  ]);
  const get = (path: string) => {
    const file = files.get(path);
    if (!file) throw new Error('Deleted');
    return file;
  };
  return {
    files,
    source: {
      label: 'test',
      root: '/',
      live: true,
      async list() {
        return [...files.keys()].map((path) => ({ path, name: path.slice(1), directory: false }));
      },
      async stamp(path) {
        return get(path).stamp;
      },
      async read(path) {
        return { ...get(path) };
      },
      async asset() {
        return new Uint8Array();
      },
    },
  };
}
describe('workspace navigation and live updates', () => {
  it('tracks a pending document until it finishes or navigation changes', async () => {
    const { source } = memorySource();
    const read = source.read;
    let finish!: (file: FileData) => void;
    source.read = (path) =>
      path === '/slow.typ' ? new Promise((resolve) => (finish = resolve)) : read(path);
    const workspace = new Workspace();
    workspace.changeSource(source);
    const pending = workspace.open('/slow.typ');
    expect(workspace.busy).toBe(true);
    expect(workspace.openingPath).toBe('/slow.typ');
    await workspace.open('/a.md');
    expect(workspace.busy).toBe(false);
    finish({ text: 'late', stamp: '1' });
    await pending;
    expect(workspace.active).toBe('/a.md');
    expect(workspace.busy).toBe(false);
  });
  it('deduplicates concurrent reads of the same document', async () => {
    const { source } = memorySource();
    const read = source.read;
    let reads = 0;
    let finish!: (file: FileData) => void;
    source.read = (path) => {
      if (path !== '/paper.tex') return read(path);
      reads++;
      return new Promise((resolve) => (finish = resolve));
    };
    const workspace = new Workspace();
    workspace.changeSource(source);
    const first = workspace.open('/paper.tex');
    const second = workspace.open('/paper.tex');
    expect(reads).toBe(1);
    finish({ text: '', stamp: '1', bytes: Uint8Array.of(1) });
    await Promise.all([first, second]);
    expect(reads).toBe(1);
    expect(workspace.tabs).toHaveLength(1);
  });
  it('opens source text without compiling a PDF', async () => {
    const { source, files } = memorySource();
    files.set('/paper.typ', { text: '= Hello', stamp: '1' });
    let compiled = 0;
    let sourceReads = 0;
    source.read = async (path) => {
      if (path === '/paper.typ') compiled++;
      return { ...files.get(path)! };
    };
    source.readSource = async (path) => {
      sourceReads++;
      return { ...files.get(path)! };
    };
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.openSource('/paper.typ');
    expect(sourceReads).toBe(1);
    expect(compiled).toBe(0);
    expect(workspace.activeTab?.text).toBe('= Hello');
    expect(workspace.activeTab?.bytes).toBeUndefined();
  });
  it('stores the complete compiler stamp when opening source-only Typst', async () => {
    const { source, files } = memorySource();
    files.set('/paper.typ', { text: '= Hello', stamp: '1' });
    source.readSource = async (path) => ({ ...files.get(path)! });
    source.stamp = async () => '1|/usr/bin/typst';
    let compiledReads = 0;
    source.read = async (path) => {
      compiledReads++;
      return { ...files.get(path)! };
    };
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.openSource('/paper.typ');
    await workspace.refresh();
    expect(workspace.activeTab?.stamp).toBe('1|/usr/bin/typst');
    expect(compiledReads).toBe(0);
  });
  it('retires only tabs opened by the companion', async () => {
    const { source, files } = memorySource();
    files.set('/chapter.typ', { text: '= Chapter', stamp: '1' });
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/a.md');
    await workspace.openSource('/a.md');
    await workspace.openSource('/chapter.typ');
    await workspace.openSource('/b.md');
    workspace.closeCompanion('/a.md');
    workspace.closeCompanion('/chapter.typ');
    expect(workspace.tabs.map(({ path }) => path)).toEqual(['/a.md', '/b.md']);

    await workspace.open('/b.md');
    await workspace.openSource('/a.md');
    workspace.closeCompanion('/b.md');
    expect(workspace.tabs.map(({ path }) => path)).toEqual(['/a.md', '/b.md']);
  });

  it('keeps recently opened files in order and clears them when the source changes', async () => {
    const workspace = new Workspace();
    workspace.changeSource(memorySource().source);
    await workspace.open('/a.md');
    await workspace.open('/b.md');
    await workspace.open('/a.md');
    expect(workspace.recentFiles).toEqual(['/a.md', '/b.md']);
    workspace.changeSource(memorySource().source);
    expect(workspace.recentFiles).toEqual([]);
  });
  it('retries failed compilation and switches from source back to the PDF', async () => {
    const { source, files } = memorySource();
    files.set('/paper.typ', {
      text: '#let x = 1',
      stamp: '1',
      compilationError: 'Compiler unavailable',
      retryCompilation: true,
    });
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/paper.typ');
    expect(workspace.activeTab).toMatchObject({
      text: '#let x = 1',
      error: 'Compiler unavailable Showing source.',
    });
    files.set('/paper.typ', { text: '', stamp: '1', bytes: Uint8Array.of(1, 2) });
    await workspace.refresh();
    expect(workspace.activeTab).toMatchObject({
      bytes: Uint8Array.of(1, 2),
      error: '',
      revision: 1,
    });
  });

  it('keeps the last PDF and waits after cancellation or failure at the same stamp', async () => {
    const { source, files } = memorySource();
    const pdf = Uint8Array.of(1);
    const path = '/paper.tex';
    const read = source.read;
    let builds = 0;
    source.read = async (path) => {
      builds++;
      return read(path);
    };
    files.set(path, { text: '', stamp: '1', bytes: pdf });
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open(path);
    files.set(path, { text: 'source', stamp: '2', compilationError: 'Compilation cancelled.' });
    await workspace.refresh();
    await workspace.refresh();
    expect(builds).toBe(2);
    expect(workspace.activeTab?.bytes).toEqual(pdf);
    expect(workspace.activeTab?.error).toContain('Compilation cancelled.');

    files.set(path, { text: 'broken', stamp: '3', compilationError: 'Compilation failed.' });
    await workspace.refresh();
    await workspace.refresh();
    expect(builds).toBe(3);
    expect(workspace.activeTab?.bytes).toEqual(pdf);

    const repaired = Uint8Array.of(2);
    files.set(path, { text: '', stamp: '3', bytes: repaired });
    await workspace.refresh({ retryFailed: true });
    expect(builds).toBe(4);
    expect(workspace.activeTab?.bytes).toEqual(repaired);
    expect(workspace.activeTab?.error).toBe('');
  });

  it('retains the last compiled preview when a refresh fails to compile', async () => {
    const { source, files } = memorySource();
    files.set('/paper.typ', {
      text: '= Native Typst',
      stamp: '1',
      bytes: Uint8Array.of(1, 2),
    });
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/paper.typ');
    files.set('/paper.typ', {
      text: '#let broken =',
      stamp: '2',
      compilationError: 'Compilation failed. Syntax error',
      retryCompilation: true,
    });
    await workspace.refresh();
    expect(workspace.activeTab).toMatchObject({
      text: '= Native Typst',
      bytes: Uint8Array.of(1, 2),
      error: expect.stringContaining('Last preview retained'),
      retryCompilation: true,
      revision: 0,
    });
    files.set('/paper.typ', { text: '', stamp: '3', bytes: Uint8Array.of(3, 4) });
    await workspace.refresh();
    expect(workspace.activeTab).toMatchObject({
      bytes: Uint8Array.of(3, 4),
      error: '',
      revision: 1,
    });
  });
  it('does not add a secondary tab after the source changes', async () => {
    const { source } = memorySource();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = source.read.bind(source);
    source.read = async (path) => {
      if (path === '/b.md') await gate;
      return read(path);
    };
    const workspace = new Workspace();
    workspace.changeSource(source);
    const opening = workspace.openSecondary('/b.md');
    workspace.changeSource(memorySource().source);
    release();
    await opening;
    expect(workspace.tabs).toEqual([]);
    expect(workspace.secondary).toBe('');
  });
  it('deduplicates concurrent main and secondary opens of the same path', async () => {
    const { source } = memorySource();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = source.read.bind(source);
    let reads = 0;
    source.read = async (path) => {
      reads++;
      if (path === '/b.md') await gate;
      return read(path);
    };
    const workspace = new Workspace();
    workspace.changeSource(source);
    const main = workspace.open('/b.md');
    const secondary = workspace.openSecondary('/b.md');
    release();
    await Promise.all([main, secondary]);
    expect(workspace.tabs.filter((tab) => tab.path === '/b.md')).toHaveLength(1);
    expect(workspace.active).toBe('/b.md');
    expect(workspace.secondary).toBe('/b.md');
    expect(reads).toBeGreaterThanOrEqual(1);
  });
  it('shows source when the PDF renderer fails', async () => {
    const { source, files } = memorySource();
    files.set('/paper.tex', { text: '', stamp: '1', bytes: Uint8Array.of(1) });
    source.readSource = async () => ({ text: '\\section{Hello}', stamp: '1' });
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/paper.tex');
    await workspace.showSource('/paper.tex', 'Renderer unavailable');
    expect(workspace.activeTab).toMatchObject({
      text: '\\section{Hello}',
      bytes: undefined,
      error: expect.stringContaining('Renderer unavailable'),
    });
    await workspace.refresh();
    expect(workspace.activeTab?.error).toContain('Renderer unavailable');
  });
  it('loads a document in the secondary pane without changing the active tab', async () => {
    const { source } = memorySource();
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/a.md');
    await workspace.openSecondary('/b.md');
    expect(workspace.active).toBe('/a.md');
    expect(workspace.secondary).toBe('/b.md');
    expect(workspace.tabs.map((tab) => tab.path)).toEqual(['/a.md', '/b.md']);
    expect(workspace.activeTab?.text).toBe('# First');
  });
  it('keeps each split pane position independently and clears it when the tab closes', async () => {
    const { source } = memorySource();
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/a.md');
    workspace.setScroll('/a.md', 300);
    workspace.secondary = '/a.md';
    expect(workspace.secondaryPosition).toBe(300);
    workspace.setSecondaryScroll('/a.md', 900);
    workspace.setScroll('/a.md', 400);
    expect(workspace.activeTab?.scroll).toBe(400);
    expect(workspace.secondaryPosition).toBe(900);
    workspace.close('/a.md');
    await workspace.open('/a.md');
    workspace.secondary = '/a.md';
    expect(workspace.secondaryPosition).toBe(0);
  });
  it('refreshes changed documents and retains scroll and stale preview on deletion', async () => {
    const { source, files } = memorySource();
    const workspace = new Workspace();
    await workspace.changeSource(source);
    await workspace.open('/a.md');
    workspace.setScroll('/a.md', 300);
    files.set('/a.md', { text: '# Changed', stamp: '2' });
    await workspace.refresh();
    expect(workspace.tabs[0]).toMatchObject({ text: '# Changed', revision: 1, scroll: 300 });
    await workspace.refresh();
    expect(workspace.tabs[0].revision).toBe(1);
    files.delete('/a.md');
    await workspace.refresh();
    expect(workspace.tabs[0].error).toContain('File unavailable');
    expect(workspace.tabs[0].text).toBe('# Changed');
  });
  it('keeps the latest user navigation when an earlier read completes late', async () => {
    const { source } = memorySource();
    const workspace = new Workspace();
    await workspace.changeSource(source);
    await workspace.open('/a.md');
    let complete!: (file: FileData) => void;
    source.read = () => new Promise((resolve) => (complete = resolve));
    const pending = workspace.open('/b.md');
    await workspace.open('/a.md');
    complete({ text: '# Late', stamp: '1' });
    await pending;
    expect(workspace.active).toBe('/a.md');
    expect(workspace.tabs).toHaveLength(1);
    expect(workspace.busy).toBe(false);
  });
  it('cancels pending navigation when the active tab is closed', async () => {
    const { source } = memorySource();
    const workspace = new Workspace();
    workspace.changeSource(source);
    await workspace.open('/a.md');
    let complete!: (file: FileData) => void;
    source.read = () => new Promise((resolve) => (complete = resolve));
    const pending = workspace.open('/b.md');
    workspace.close('/a.md');
    expect(workspace.busy).toBe(false);
    complete({ text: '# Late', stamp: '1' });
    await pending;
    expect(workspace.active).toBe('');
    expect(workspace.tabs).toHaveLength(0);
  });
  it('invalidates pending reads when switching sources and closes split tabs coherently', async () => {
    const { source } = memorySource();
    const workspace = new Workspace();
    await workspace.changeSource(source);
    await workspace.open('/a.md');
    await workspace.open('/b.md');
    workspace.secondary = '/a.md';
    workspace.close('/a.md');
    expect(workspace.secondary).toBe('');
    expect(workspace.active).toBe('/b.md');
    let complete!: (file: FileData) => void;
    source.read = () => new Promise((resolve) => (complete = resolve));
    const pending = workspace.open('/late.md');
    await workspace.changeSource(memorySource().source);
    complete({ text: '# Late', stamp: '1' });
    await pending;
    expect(workspace.tabs).toHaveLength(0);
    expect(workspace.busy).toBe(false);
  });
});

it('ignores late folder selection results after a newer source or document is selected', async () => {
  const { source: slowSource } = memorySource();
  const { source: newSource } = memorySource();
  let complete!: (entries: Entry[]) => void;
  slowSource.list = () => new Promise((resolve) => (complete = resolve));
  const workspace = new Workspace();
  const oldSelection = workspace.selectSource(slowSource);
  await workspace.selectSource(newSource);
  complete([{ name: 'b.md', path: '/b.md', directory: false }]);
  await oldSelection;
  expect(workspace.source).toBe(newSource);
  expect(workspace.active).toBe('/a.md');

  const pendingSelection = workspace.selectSource(slowSource);
  await workspace.open('/a.md');
  complete([{ name: 'b.md', path: '/b.md', directory: false }]);
  await pendingSelection;
  expect(workspace.active).toBe('/a.md');
  expect(workspace.tabs).toHaveLength(1);
});

it('ignores errors from obsolete source selections', async () => {
  const { source } = memorySource();
  let fail!: (error: Error) => void;
  source.list = () => new Promise((_, reject) => (fail = reject));
  const workspace = new Workspace();
  const selection = workspace.selectSource(source);
  await workspace.selectSource(memorySource().source);
  fail(new Error('Old folder became inaccessible'));
  await selection;
  expect(workspace.error).toBe('');
  expect(workspace.active).toBe('/a.md');
});

it('uses one tab identity for equivalent paths and clears heading targets on navigation', async () => {
  const workspace = new Workspace();
  await workspace.changeSource(memorySource().source);
  await workspace.open('/notes/.././a.md', 'section');
  expect(workspace.active).toBe('/a.md');
  expect(workspace.anchor?.id).toBe('section');
  await workspace.open('/a.md');
  expect(workspace.tabs).toHaveLength(1);
  expect(workspace.anchor).toBeNull();
  workspace.navigateAnchor('section');
  const firstRequest = workspace.anchor!.request;
  workspace.navigateAnchor('section');
  expect(workspace.anchor!.request).toBeGreaterThan(firstRequest);
  workspace.consumeAnchor(firstRequest);
  expect(workspace.anchor).not.toBeNull();
  workspace.consumeAnchor(workspace.anchor!.request);
  expect(workspace.anchor).toBeNull();
  workspace.navigateAnchor('section');
  workspace.close('/a.md');
  expect(workspace.anchor).toBeNull();
});

it('coalesces slow directory polling and retries after a completed listing', async () => {
  const { source } = memorySource();
  let reads = 0;
  let complete!: (value: []) => void;
  source.list = () => {
    reads++;
    return new Promise((resolve) => (complete = resolve));
  };
  const first = listDirectory(source, '/');
  const second = listDirectory(source, '/');
  expect(first).toBe(second);
  expect(reads).toBe(1);
  complete([]);
  await first;
  const next = listDirectory(source, '/');
  expect(reads).toBe(2);
  complete([]);
  await next;
});

it('retains an unavailable split document with its own error state', async () => {
  const { source, files } = memorySource();
  const workspace = new Workspace();
  await workspace.changeSource(source);
  await workspace.open('/a.md');
  await workspace.open('/b.md');
  workspace.secondary = '/a.md';
  files.delete('/a.md');
  await workspace.refresh();
  expect(workspace.secondaryTab?.error).toContain('File unavailable');
  expect(workspace.secondaryTab?.text).toBe('# First');
  expect(workspace.activeTab?.error).toBe('');
});

it('opens PDF and Typst tabs, refreshes binary previews, and retains them on compilation errors', async () => {
  const { source, files } = memorySource();
  const first = Uint8Array.of(1, 2, 3);
  files.set('/paper.pdf', { text: '', bytes: first, stamp: '1' });
  files.set('/paper.typ', { text: '', bytes: first, stamp: '1' });
  const workspace = new Workspace();
  workspace.changeSource(source);
  await workspace.open('/paper.pdf', 'page=2');
  expect(workspace.activeTab?.bytes).toEqual(first);
  expect(workspace.anchor?.id).toBe('page=2');
  await workspace.open('/paper.typ');
  workspace.setScroll('/paper.typ', 500);
  files.set('/paper.typ', { text: '', bytes: Uint8Array.of(4, 5), stamp: '2' });
  await workspace.refresh();
  expect(workspace.activeTab).toMatchObject({
    bytes: Uint8Array.of(4, 5),
    scroll: 500,
    revision: 1,
  });
  files.delete('/paper.typ');
  await workspace.refresh();
  expect(workspace.activeTab?.error).toContain('Last preview retained');
  expect(workspace.activeTab?.bytes).toEqual(Uint8Array.of(4, 5));
  await workspace.open('/unsupported.txt');
  expect(workspace.error).toContain('Markdown, PDF, image, Typst, or LaTeX');
  expect(workspace.active).toBe('/paper.typ');
});

it('honors guards before closing tabs or switching sources', async () => {
  const first = memorySource().source;
  const second = memorySource().source;
  const workspace = new Workspace();
  workspace.changeSource(first);
  await workspace.open('/a.md');
  workspace.canClose = () => false;
  workspace.close('/a.md');
  expect(workspace.active).toBe('/a.md');
  workspace.canChangeSource = () => false;
  await workspace.selectSource(second);
  expect(workspace.source).toBe(first);
  expect(workspace.active).toBe('/a.md');
  workspace.canClose = () => true;
  workspace.close('/a.md');
  expect(workspace.active).toBe('');
});
