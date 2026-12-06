<script lang="ts">
  import { onMount } from 'svelte';
  import { Maximize2, Minimize2 } from '@lucide/svelte';
  import { buildImagePreviewFrame } from '../render/sandbox';
  import { displayPath, imageMimeType } from '../lib/paths';
  import type { Tab } from '../lib/workspace.svelte';

  const BYTES_PER_KIB = 1024;
  const BYTES_PER_MIB = 1024 * 1024;

  let { tab, theme }: { tab: Tab; theme: 'mocha' | 'latte' } = $props();

  const channel = crypto.getRandomValues(new Uint32Array(4)).join('-');

  let frame = $state<HTMLIFrameElement>();
  let srcdoc = $state('');
  let frameReady = $state(false);
  let dimensions = $state<{ width: number; height: number } | null>(null);
  let decodeFailed = $state(false);
  let actualSize = $state(false);

  const sizeLabel = $derived(tab.bytes ? formatBytes(tab.bytes.length) : '');

  function formatBytes(byteCount: number): string {
    return byteCount >= BYTES_PER_MIB
      ? `${(byteCount / BYTES_PER_MIB).toFixed(1)} MiB`
      : `${(byteCount / BYTES_PER_KIB).toFixed(1)} KiB`;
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
      } else if (message.type === 'info') {
        const { width, height } = message;
        const hasSize =
          typeof width === 'number' &&
          typeof height === 'number' &&
          Number.isFinite(width) &&
          Number.isFinite(height);
        dimensions = hasSize ? { width, height } : null;
        decodeFailed = false;
      } else if (message.type === 'error') {
        dimensions = null;
        decodeFailed = true;
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  // A theme change rebuilds the frame, so the ready handshake sends the image again.
  $effect(() => {
    srcdoc = buildImagePreviewFrame(theme, channel);
    frameReady = false;
  });

  $effect(() => {
    const bytes = tab.bytes;
    if (!frameReady || !bytes) return;
    dimensions = null;
    decodeFailed = false;
    frame?.contentWindow?.postMessage(
      { channel, type: 'image', bytes, mime: imageMimeType(tab.path) },
      '*',
    );
  });

  $effect(() => {
    if (frameReady)
      frame?.contentWindow?.postMessage({ channel, type: 'display', actualSize }, '*');
  });
</script>

<div class="preview-pane image-preview" aria-busy={!frameReady}>
  <header class="image-preview-bar">
    <span class="image-details" role="status">
      {#if decodeFailed}
        This image format cannot be displayed.
      {:else if dimensions}
        {dimensions.width} × {dimensions.height} px · {sizeLabel}
      {/if}
    </span>
    <button
      class="icon-button small"
      type="button"
      aria-pressed={actualSize}
      aria-label={actualSize ? 'Fit image to pane' : 'Show image at actual size'}
      title={actualSize ? 'Fit to pane' : 'Actual size'}
      onclick={() => (actualSize = !actualSize)}
    >
      {#if actualSize}<Minimize2 size={14} />{:else}<Maximize2 size={14} />{/if}
    </button>
  </header>
  {#if srcdoc}
    <iframe
      bind:this={frame}
      class="image-preview-frame"
      title="Image preview: {displayPath(tab.path)}"
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      {srcdoc}
    ></iframe>
  {/if}
</div>

<style>
  .image-preview {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--color-base-100);
  }
  .image-preview-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--color-base-300);
    font-size: 12px;
    color: var(--color-base-content);
  }
  .image-details {
    font-variant-numeric: tabular-nums;
    opacity: 0.8;
  }
  .image-preview-frame {
    flex: 1;
    width: 100%;
    min-height: 0;
    border: 0;
  }
</style>
