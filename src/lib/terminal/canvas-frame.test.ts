// @ts-ignore Bun provides this module at test time; the app has no Bun types.
import { expect, test } from "bun:test";
import { GpuFrameVerificationError } from "./gpu-errors";
import { AnsiParser } from "./ansi-parser";
import { CanvasRenderer } from "./CanvasRenderer";
import { drawPowerline } from "./powerline";

test("Powerline separators use cell edges even with fractional coordinates", () => {
  for (const [index, char] of [..."\ue0b0\ue0b1\ue0b2\ue0b3"].entries()) {
    const points: number[][] = [];
    const point = (x: number, y: number) => points.push([x, y]);
    const ctx = {
      getTransform: () => ({ a: 4, d: 2, e: 0, f: 0 }), beginPath() {}, closePath() {}, fill() {}, moveTo: point, lineTo: point,
    } as unknown as CanvasRenderingContext2D;
    expect(drawPowerline(ctx, char, 3.25, 1.5, 9.5, 28)).toBe(true);
    const base = index < 2 ? 3.25 : 12.75;
    expect(points.slice(0, 3)).toEqual([[base, 1.5], [16 - base, 15.5], [base, 29.5]]);
    expect(points.length).toBe(index % 2 ? 6 : 3);
    expect(drawPowerline(ctx, "한", 0, 0, 10, 20)).toBe(false);
  }
});

test("scaled Powerline separators stay inside the rounded cell edges", () => {
  const points: number[][] = [];
  const point = (x: number, y: number) => points.push([x, y]);
  const ctx = {
    getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }), beginPath() {}, closePath() {}, fill() {},
    moveTo: point, lineTo: point,
  } as unknown as CanvasRenderingContext2D;
  expect(drawPowerline(ctx, "\ue0b1", 10, 10, 7 / 15, 20 / 15)).toBe(true);
  expect(points).toHaveLength(0);
  expect(drawPowerline(ctx, "\ue0b3", 10, 10, 1, 1)).toBe(true);
  expect(points).toHaveLength(6);
  for (const [x, y] of points) {
    expect(x >= 10 && x <= 11 && y >= 10 && y <= 11).toBe(true);
  }
});

function textFrameFixture(cols = 10, recordRows = true) {
  const parser = new AnsiParser(cols, 24);
  parser.write(Array(24).fill("x").join("\r\n"));
  const renderer = Object.create(CanvasRenderer.prototype) as CanvasRenderer;
  const drawn: number[] = [];
  const clips: number[][] = [];
  const spans: number[][] = [];
  const noop = () => {};
  const ctx = {
    save: noop, restore: noop, fillRect: noop, clearRect: noop, translate: noop,
    resetTransform: noop, setTransform: noop, beginPath: noop, clip: noop,
    rect(...args: number[]) { clips.push(args); },
    getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
  };
  const copies: number[][] = [];
  const cursors: number[][] = [];
  Object.assign(renderer, {
    cols, canvas: { width: cols * 10, height: 480 }, dpr: 1, charWidth: 10, charHeight: 20,
    config: { horizontalPadding: 0, fontSize: 14, defaultBg: "#000" },
    protectedImageCacheIds: new Set(), wideCharCache: new Map(), ctx,
    visibleCtx: {
      drawImage(_source: unknown, ...args: number[]) { copies.push(args); },
      fillRect(...args: number[]) { cursors.push(args); },
    },
    updateAnimatedImageTimer: noop,
  });
  if (recordRows) Object.assign(renderer, {
    drawRowBackground: noop,
    drawRowText(row: number, cells: unknown[], from = 0, to = cells.length) {
      drawn.push(row);
      spans.push([row, from, Math.min(to, cells.length)]);
    },
  });
  function frame(offset = 0, col = 2, row = 2) {
    drawn.length = 0;
    clips.length = spans.length = 0;
    const start = parser.getScrollbackLength();
    renderer.drawTextFrame(parser.getFullBuffer(), start, start + 24, offset, start, parser.getDirtyRows());
    renderer.drawCursor(col, row);
    renderer.endDraw();
    parser.clearDirtyRows();
    return [...drawn];
  }
  return { parser, renderer, frame, copies, cursors, clips, spans, ctx };
}

