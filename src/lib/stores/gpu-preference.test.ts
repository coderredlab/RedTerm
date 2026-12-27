// @ts-ignore Bun provides the test runner.
import { expect, test } from "bun:test";
import { readGpuPreference, useGpu } from "./gpu-preference";
import { gpuPanes, gpuStatus, retryFailedPanes } from "./gpu-status";

test("an absent renderer setting follows the build without forcing a persisted choice", () => {
  const preference = readGpuPreference(undefined);
  for (const defaultOn of [true, false]) {
    expect(useGpu(true, preference, defaultOn)).toBe(defaultOn);
    expect(useGpu(false, preference, defaultOn)).toBeFalse();
  }
  expect(JSON.stringify({ wgpuEnabled: preference })).toBe("{}");
});

test("explicit choices survive upgrades and disabled builds cannot enable wgpu", () => {
  for (const value of [true, false]) {
    for (const defaultOn of [true, false]) {
      expect(useGpu(true, readGpuPreference(value), defaultOn)).toBe(value);
      expect(useGpu(false, readGpuPreference(value), defaultOn)).toBeFalse();
    }
  }
  for (const value of [1, "on", "true", "false", null, []]) {
    expect(useGpu(true, readGpuPreference(value), true)).toBeFalse();
  }
});

test("a manual retry visits each failed pane once without touching healthy or recovering panes", () => {
  const calls: number[] = [];
  try {
    for (const [index, state] of (["WebGL 2", "fallback", "recovering", "fallback", "WebGPU"] as const).entries()) {
      const retry = () => {
        calls.push(index);
        gpuPanes.delete(retry);
        gpuPanes.set(retry, "starting");
      };
      gpuPanes.set(retry, state);
    }
    expect(gpuStatus([...gpuPanes.values()])).toContain("Canvas (2)");
    retryFailedPanes();
    retryFailedPanes();
    expect(calls).toEqual([1, 3]);
    expect(gpuStatus([...gpuPanes.values()])).toContain("WebGL 2 ready");
  } finally {
    gpuPanes.clear();
  }
});
