import { SvelteMap } from "svelte/reactivity";

export type GpuState = "starting" | "WebGPU" | "WebGL 2" | "recovering" | "fallback";

// Track only visible, enabled panes. A temporary Canvas frame for selection
// or inline images does not mean a device has failed.
export const gpuPanes = new SvelteMap<() => void, GpuState>();

export function gpuStatus(states: GpuState[]): string {
  if (!states.length) return "Uses wgpu when available, with Canvas as a fallback.";
  const labels: Record<GpuState, string> = {
    starting: "Checking GPU…",
    WebGPU: "WebGPU ready",
    "WebGL 2": "WebGL 2 ready",
    recovering: "Using Canvas while the GPU reconnects…",
    fallback: "GPU unavailable, using Canvas",
  };
  return [...new Set(states)].map(state => {
    const count = states.filter(s => s === state).length;
    return states.length === 1 ? labels[state] : labels[state] + " (" + count + ")";
  }).join(" · ");
}

export function retryFailedPanes() {
  for (const [retry, state] of [...gpuPanes]) {
    if (state === "fallback") retry();
  }
}