test("a spinner repaints a narrow region with device-aligned edges and neighboring glyphs", () => {
  const { parser, renderer, frame, clips, spans } = textFrameFixture(100);
  Object.assign(renderer, { dpr: 1.25, charWidth: 8.25, config: { horizontalPadding: 8 } });
  frame();
  parser.write("\x1b[10;41H⣽");
  expect(frame()).toEqual([7, 8, 9, 10, 11]);
  expect(clips).toEqual([[402, 200, 51, 75]]);
  expect(spans).toEqual([7, 8, 9, 10, 11].map(row => [row, 35, 46]));
  parser.write("\x1b[10;41H\x1b[31m⣽");
  frame();
  expect(clips).toEqual([[402, 200, 51, 75]]);
  parser.write("\x1b[10;41H⣽");
  frame();
  expect(clips).toEqual([]);
});

test("overlapping rows share column bounds, distant rows keep separate edge clips", () => {
  const { parser, frame, clips, spans } = textFrameFixture(100);
  frame();
  parser.write("\x1b[19;100HZ\x1b[5;7HA\x1b[3;1HB");
  frame();
  expect(clips).toEqual([[0, 20, 90, 100], [970, 340, 30, 60]]);
  expect(spans).toContainEqual([2, 0, 12]);
  expect(spans).toContainEqual([18, 94, 100]);
});

test("nearby rows changing at opposite ends skip the middle columns in a single frame", () => {
  const { parser, frame, clips, spans, copies } = textFrameFixture(100);
  frame();
  const output = "\x1b[11;96H⣽\x1b[10;6H2";
  parser.write(output);
  frame();
  expect(clips).toEqual([[30, 160, 50, 60], [930, 180, 50, 60]]);
  expect(spans).toContainEqual([9, 0, 11]);
  expect(spans).toContainEqual([10, 90, 100]);
  expect(spans.every(([, from, to]) => to <= 11 || from >= 90)).toBe(true);
  expect(copies).toHaveLength(2);
  parser.write(output);
  expect(frame()).toEqual([]);
  expect(copies).toHaveLength(2);
});

test("each cluster of nearby changes keeps its own column bounds after a split", () => {
  const { parser, frame, clips } = textFrameFixture(100);
  frame();
  parser.write("\x1b[8;10HA\x1b[9;11HB\x1b[10;85HC\x1b[11;86HD");
  frame();
  expect(clips).toEqual([[70, 120, 60, 80], [820, 160, 60, 80]]);
  parser.write("\x1b[8;1H\x1b[2K\x1b[9;1H\x1b[2K\x1b[10;1H\x1b[2K\x1b[11;1H\x1b[2K");
  frame();
  expect(clips).toHaveLength(2);
});

test("replacing the second cell of a wide glyph covers its original leading cell", () => {
  const { parser, frame, clips, spans } = textFrameFixture(100);
  parser.write("\x1b[10;41H한");
  frame();
  parser.write("\x1b[10;42Hx");
  frame();
  expect(clips).toHaveLength(1);
  const [x, , width] = clips[0];
  expect(x).toBeLessThanOrEqual(400);
  expect(x + width).toBeGreaterThanOrEqual(420);
  expect(spans[0][1]).toBeLessThan(40);
  expect(spans[0][2]).toBeGreaterThan(42);
});

test("a clip through a neighboring decoration expands on the affected side", () => {
  const { parser, frame, clips } = textFrameFixture(100);
  parser.write("\x1b[9;37H\x1b[4m한\x1b[m");
  frame();
  parser.write("\x1b[10;41Hx");
  frame();
  expect(clips).toEqual([[0, 160, 430, 60]]);
  parser.write("\x1b[9;37H  \x1b[11;44H\x1b[9mZ\x1b[m");
  frame();
  parser.write("\x1b[10;41Hy");
  frame();
  expect(clips).toEqual([[380, 160, 620, 60]]);
});

