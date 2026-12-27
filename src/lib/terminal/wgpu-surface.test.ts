// @ts-ignore Bun supplies this module at test time.
import { expect, test } from 'bun:test';
import { AnsiParser } from './ansi-parser';
import { WgpuSurface } from './wgpu-surface';

function fixture(cols = 8, rows = 3, device?: EventTarget & { lost: Promise<unknown> }) {
  let failures = 0;
  let alpha = 255;
  const ownerDocument = { createElement: () => ({ getContext: () => ctx }) };
  const calls: { first: number; count: number; words: number; grid: number[] }[] = [];
  const patches: number[][] = [];
  const uploads: { first: number; words: number[] }[] = [];
  const copies: number[][] = [];
  const tiles: number[][] = [];
  let disposed = 0;
  const glyphs: string[] = [];
  const origin = { left: 0, top: 0 };
  const target = {
    parentElement: { getBoundingClientRect: () => origin },
    ownerDocument, dataset: { renderer: 'wgpu-webgl2' }, style: { display: 'none' }, width: 0, height: 0, isConnected: true,
    addEventListener() {}, removeEventListener() {}, remove() {},
  } as unknown as HTMLCanvasElement;
  const ctx = {
    canvas: { width: 120, height: 80 }, resetTransform() {}, clearRect() {}, setTransform() {},
    drawImage() {},
    getImageData(_x: number, _y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      if (w === 1 && h === 1) {
        data[3] = alpha;
        return { data };
      }
      data.set([1, 2, 3, 255], (2 * w + 1) * 4);
      data.set([4, 5, 6, 128], (3 * w + 2) * 4);
      return { data };
    },
  };
  const base = {
    dataset: {}, style: { display: '', width: '320px', height: '120px' }, width: 320, height: 120,
    getContext: () => ({
      save() {}, resetTransform() {}, restore() {},
      drawImage(c: HTMLCanvasElement, x: number, y: number) {
        copies.push([x, y, c.width, c.height]);
      },
    }),
    ownerDocument,
  } as unknown as HTMLCanvasElement;
  const gpu = new WgpuSurface(base, target, {
    tile(x, y, w, h, bytes) { tiles.push([x, y, w, h, ...bytes]); },
    writeCells(first, data) { uploads.push({ first, words: [...data] }); },
    draw(grid, _bg, count, first, data) {
      if (data.length) uploads.push({ first: grid[7] + first, words: [...data] });
      calls.push({ first, count, words: data.length, grid: [...grid] });
    },
    drawCached(grid, _bg, count, first, data, batch) {
      patches.push([...batch]);
      if (data.length) uploads.push({ first: grid[7] + first, words: [...data] });
      calls.push({ first, count, words: data.length, grid: [...grid] });
    },
    releaseCache() {},
    free() { disposed++; },
  }, {
    paint(_ctx, cell) { glyphs.push(cell.char); },
    background: () => 0x120202, lost() { failures++; },
  }, device, true);
  const parser = new AnsiParser(cols, rows);
  const metrics = { dpr: 1, width: 7, height: 20, padding: 8, background: 0, cursor: 0xabcdef };
  function paint(start = parser.getScrollbackLength(), offset = 0) {
    const result = gpu.paint(parser.getFullBuffer(), start, start + rows, parser.getScrollbackLength(),
      parser.getDirtyRows(), offset, metrics, null);
    if (result) parser.clearDirtyRows();
    return result;
  }
  return { gpu, calls, patches, uploads, copies, tiles, parser, paint, base, target, glyphs, metrics, origin,
    setAlpha(value: number) { alpha = value; }, failures: () => failures, disposed: () => disposed };
}

test('wgpu retains the grid, uploads one changed cell and skips identical writes', () => {
  const { calls, parser, paint, glyphs } = fixture();
  parser.write('한글 aa');
  expect(paint()).toBeTrue();
  expect(calls[0].words).toBe(8 * 3 * 4);
  expect(glyphs).toEqual(['한', '글', 'a']);
  parser.write('\r한글 aa');
  paint();
  expect(calls).toHaveLength(1);
  parser.write('\x1b[2;4Hx');
  paint();
  expect(calls[1]).toMatchObject({ first: 11, count: 24, words: 4 });
});

