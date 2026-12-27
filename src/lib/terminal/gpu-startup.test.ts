// @ts-ignore Bun provides the test runner.
import { expect, test } from "bun:test";
import { GpuFrameVerificationError } from "./gpu-errors";
import { createGpuSurface } from "./wgpu-surface";

const painter = { background: () => 0, paint() {}, lost() {} };
type Create = Parameters<typeof createGpuSurface>[2];
const good = [0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255];

function fixture(pixels = good) {
  const attempts: HTMLCanvasElement[] = [];
  let releases = 0, losses = 0;
  const canvas = {
    width: 1200, height: 900,
    cloneNode: () => ({
      dataset: {}, style: {}, addEventListener() {}, removeEventListener() {}, remove() {},
      getContext: (name: string) => name === "webgl2" ? {
        isContextLost: () => false,
        getExtension: () => ({ loseContext() { losses++; } }),
      } : null,
      ownerDocument: {
        createElement: () => ({
          getContext: () => ({
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray(pixels) }),
          }),
        }),
      },
    }),
  } as unknown as HTMLCanvasElement;
  const create: Create = async (target, webgpu) => {
    attempts.push(target);
    if (webgpu) throw Error("WebGPU unavailable");
    expect([target.width, target.height, target.style.display]).toEqual([2, 2, "none"]);
    return {
      tile() {}, writeCells() {}, draw() {}, drawCached() {}, releaseCache() {},
      free() { releases++; },
    };
  };
  return { canvas, create, attempts, releases: () => releases, losses: () => losses };
}

test("the startup probe uses a detached surface and releases the WebGL context exactly once", async () => {
  const f = fixture();
  const gpu = await createGpuSurface(f.canvas, painter, f.create);
  expect(gpu.backend).toBe("WebGL 2");
  expect(gpu.active).toBeFalse();
  expect([f.canvas.width, f.canvas.height]).toEqual([1200, 900]);
  gpu.destroy();
  gpu.destroy();
  expect(f.releases()).toBe(1);
  expect(f.losses()).toBe(1);
  expect(f.attempts.at(-1)?.width).toBe(0);
});

test("an opaque blank, missing glyph or inverted probe cannot replace Canvas", async () => {
  for (const pixels of [
    [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
    [255, 0, 0, 255, ...good.slice(4)],
    [...good.slice(8), ...good.slice(0, 8)],
    good.map(() => 0),
  ]) {
    const f = fixture(pixels);
    await expect(createGpuSurface(f.canvas, painter, f.create)).rejects.toThrow(GpuFrameVerificationError);
    expect(f.releases()).toBe(1);
    expect(f.losses()).toBe(1);
  }
});

test("a closed pane releases a late adapter without trying another backend", async () => {
  const f = fixture();
  const request = new AbortController();
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const open = createGpuSurface(f.canvas, painter, async (target, _webgpu, regions) => {
    calls++;
    await held;
    return f.create(target, false, regions);
  }, request.signal);
  request.abort();
  await expect(open).rejects.toThrow("cancelled");
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(calls).toBe(1);
  expect(f.releases()).toBe(1);
});

test("an already closed pane never requests a device", async () => {
  const f = fixture();
  const request = new AbortController();
  request.abort();
  await expect(createGpuSurface(f.canvas, painter, f.create, request.signal)).rejects.toThrow("cancelled");
  expect(f.attempts).toHaveLength(0);
});

test("an unresponsive adapter times out and a late result is discarded", async () => {
  const f = fixture();
  const timers: (() => void)[] = [];
  const original = globalThis.setTimeout;
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    globalThis.setTimeout = ((task: () => void) => timers.push(task)) as unknown as typeof setTimeout;
    const open = createGpuSurface(f.canvas, painter, async (...args) => {
      await held;
      return f.create(...args);
    });
    expect(timers).toHaveLength(1);
    timers[0]();
    await expect(open).rejects.toThrow("timed out");
  } finally {
    globalThis.setTimeout = original;
    if (oldNavigator) Object.defineProperty(globalThis, "navigator", oldNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
  resume();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.releases()).toBe(1);
});

test("a validated WebGPU frame wins, a bad bitmap falls back on a fresh WebGL canvas", async () => {
  const bindings = ["navigator", "createImageBitmap"].map(name =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const device = Object.assign(new EventTarget(), { lost: new Promise<void>(() => {}) });
  let closed = 0;
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { gpu: {} } });
    for (const valid of [true, false]) {
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        value: async () => ({ width: valid ? 2 : 0, height: 2, close() { closed++; } }),
      });
      const f = fixture();
      const gpu = await createGpuSurface(f.canvas, painter, async (target, webgpu, regions) => {
        if (webgpu) {
          Object.defineProperty(target, "getContext", {
            value: () => ({ getConfiguration: () => ({ device }) }),
          });
        }
        return f.create(target, false, regions);
      });
      expect(gpu.backend).toBe(valid ? "WebGPU" : "WebGL 2");
      expect(f.attempts).toHaveLength(valid ? 1 : 2);
      if (!valid) {
        expect(f.attempts[0]).not.toBe(f.attempts[1]);
        expect(f.attempts[0].width).toBe(0);
        expect(f.releases()).toBe(1);
      }
      gpu.destroy();
      expect(f.releases()).toBe(f.attempts.length);
    }
    expect(closed).toBe(2);
  } finally {
    for (const [name, descriptor] of bindings) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