test("partial text and background runs keep absolute column coordinates", () => {
  const { parser, frame, ctx } = textFrameFixture(100, false);
  const glyphs: number[] = [];
  const fills: number[][] = [];
  Object.assign(ctx, {
    fillText(_char: string, x: number) { glyphs.push(x); },
    fillRect(...args: number[]) { fills.push(args); },
  });
  parser.write("\x1b[10;1H\x1b[44m" + "a".repeat(100));
  frame();
  glyphs.length = fills.length = 0;
  parser.write("\x1b[10;41Hb");
  frame();
  expect(glyphs).toEqual(Array.from({ length: 11 }, (_, i) => 355 + i * 10));
  expect(fills).toEqual([[380, 160, 50, 60], [350, 180, 110, 20]]);
});

test("plain text repaints only affected rows and invalidates on viewport changes", () => {
  const { parser, renderer, frame, copies } = textFrameFixture();
  expect(frame()).toHaveLength(24);
  renderer.hideCursor();
  expect(copies).toHaveLength(2);
  parser.write("\x1b[10;1HZ");
  const changed = frame();
  expect(changed).toContain(9);
  expect(changed.length).toBeLessThan(24);
  expect(frame()).toEqual([]);
  expect(frame(0.25)).toHaveLength(24);
  renderer.clear();
  expect(frame(0.25)).toHaveLength(24);
});

test("the last scrollback row can change even when the visible rows stay identical", () => {
  const { parser, frame } = textFrameFixture();
  parser.setMaxScrollback(1);
  parser.write("\x1b[1;1Hz\x1b[24;1H\r\nx");
  expect(parser.getScrollbackLength()).toBe(1);
  frame();
  parser.write("\r\nx");
  expect(parser.getScrollbackLength()).toBe(1);
  expect(frame()).toContain(-1);
  parser.write("\r\nx");
  expect(frame()).toEqual([]);
  parser.write("\x1b[1;1Hq");
  expect(frame()).toContain(-1);
});

test("distant writes skip middle rows and identical output needs no canvas copy", () => {
  const { parser, renderer, frame, copies } = textFrameFixture();
  frame();
  const output = "\x1b[23;1HB\x1b[2;1HA";
  parser.write(output);
  expect(frame()).toEqual([0, 1, 2, 3, 20, 21, 22, 23]);
  expect(copies).toHaveLength(2);
  parser.write(output);
  expect(frame()).toEqual([]);
  parser.markAllDirty();
  expect(frame()).toEqual([]);
  parser.write("\x1b[31m");
  expect(frame()).toEqual([]);
  expect(copies).toHaveLength(2);
  parser.write("\x1b[2;1HA");
  expect(frame()).toContain(1);
  expect(copies).toHaveLength(3);
  renderer.updateConfig({ defaultBg: "#123456" });
  expect(frame()).toHaveLength(24);
});

test("cursor movement and blinking restore only the covered device pixels", () => {
  const { renderer, frame, copies, cursors } = textFrameFixture();
  Object.assign(renderer, { dpr: 1.25, charWidth: 8.25 });
  frame(0.25, 1, 0);
  expect(frame(0.25, 1, 0)).toEqual([]);
  expect(cursors).toHaveLength(1);
  expect(frame(0.25, 2, 1)).toEqual([]);
  expect(copies).toEqual([[0, 0], [10, 0, 11, 25, 10, 0, 11, 25]]);
  renderer.blinkCursor(false, 2, 1);
  expect(copies[2]).toEqual([20, 24, 11, 26, 20, 24, 11, 26]);
  renderer.hideCursor();
  expect(copies).toHaveLength(3);
  renderer.blinkCursor(true, 2, 1);
  expect(cursors).toHaveLength(3);
  expect(copies).toHaveLength(3);
});

test("new OSC 66 content bypasses the retained plain text frame", () => {
  const { parser, renderer, frame } = textFrameFixture();
  const plain = () => renderer.isPlainText(parser.getFullBuffer(), 0, 24, 0, parser.getDirtyRows());
  expect(plain()).toBe(true);
  frame();
  parser.write("\x1b[3;1H\x1b]66;s=2;AB\x07");
  expect(plain()).toBe(false);
});