test('cursor-only frames use uniforms, and returning from a 2D frame repaints all rows', () => {
  const { calls, gpu, base, target, paint, parser, disposed } = fixture();
  paint();
  gpu.blink({ x: 9, y: 10, width: 7, height: 20 });
  expect(calls[1].words).toBe(0);
  expect(calls[1].grid.slice(8, 12)).toEqual([9, 10, 7, 20]);
  gpu.hide();
  expect(base.style.display).toBe('');
  expect(target.style.display).toBe('none');
  parser.write('a');
  parser.clearDirtyRows();
  paint();
  expect(calls[2].words).toBe(24 * 4);
  expect(base.style.display).toBe('none');
  gpu.destroy();
  gpu.destroy();
  expect(disposed()).toBe(1);
  expect(base.style.display).toBe('');
});

test('history, fractional scroll, and font changes invalidate retained geometry', () => {
  const { calls, gpu, paint, parser, glyphs } = fixture(5, 2);
  parser.write('a\r\nb\r\nc');
  paint();
  paint(0);
  paint(0, 0.5);
  expect(calls[2].grid[5]).toBe(-0.5);
  expect(glyphs).toEqual(['b', 'c', 'a']);
  gpu.invalidate();
  paint();
  expect(glyphs.slice(-2)).toEqual(['b', 'c']);
  expect(calls.every(c => c.words === 10 * 4)).toBeTrue();
});

test('unsafe or incomplete grids leave presentation to the existing renderer', () => {
  const { base, gpu, paint, calls } = fixture();
  base.width = 0;
  expect(paint()).toBeFalse();
  expect(gpu.active).toBeFalse();
  expect(calls).toHaveLength(0);
});

test('the glyph atlas packs nontransparent bounds and preserves pixel order', () => {
  const { paint, parser, tiles } = fixture();
  parser.write('xx');
  paint();
  expect(tiles).toEqual([[0, 0, 2, 2, 1, 2, 3, 255, 0, 0, 0, 0, 0, 0, 0, 0, 4, 5, 6, 128]]);
});

async function withSnapshot(check: (closed: () => number) => Promise<void>, reject = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  let closed = 0;
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: async (canvas: HTMLCanvasElement) => {
      if (reject) throw Error('Bitmap capture unsupported');
      return { width: canvas.width, height: canvas.height, close: () => closed++ };
    },
  });
  try {
    await check(() => closed);
  } finally {
    if (original) Object.defineProperty(globalThis, 'createImageBitmap', original);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
}

function repeatedWrites() {
  const f = fixture(40, 6);
  f.paint();
  for (const ch of 'abc') {
    f.parser.write('\x1b[3;10H' + ch);
    f.paint();
  }
  return f;
}

test('snapshot once, include overhang and drop the overlay on a large change', () =>
  withSnapshot(async closed => {
    const { paint, parser, calls, copies, base, target } = repeatedWrites();
    expect(copies).toHaveLength(0);
    await Promise.resolve();
    expect(closed()).toBe(1);
    expect(copies).toEqual([[0, 0, 320, 120]]);
    expect(base.style.display).toBe('none');
    parser.write('\x1b[3;10H한');
    paint();
    expect(base.style.display).toBe('block');
    const left = parseFloat(target.style.left), top = parseFloat(target.style.top);
    expect(left).toBeLessThan(8 + 9 * 7);
    expect(left + target.width).toBeGreaterThan(8 + 11 * 7);
    expect(top).toBeLessThan(40);
    expect(top + target.height).toBeGreaterThan(60);
    expect(target.width * target.height).toBeLessThan(320 * 120 / 5);
    expect(calls.at(-1)?.grid.slice(4, 6)).toEqual([8 - left, -top]);
    parser.write('\x1b[1;1HX\x1b[6;40HY');
    paint();
    expect(calls.at(-1)?.grid.slice(0, 2)).toEqual([320, 120]);
    expect(target.style.position).toBe('');
    expect(base.style.display).toBe('none');
    expect(copies).toHaveLength(1);
  }));

