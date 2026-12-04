<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import DOMPurify from 'dompurify';
  import { renderLatexMathPreview, repairTypstMath, type ActiveMathSpan } from '../lib/editor-math';
  import { invokeHost } from '../lib/native';
  import { platform } from '../lib/platform';
  import { buildMathPreviewFrame } from '../render/sandbox';

  const TYPST_DEBOUNCE_MS = 180;
  const TYPST_CACHE_LIMIT = 64;
  const MIN_FRAME_WIDTH = 40;
  const MAX_FRAME_WIDTH = 720;
  const MIN_FRAME_HEIGHT = 24;
  const MAX_FRAME_HEIGHT = 240;

  let {
    span,
    path,
    theme,
    mathFont,
    typstPath,
    scale,
    onlayout,
  }: {
    span: ActiveMathSpan | null;
    path: string;
    theme: 'mocha' | 'latte';
    mathFont: string;
    typstPath: string;
    /** Card size as a percentage of the default size. */
    scale: number;
    /** Called when the card's size changes so the host can re-place it. */
    onlayout?: () => void;
  } = $props();

  const channel = `math-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  const typstCache = new Map<string, string>();

  let frame = $state<HTMLIFrameElement>();
  let srcdoc = $state('');
  let frameReady = $state(false);
  let frameWidth = $state(0);
  let frameHeight = $state(0);
  let renderedHtml = $state('');
  let renderedDisplay = $state(false);
  let stale = $state(false);
  let errorHint = $state('');
  // True while a Typst compile is queued or running; drives the thin progress sweep.
  let pending = $state(false);

  let typstTimer: ReturnType<typeof setTimeout> | undefined;
  let typstRequest = 0;
  let disposed = false;

  const textColor = $derived(theme === 'latte' ? '#4c4f69' : '#cdd6f4');
  const hasRendering = $derived(Boolean(renderedHtml));
  const showCard = $derived(Boolean(span) && (hasRendering || Boolean(errorHint)));

  function sanitizeKatex(html: string): string {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true, mathMl: true, svg: true },
    });
  }

  function sanitizeSvg(svg: string): string {
    return DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
    });
  }

  function rememberTypst(key: string, svg: string) {
    if (typstCache.has(key)) typstCache.delete(key);
    else if (typstCache.size >= TYPST_CACHE_LIMIT) {
      const oldest = typstCache.keys().next().value;
      if (oldest) typstCache.delete(oldest);
    }
    typstCache.set(key, svg);
  }

  function postRender() {
    if (!frameReady || !frame?.contentWindow) return;
    frame.contentWindow.postMessage(
      {
        channel,
        type: 'render',
        html: renderedHtml,
        display: renderedDisplay,
        theme,
        mathFont,
      },
      '*',
    );
  }

  function clampFrameSize(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }

  onMount(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame?.contentWindow) return;
      const message = event.data as {
        channel?: string;
        type?: string;
        width?: number;
        height?: number;
      } | null;
      if (!message || message.channel !== channel) return;
      if (message.type === 'ready') {
        frameReady = true;
        postRender();
      } else if (message.type === 'size') {
        if (typeof message.width === 'number')
          frameWidth = clampFrameSize(message.width, MIN_FRAME_WIDTH, MAX_FRAME_WIDTH);
        if (typeof message.height === 'number')
          frameHeight = clampFrameSize(message.height, MIN_FRAME_HEIGHT, MAX_FRAME_HEIGHT);
        onlayout?.();
      }
    };
    window.addEventListener('message', onMessage);
    void buildMathPreviewFrame(theme, mathFont, channel)
      .then((doc) => {
        if (!disposed) srcdoc = doc;
      })
      .catch((error: unknown) => {
        if (!disposed) errorHint = String(error);
      });
    return () => {
      window.removeEventListener('message', onMessage);
    };
  });

  onDestroy(() => {
    disposed = true;
    clearTimeout(typstTimer);
  });

  $effect(() => {
    const active = span;
    const activeColor = textColor;
    const activeTypstPath = typstPath;
    const activeDocPath = path;

    clearTimeout(typstTimer);
    pending = false;
    // Without a span the card fades out and keeps its last rendering, so the next entry
    // into math shows the formula immediately.
    if (!active) return;

    if (active.language === 'markdown' || active.language === 'latex') {
      const result = renderLatexMathPreview(active);
      if (result.ok) {
        renderedHtml = result.html ? sanitizeKatex(result.html) : '';
        renderedDisplay = active.display;
        stale = false;
        errorHint = '';
      } else {
        // Keep the last valid rendering visible while the formula is incomplete.
        stale = Boolean(renderedHtml);
        errorHint = result.error;
      }
      return;
    }

    // Typst math snippet compilation (desktop only, cached + debounced).
    const trimmed = active.source.trim();
    if (!trimmed) {
      renderedHtml = '';
      renderedDisplay = active.display;
      stale = false;
      errorHint = '';
      return;
    }

    const { repaired } = repairTypstMath(active.source, active.display);

    if (!platform.typst) {
      renderedHtml = '';
      stale = false;
      errorHint = 'Typst math preview requires the desktop app.';
      return;
    }

    const cacheKey = `${activeColor}\0${activeTypstPath}\0${repaired}`;
    const cached = typstCache.get(cacheKey);
    if (cached) {
      renderedHtml = cached;
      renderedDisplay = active.display;
      stale = false;
      errorHint = '';
      return;
    }

    const request = ++typstRequest;
    pending = true;
    typstTimer = setTimeout(() => {
      void invokeHost<string>('compile_typst_math', {
        expression: repaired,
        textColor: activeColor,
        typstPath: activeTypstPath || null,
        documentPath: activeDocPath || null,
      })
        .then((svg) => {
          if (disposed || request !== typstRequest) return;
          const clean = sanitizeSvg(svg);
          rememberTypst(cacheKey, clean);
          renderedHtml = clean;
          renderedDisplay = active.display;
          stale = false;
          errorHint = '';
          pending = false;
        })
        .catch((reason: unknown) => {
          if (disposed || request !== typstRequest) return;
          stale = Boolean(renderedHtml);
          errorHint = String(reason).split('\n')[0] || 'Could not render Typst math.';
          pending = false;
        });
    }, TYPST_DEBOUNCE_MS);
  });

  $effect(() => {
    void renderedHtml;
    void renderedDisplay;
    void theme;
    void mathFont;
    void frameReady;
    postRender();
  });
</script>

<div
  class="editor-math-popover"
  class:stale
  class:visible={showCard}
  style:zoom={scale / 100}
  role="region"
  aria-label="Math preview"
>
  {#if srcdoc}
    <iframe
      bind:this={frame}
      class="editor-math-frame"
      title="Rendered math preview"
      sandbox="allow-scripts"
      {srcdoc}
      hidden={!hasRendering}
      style:width={frameWidth ? `${frameWidth}px` : undefined}
      style:height={frameHeight ? `${frameHeight}px` : undefined}
    ></iframe>
  {/if}
  {#if errorHint && !hasRendering}
    <div class="editor-math-error" title={errorHint}>{errorHint}</div>
  {/if}
  {#if pending}
    <div class="editor-math-pending" aria-hidden="true"></div>
  {/if}
</div>

<style>
  .editor-math-popover {
    position: relative;
    box-sizing: border-box;
    max-width: min(720px, 90vw);
    /* Even inset, so the inner panel's corners stay concentric with the card's corners. */
    padding: 6px;
    border-radius: 12px;
    /* A touch lighter than the base surface so the card and its pointer read against the editor. */
    background: color-mix(in srgb, var(--color-base-200) 94%, var(--color-base-content));
    box-shadow:
      0 10px 28px rgba(0, 0, 0, 0.4),
      0 2px 6px rgba(0, 0, 0, 0.25);
    pointer-events: none;
    opacity: 0;
    visibility: hidden;
    transform: translateY(-4px);
    transition:
      opacity 140ms ease,
      transform 140ms ease,
      visibility 0s linear 140ms;
  }
  .editor-math-popover.visible {
    opacity: 1;
    visibility: visible;
    transform: none;
    transition:
      opacity 140ms ease,
      transform 140ms ease,
      visibility 0s;
  }
  /* Points back at the closing delimiter line the card is anchored to. */
  .editor-math-popover::before {
    content: '';
    position: absolute;
    top: -6px;
    left: 18px;
    width: 10px;
    height: 10px;
    background: inherit;
    transform: rotate(45deg);
  }
  .editor-math-popover.stale {
    opacity: 0.55;
  }
  .editor-math-pending {
    height: 2px;
    margin: 0 6px;
    border-radius: 2px;
    background: linear-gradient(90deg, transparent, var(--color-primary), transparent);
    background-size: 200% 100%;
    animation: editor-math-sweep 1.2s linear infinite;
  }
  @keyframes editor-math-sweep {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: -100% 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .editor-math-pending {
      animation: none;
      opacity: 0.5;
    }
  }
  .editor-math-frame {
    display: block;
    max-width: 100%;
    border: 0;
    border-radius: 6px;
    background: var(--color-base-100);
    transition:
      width 140ms ease,
      height 140ms ease;
  }
  .editor-math-frame[hidden] {
    display: none;
  }
  .editor-math-error {
    padding: 4px 8px;
    font-size: 11.5px;
    color: var(--color-error, #f38ba8);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
