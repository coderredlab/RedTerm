<script lang="ts">
  import { gpuPanes, gpuStatus, retryFailedPanes } from "$lib/stores/gpu-status";
  import { settingsStore } from "$lib/stores/settings.svelte";

  const states = $derived([...gpuPanes.values()]);
</script>

<span id="wgpu-hint" role="status">
  {settingsStore.wgpuEnabled ? gpuStatus(states) : "Using Canvas"}
</span>
{#if settingsStore.wgpuEnabled && states.includes("fallback")}
  <button type="button" onclick={retryFailedPanes}>Retry GPU</button>
{/if}

<style>
  span {
    display: block;
    margin-top: 4px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--text-secondary);
  }

  button {
    appearance: none;
    align-self: flex-start;
    margin-top: 4px;
    padding: 6px 14px;
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    background: var(--bg-tertiary);
    color: var(--text-primary);
    font-size: 13px;
    cursor: pointer;
  }

  button:hover {
    background: var(--bg-secondary);
  }

  @media (pointer: coarse) {
    button {
      min-height: 44px;
    }
  }
</style>
