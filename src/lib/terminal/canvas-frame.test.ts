// @ts-ignore Bun provides this module at test time; the app has no Bun types.
import { expect, test } from "bun:test";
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

function textFrameFixture() {
  const parser = new AnsiParser(10, 24);
  parser.write(Array(24).fill("x").join("\r\n"));
  const renderer = Object.create(CanvasRenderer.prototype) as CanvasRenderer;
  const drawn: number[] = [];
  const noop = () => {};
  const ctx = {
    save: noop, restore: noop, fillRect: noop, clearRect: noop, translate: noop,
    resetTransform: noop, setTransform: noop, beginPath: noop, rect: noop, clip: noop,
    getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
  };
  const copies: number[][] = [];
  const cursors: number[][] = [];
  Object.assign(renderer, {
    canvas: { width: 100, height: 480 }, dpr: 1, charWidth: 10, charHeight: 20,
    config: { horizontalPadding: 0 }, protectedImageCacheIds: new Set(), ctx,
    visibleCtx: {
      drawImage(_source: unknown, ...args: number[]) { copies.push(args); },
      fillRect(...args: number[]) { cursors.push(args); },
    },
    drawRowBackground: noop, drawRowText: (row: number) => drawn.push(row),
    updateAnimatedImageTimer: noop,
  });
  function frame(offset = 0, col = 2, row = 2) {
    drawn.length = 0;
    const start = parser.getScrollbackLength();
    renderer.drawTextFrame(parser.getFullBuffer(), start, start + 24, offset, start, parser.getDirtyRows());
    renderer.drawCursor(col, row);
    renderer.endDraw();
    parser.clearDirtyRows();
    return [...drawn];
  }
  return { parser, renderer, frame, copies, cursors };
}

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