test("direct drawing saves and restores just the cursor when a distant row changes", () => {
  const { parser, renderer, frame, copies, cursors } = textFrameFixture();
  const saved: number[][] = [];
  const scratch = { width: 0, height: 0 };
  const contexts = renderer as unknown as { ctx: object; visibleCtx: object };
  Object.assign(contexts.visibleCtx, contexts.ctx, {
    fillRect: (...args: number[]) => { cursors.push(args); },
  });
  Object.assign(renderer, {
    dpr: 1.25, charWidth: 8.25, offscreen: scratch, ctx: contexts.visibleCtx,
    cursorBackup: { drawImage(_source: unknown, ...args: number[]) { saved.push(args); } },
  });
  frame(0.25, 1, 0);
  expect(copies).toEqual([]);
  expect(saved).toEqual([[10, 0, 11, 25, 0, 0, 11, 25]]);
  expect(scratch).toEqual({ width: 11, height: 25 });
  parser.write("\x1b[18;1HZ");
  expect(frame(0.25, 1, 0)).toContain(17);
  expect(copies).toEqual([[0, 0, 11, 25, 10, 0, 11, 25]]);
  expect(saved.length).toBe(2);
  frame(0.25, 1, 0);
  expect(saved.length).toBe(2);
  renderer.blinkCursor(false, 1, 0);
  expect(copies[1]).toEqual(copies[0]);
  renderer.blinkCursor(true, 2, 1);
  expect(saved[2]).toEqual([20, 24, 11, 26, 0, 0, 11, 26]);
  renderer.hideCursor();
  expect(copies[2]).toEqual([0, 0, 11, 26, 20, 24, 11, 26]);
});

test("disabling wgpu tears down a patch once and repaints the full Canvas viewport", () => {
  const { frame, renderer } = textFrameFixture(80);
  frame();
  expect(frame()).toEqual([]);
  let releases = 0;
  let redraws = 0;
  Object.assign(renderer, {
    gpuEnabled: true, gpuGeneration: 2,
    gpu: { active: true, destroy() { releases++; } },
    config: { horizontalPadding: 0, fontSize: 14, defaultBg: "#000", onImageLoad() { redraws++; } },
  });
  renderer.setGpuEnabled(false);
  renderer.setGpuEnabled(false);
  expect(renderer.gpuReady).toBe(false);
  expect(renderer.hasTextFrame()).toBe(false);
  expect(releases).toBe(1);
  expect(redraws).toBe(1);
  expect(frame()).toHaveLength(24);
});

test("switching off cancels GPU initialization and permits an explicit retry after loss", () => {
  const { renderer } = textFrameFixture(80);
  const state = Object.assign(renderer as object, {
    gpuEnabled: true, gpuGeneration: 8, gpuStarting: true, gpuFailed: true,
    suspended: true, config: { onImageLoad() { throw Error("hidden tab painted"); } },
  });
  renderer.setGpuEnabled(false);
  expect(state.gpuGeneration).toBe(9);
  expect(state.gpuStarting).toBe(false);
  renderer.setGpuEnabled(true);
  expect(state.gpuFailed).toBe(false);
  expect(state.gpuStarting).toBe(false);
  expect(renderer.gpuReady).toBe(false);
});