test('cursor motion and blink cover old positions until the next full frame', () =>
  withSnapshot(async () => {
    const { paint, calls, gpu, base, target } = fixture(40, 6);
    paint();
    const a = { x: 67.25, y: 45.5, width: 7, height: 20 };
    gpu.blink(a);
    gpu.blink(null);
    gpu.blink(a);
    await Promise.resolve();
    gpu.blink({ ...a, x: 90 });
    expect([target.style.left, target.style.top, target.width, target.height]).toEqual(['67px', '45px', 30, 21]);
    expect(calls.at(-1)?.grid.slice(8, 12)).toEqual([23, 0.5, 7, 20]);
    gpu.blink(null);
    expect(calls.at(-1)?.grid.slice(0, 2)).toEqual([30, 21]);
    expect(calls.at(-1)?.words).toBe(0);
    gpu.hide();
    expect(base.style.display).toBe('');
    paint();
    expect(calls.at(-1)?.grid.slice(0, 2)).toEqual([320, 120]);
  }));

test('superseded captures cannot overwrite a new frame or an inactive pane', () =>
  withSnapshot(async closed => {
    const current = repeatedWrites();
    const inactive = repeatedWrites();
    const resized = repeatedWrites();
    const destroyed = repeatedWrites();
    current.parser.write('x');
    current.paint();
    inactive.gpu.hide();
    resized.gpu.invalidate();
    destroyed.gpu.destroy();
    await Promise.resolve();
    expect(closed()).toBe(4);
    for (const f of [current, inactive, resized, destroyed]) expect(f.copies).toHaveLength(0);
    current.parser.write('y');
    current.paint();
    expect(current.target.width).toBe(320);
  }));

test('unsupported bitmap capture keeps rendering directly on the full wgpu surface', () =>
  withSnapshot(async () => {
    const { paint, gpu, parser, copies, target } = repeatedWrites();
    await Promise.resolve();
    parser.write('x');
    paint();
    expect(copies).toHaveLength(0);
    expect(gpu.active).toBeTrue();
    expect(target.width).toBe(320);
  }, true));

test('a transparent capture never replaces the last good GPU frame', () =>
  withSnapshot(async closed => {
    const f = repeatedWrites();
    f.setAlpha(0);
    await Promise.resolve();
    expect(closed()).toBe(1);
    expect(f.copies).toHaveLength(0);
    f.parser.write('d');
    f.paint();
    expect(f.target.width).toBe(f.base.width);
    expect(f.base.style.display).toBe('none');
  }));

test('an old rejected capture after a resize cannot disable future patches', () =>
  withSnapshot(async closed => {
    const goodCapture = globalThis.createImageBitmap;
    let reject!: (error: Error) => void;
    globalThis.createImageBitmap = () => new Promise<ImageBitmap>((_, fail) => { reject = fail; });
    const f = repeatedWrites();
    f.gpu.invalidate();
    reject(Error('old canvas was resized'));
    await Promise.resolve();
    globalThis.createImageBitmap = goodCapture;
    await new Promise(resolve => setTimeout(resolve, 1050));
    for (const ch of 'defg') {
      f.parser.write('\x1b[3;10H' + ch);
      f.paint();
    }
    await Promise.resolve();
    expect(closed()).toBe(1);
    f.parser.write('z');
    f.paint();
    expect(f.target.width).toBeLessThan(f.base.width);
  }));

test('WebGPU loss triggers fallback once, including while the pane is idle', async () => {
  let lose!: () => void;
  const device = Object.assign(new EventTarget(), {
    lost: new Promise<void>(resolve => { lose = resolve; }),
  });
  const live = fixture(8, 3, device);
  const stale = fixture(8, 3, device);
  live.paint();
  stale.paint();
  stale.gpu.destroy();
  lose();
  await Promise.resolve();
  expect(live.failures()).toBe(1);
  expect(stale.failures()).toBe(0);
  device.dispatchEvent(new Event('uncapturederror'));
  expect(live.failures()).toBe(1);
  expect(stale.failures()).toBe(0);
  live.gpu.destroy();
});