test("a pane sized before its first intersection starts the renderer once at the final size", () => {
  const { renderer } = textFrameFixture();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const canvas = { style: {}, width: 0, height: 0 };
  let starts = 0;
  Object.assign(renderer, {
    canvas, offscreen: {}, imageCache: new Map(), animatedImageTimer: null, gpuGeneration: 0,
  });
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { devicePixelRatio: 1.25 } });
    renderer.suspend();
    renderer.setGpuEnabled(true);
    Object.assign(renderer, { startGpu() { starts++; } });
    renderer.resize(800, 480, 80, 24);
    renderer.resize(900, 520, 90, 26);
    expect([canvas.width, canvas.height, starts]).toEqual([0, 0, 0]);
    expect(renderer.resume()).toBeTrue();
    expect(renderer.resume()).toBeFalse();
    expect([canvas.width, canvas.height, starts]).toEqual([1125, 650, 1]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("only incorrect probe pixels get one retry at startup, while Canvas keeps painting", () => {
  const { renderer, frame } = textFrameFixture();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const warn = console.warn;
  const states: (string | null)[] = [];
  const timers: (() => void)[] = [];
  const fixture = renderer as unknown as { failGpu(error: Error): void };
  Object.assign(renderer, {
    gpuEnabled: true, gpuGeneration: 1,
    config: {
      horizontalPadding: 0, fontSize: 14, defaultBg: "#000",
      onGpuState(state: string | null) { states.push(state); },
    },
    startGpu() { fixture.failGpu(new GpuFrameVerificationError()); },
  });
  try {
    console.warn = () => {};
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      setTimeout(task: () => void, delay: number) {
        expect(delay).toBe(1500);
        return timers.push(task);
      },
    } });
    fixture.failGpu(new Error("WebGL unavailable"));
    expect(states.at(-1)).toBe("fallback");
    expect(timers).toHaveLength(0);
    renderer.retryGpu();
    expect(states.at(-1)).toBe("recovering");
    expect(frame()).toHaveLength(24);
    expect(timers).toHaveLength(1);
    timers.shift()!();
    expect(states.at(-1)).toBe("fallback");
    expect(timers).toHaveLength(0);
    expect(frame()).toHaveLength(24);
  } finally {
    console.warn = warn;
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("a runtime GPU error restores Canvas, retries once, and stays on Canvas after a second error", () => {
  const { renderer, frame } = textFrameFixture(80);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const warn = console.warn;
  const timers = new Map<number, () => void>();
  const states: (string | null)[] = [];
  let opened = 0, released = 0, redraws = 0;
  const device = {
    active: true,
    blink() { throw Error("test loss"); },
    destroy() { released++; },
  };
  Object.assign(renderer, {
    gpuEnabled: true, gpuGeneration: 1, gpu: device,
    startGpu() {
      opened++;
      Object.assign(renderer, { gpu: device });
    },
    config: {
      horizontalPadding: 0, fontSize: 14, defaultBg: "#000",
      onGpuState(state: string | null) { states.push(state); },
      onImageLoad() { redraws++; },
    },
  });
  try {
    console.warn = () => {};
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      setTimeout(task: () => void, delay: number) {
        expect(delay).toBeGreaterThan(0);
        timers.set(1, task);
        return 1;
      },
      clearTimeout(id: number) { timers.delete(id); },
    } });
    renderer.blinkCursor(false, 0, 0);
    expect(states.at(-1)).toBe("recovering");
    expect(renderer.gpuReady).toBeFalse();
    expect(frame()).toHaveLength(24);
    const retry = timers.get(1)!;
    timers.clear();
    retry();
    expect(renderer.gpuReady).toBeTrue();
    renderer.blinkCursor(false, 0, 0);
    expect(states.at(-1)).toBe("fallback");
    expect(renderer.gpuReady).toBeFalse();
    expect(timers.size).toBe(0);
    expect([opened, released, redraws]).toEqual([1, 2, 2]);
    renderer.retryGpu();
    renderer.retryGpu();
    expect(opened).toBe(2);
    renderer.blinkCursor(false, 0, 0);
    expect(timers.size).toBe(1);
    renderer.setGpuEnabled(false);
    expect(timers.size).toBe(0);
    expect(states.at(-1)).toBeNull();
  } finally {
    console.warn = warn;
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("retained Canvas narrows sizing checks and keeps earlier edits across disjoint column writes", () => {
  const { parser, renderer, frame } = textFrameFixture(104);
  frame();
  parser.write("\x1b[3;81Hx");
  const row = parser.getFullBuffer()[2];
  let reads = 0;
  const first = row[0];
  Object.defineProperty(row, 0, { get() { reads++; return first; } });
  expect(renderer.isPlainText(parser.getFullBuffer(), 0, 24, 0, parser.getDirtyRows())).toBeTrue();
  expect(frame()).toContain(2);
  expect(reads).toBe(0);
  parser.write("\x1b[3;15Hy");
  expect(frame()).toContain(2);
  parser.write("\x1b[3;81Hx");
  expect(frame()).toEqual([]);
  parser.write("\x1b[3;81H\x1b]66;s=2;C\x07");
  expect(renderer.isPlainText(parser.getFullBuffer(), 0, 24, 0, parser.getDirtyRows())).toBeFalse();
});