test('fractional DPR patches align to CSS pixels and avoid a resampled base', () =>
  withSnapshot(async () => {
    for (const width of [320, 319]) {
      const f = fixture(40, 6);
      f.metrics.dpr = 1.25;
      f.base.style.width = width + 'px';
      f.base.width = Math.round(width * 1.25);
      f.base.height = 150;
      f.paint();
      for (const ch of 'abcde') {
        f.parser.write('\x1b[3;10H' + ch);
        f.paint();
        await Promise.resolve();
      }
      if (width === 319) {
        expect(f.copies).toHaveLength(0);
        expect(f.target.width).toBe(f.base.width);
      } else {
        expect(f.target.width).toBeLessThan(f.base.width);
        for (const key of ['left', 'top', 'width', 'height'] as const) {
          const css = parseFloat(f.target.style[key]);
          expect(Number.isInteger(css)).toBeTrue();
          expect(Number.isInteger(css * 1.25)).toBeTrue();
        }
        f.origin.left = 1;
        f.parser.write('f');
        f.paint();
        expect(f.target.width).toBe(f.base.width);
        expect(f.base.style.display).toBe('none');
      }
    }
  }));

test('separated updates skip the widest clean span but present a single frame', () => {
  const { parser, paint, calls, uploads } = fixture(104, 6);
  paint();
  parser.write('\x1b[1;2HA\x1b[1;8HB\x1b[5;2HC\x1b[5;3HD');
  paint();
  expect(calls).toHaveLength(2);
  expect(uploads.map(u => [u.first, u.words.length / 4])).toEqual([
    [0, 624], [1, 7], [417, 2],
  ]);
  const patched = uploads[0].words.slice();
  for (const span of uploads.slice(1)) patched.splice(span.first * 4, span.words.length, ...span.words);
  const clean = fixture(104, 6);
  clean.parser.write('\x1b[1;2HA\x1b[1;8HB\x1b[5;2HC\x1b[5;3HD');
  clean.paint();
  expect(patched).toEqual(clean.uploads[0].words);
});

test('deleting a glyph clears its old negative bearing without covering adjacent rows', () =>
  withSnapshot(async () => {
    const f = repeatedWrites();
    await Promise.resolve();
    f.parser.write('\x1b[3;10H ');
    f.paint();
    // The test glyph starts three device pixels to the left of its cell.
    expect(parseFloat(f.target.style.left)).toBeLessThanOrEqual(8 + 9 * 7 - 3);
    expect(f.target.height).toBeLessThan(2 * 20);
    expect(parseFloat(f.target.style.top)).toBeLessThanOrEqual(40 - 3);
  }));

test('incremental line growth amortizes surface resizing and keeps the last cell covered', () =>
  withSnapshot(async () => {
    const f = repeatedWrites();
    await Promise.resolve();
    const sizes = new Set<number>();
    for (let i = 0; i < 8; i++) {
      f.parser.write('X');
      f.paint();
      sizes.add(f.target.width);
      expect(parseFloat(f.target.style.left) + f.target.width).toBeGreaterThanOrEqual(8 + (11 + i) * 7);
      expect(f.target.width * f.target.height).toBeLessThan(f.base.width * f.base.height / 5);
    }
    expect(sizes.size).toBeLessThanOrEqual(3);
  }));

test('a dense frame stays contiguous even if it contains a short clean gap', () => {
  const f = fixture(100, 4);
  f.paint();
  f.parser.write('\x1b[1;2Ha\x1b[2;2Hb\x1b[3;2Hc\x1b[4;2Hd');
  f.paint();
  expect(f.uploads).toHaveLength(2);
  expect(f.uploads[1].first).toBe(1);
  expect(f.uploads[1].words.length).toBe(301 * 4);
});

test('cell records pack the background, atlas extent and signed overhang into 16 bytes', () => {
  const f = fixture();
  f.parser.write('ab');
  f.paint();
  const words = f.uploads[0].words;
  // Ink starts at (1, 2) relative to the scratch image with (4, 5) padding.
  expect(words.slice(4, 8)).toEqual([0x120202, 2, (2 << 16) | 2, 0xfffdfffd]);
  expect(words.slice(8, 12)).toEqual([0x120202, 0, 0, 0]);
});

test('scrolling advances the GPU window and includes edits made before the scroll', () => {
  const f = fixture(8, 4);
  f.parser.write('A\r\nB\r\nC\r\nD');
  f.paint();
  f.parser.write('X\r\nE');
  f.paint();
  // D became DX before the bottom line was added.
  expect(f.calls[1].grid[7]).toBe(8);
  expect(f.calls[1]).toMatchObject({ count: 32, first: 17, words: 15 * 4 });
  f.parser.write('\r\nF\r\nG');
  f.paint();
  expect(f.calls[2].grid[7]).toBe(24);
  expect(f.calls[2]).toMatchObject({ first: 16, words: 16 * 4 });
  f.gpu.blink({ x: 0, y: 60, width: 7, height: 20 });
  expect(f.calls[3].grid[7]).toBe(24);
  expect(f.calls[3].words).toBe(0);

  const vertex = new Uint32Array(56 * 4);
  for (const upload of f.uploads) vertex.set(upload.words, upload.first * 4);
  f.gpu.hide();
  f.paint();
  expect(f.calls[4].grid[7]).toBe(0);
  expect([...vertex.subarray(24 * 4)]).toEqual(f.uploads.at(-1)?.words);
});

test('scrolling at the history limit offsets both sparse writes and drops any previous patch', () =>
  withSnapshot(async () => {
    const f = fixture(100, 6);
    f.parser.setMaxScrollback(0);
    f.paint();
    for (const ch of 'abcd') {
      f.parser.write('\x1b[3;10H' + ch);
      f.paint();
      await Promise.resolve();
    }
    expect(f.base.style.display).toBe('block');
    f.parser.write('\x1b[6;1H\r\nZ');
    f.paint();
    expect(f.base.style.display).toBe('none');
    expect(f.calls.at(-1)?.grid[7]).toBe(100);
    expect(f.calls.at(-1)?.words).toBe(100 * 4);
    f.parser.write('\x1b[1;1HX\x1b[6;2HY');
    f.paint();
    expect(f.uploads.slice(-2).map(u => [u.first, u.words.length])).toEqual([[100, 4], [601, 4]]);
    const vertex = new Uint32Array(700 * 4);
    for (const u of f.uploads) vertex.set(u.words, u.first * 4);
    f.gpu.hide();
    f.paint();
    expect([...vertex.subarray(100 * 4)]).toEqual(f.uploads.at(-1)?.words);
  }));

test('fractional cell heights and changed origins rebuild rows at their new pixel sizes', () => {
  const f = fixture(8, 4);
  f.metrics.height = 19.5;
  f.parser.write('A\r\nB\r\nC\r\nD');
  f.paint();
  f.parser.write('\r\nE');
  f.paint();
  f.metrics.height = 20;
  f.paint();
  f.parser.write('\r\nF');
  f.paint(undefined, 0.5);
  expect(f.calls).toHaveLength(4);
  for (const c of f.calls) {
    expect(c.grid[7]).toBe(0);
    expect(c.words).toBe(32 * 4);
  }
});

test('a sliding window rebases before overflowing the vertex buffer', () => {
  const f = fixture();
  const cell = f.parser.getFullBuffer()[0][0];
  const buffer = Array.from({ length: 129 }, () => Array(1024).fill(cell));
  const paint = (start: number) =>
    f.gpu.paint(buffer, start, start + 8, start, 'all', 0, f.metrics, null);
  for (let start = 0; start <= 120; start += 5) expect(paint(start)).toBeTrue();
  expect(f.calls.at(-1)?.grid[7]).toBe(120 * 1024);
  expect(paint(121)).toBeTrue();
  expect(f.calls.at(-1)?.grid[7]).toBe(0);
  expect(f.calls.at(-1)?.words).toBe(8 * 1024 * 4);
});

test('a large unchanged band inside a TUI saves an upload even below half the span', () => {
  const f = fixture(104, 58);
  f.paint();
  for (let row = 1; row <= 58; row++) {
    if (row <= 21 || row >= 38) f.parser.write('\x1b[' + row + ';30H1');
  }
  f.paint();
  expect(f.uploads.slice(1).map(u => [u.first, u.words.length / 4])).toEqual([
    [29, 2081], [37 * 104 + 29, 2081],
  ]);
  expect(f.calls).toHaveLength(2);
});

function scattered() {
  const f = fixture(104, 58);
  f.base.width = 1488;
  f.base.height = 2358;
  f.base.style.width = "744px";
  f.base.style.height = "1179px";
  f.metrics.dpr = 2;
  f.paint();
  function update(i: number) {
    f.parser.write('\x1b[2;1H' + i + '\x1b[30;60H' + i + '\x1b[58;103H' + i);
    expect(f.paint()).toBeTrue();
  }
  for (let i = 1; i <= 3; i++) update(i);
  return { ...f, update };
}

test('scattered changes seed once and submit an ordered batch without stale full-grid uploads', () => {
  const { patches, update, uploads, calls, parser, paint } = scattered();
  expect(patches).toEqual([[]]);
  const before = uploads.length;
  update(4);
  update(5);
  expect(uploads).toHaveLength(before);
  expect(patches).toHaveLength(3);
  const cells = patches[1];
  const keys = cells.filter((_, i) => i % 7 === 4);
  expect(keys.filter(k => k >>> 30 === 3)).toHaveLength(3);
  expect(keys.filter(k => k >>> 30 === 1).map(k => k & 0x3fffffff)).toEqual([104, 29*104+59, 57*104+102]);
  parser.write('\x1b[1;3Ha');
  paint();
  expect(calls.at(-1)?.words).toBe(104*58*4);
  parser.write('b');
  paint();
  expect(calls.at(-1)?.words).toBe(4);
});

test('cursor motion clears old and new rectangles and blink restores the full vertex buffer', () => {
  const { patches, update, calls, gpu } = scattered();
  update(4);
  gpu.blink({ x: 50, y: 50, width: 14, height: 40 });
  expect(calls.at(-1)?.words).toBe(104*58*4);
  expect(patches).toHaveLength(2);
  gpu.blink({ x: 1400, y: 2100, width: 14, height: 40 });
  gpu.blink({ x: 50, y: 50, width: 14, height: 40 });
  gpu.blink({ x: 1400, y: 2100, width: 14, height: 40 });
  gpu.blink({ x: 50, y: 50, width: 14, height: 40 });
  expect(patches.at(-1)?.filter((v, i) => i % 7 === 4 && v >>> 30 === 3)).toHaveLength(2);
  expect(patches.at(-1)?.filter((v, i) => i % 7 === 4 && v >>> 30 === 2)).toHaveLength(2);
});

test('resize, suspension and large updates discard retained content', () => {
  for (const mode of ['resize', 'hide', 'font', 'dense', 'scroll']) {
    const { patches, update, parser, paint, gpu, base, calls } = scattered();
    update(4);
    if (mode === 'resize') base.width += 4;
    if (mode === 'hide') gpu.hide();
    if (mode === 'font') gpu.invalidate();
    if (mode === 'dense') parser.write('\x1b[2J\x1b[H' + 'x'.repeat(1000));
    if (mode === 'scroll') parser.write('\r\nnext');
    paint();
    expect(patches).toHaveLength(2);
    expect(calls.at(-1)?.words).toBe(104*58*4);
  }
});

test('wgpu inspects only the parser span in a retained row, and all columns on invalidation', () => {
  const { parser, paint, gpu, calls } = fixture(104, 3);
  parser.write('one\r\ntwo\r\nthree\r\nfour');
  paint();
  parser.write('\x1b[2;51H한');
  const index = parser.getScrollbackLength() + 1;
  const buffer = parser.getFullBuffer();
  const reads: number[] = [];
  buffer[index] = new Proxy(buffer[index], {
    get(row, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads.push(Number(key));
      return Reflect.get(row, key, receiver);
    },
  });
  expect(paint()).toBeTrue();
  expect(reads).toEqual([50, 51]);
  expect(calls.at(-1)).toMatchObject({ first: 154, words: 8 });
  reads.length = 0;
  gpu.invalidate();
  expect(paint()).toBeTrue();
  expect(reads).toHaveLength(104);
});

test('wgpu treats a plain dirty set as complete rows even without column hints', () => {
  const { parser, paint, gpu, calls, metrics } = fixture();
  paint();
  parser.write('\x1b[2;8Hx');
  gpu.paint(parser.getFullBuffer(), 0, 3, 0, new Set([1]), 0, metrics, null);
  expect(calls.at(-1)).toMatchObject({ first: 15, words: 4 });
});
