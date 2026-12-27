import { GpuFrameVerificationError } from './gpu-errors';
import { FrameDamage, type Bounds } from './wgpu-damage';
import type { Cell, DirtyRows, TextStyle } from './ansi-parser';

// The JS/Wasm boundary contains only packed cells, glyph pixels and geometry.
// Keep in sync with lib.rs. One u32 background, four u16 atlas coordinates
// and extents, two i16 bearings. All tile dimensions are bounded by SIDE.
const WORDS = 4;
const SIDE = 2048;
const MAX_CELLS = 512 * 256;
const DEFAULT_BACKGROUND = 0x1000000;
const PATCH_STREAK = 3;
const MIN_UPLOAD_GAP = 64;
const LARGE_UPLOAD_GAP = 1024;
const GROWTH_COLUMNS = 8;
const MAX_PATCH_PIXELS = 256 * 1024;
const EMPTY = new Uint32Array(0);
type Cursor = { x: number; y: number; width: number; height: number };
type Tile = [number, number, number, number, number, number];
const BLANK: Tile = [0, 0, 0, 0, 0, 0];
type Surface = {
  writeCells(first: number, data: Uint32Array): void;
  tile(x: number, y: number, w: number, h: number, rgba: Uint8Array): void;
  draw(grid: Float32Array, bg: number, count: number, first: number, data: Uint32Array): void;
  drawCached(grid: Float32Array, bg: number, count: number, first: number,
             data: Uint32Array, cells: Uint32Array): void;
  releaseCache(): void;
  free(): void;
};
type Bindings = {
  default(): Promise<unknown>;
  create(canvas: HTMLCanvasElement, webgpu: boolean, regions: boolean): Promise<Surface>;
};
export type GlyphPainter = {
  background(style: TextStyle): number;
  paint(ctx: CanvasRenderingContext2D, cell: Cell): void;
  lost(): void;
};
export type Metrics = {
  width: number; height: number; padding: number; dpr: number;
  background: number; cursor: number;
};

// Some target SDKs do not ship WebGPU DOM declarations.
type BrowserDevice = EventTarget & { lost: Promise<unknown> };
type BrowserContext = { getConfiguration?(): { device: BrowserDevice } | null };

// An opaque render pass clears every pixel, even on an empty terminal.
// Sample one pixel on a separate alpha-enabled surface. The visible 2D
// context has alpha disabled and would hide a transparent readback.
function opaqueFrame(canvas: HTMLCanvasElement, bitmap: ImageBitmap) {
  if (bitmap.width !== canvas.width || bitmap.height !== canvas.height) return false;
  const sample = canvas.ownerDocument.createElement('canvas');
  sample.width = sample.height = 1;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(bitmap, 0, 0, 1, 1, 0, 0, 1, 1);
  return ctx.getImageData(0, 0, 1, 1).data[3] === 255;
}

// Verify the clear, cell, and atlas paths before replacing the visible 2D canvas.
// A successful context creation or an opaque black frame alone is insufficient.
async function checkFrame(target: HTMLCanvasElement, surface: Surface, webgpu: boolean) {
  const grid = new Float32Array(16);
  grid.set([2, 2, 1, 2, 0, 0, 2]);
  surface.tile(0, 0, 1, 1, new Uint8Array([0, 0, 255, 255]));
  surface.draw(grid, 0x00ff00, 2, 0, new Uint32Array([
    0xff0000, 0, 0x10001, 0, DEFAULT_BACKGROUND, 0, 0, 0,
  ]));
  const sample = target.ownerDocument.createElement('canvas');
  sample.width = sample.height = 2;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw Error('Missing GPU verification canvas');
  let device: BrowserDevice | undefined;
  if (webgpu) {
    const context = target.getContext('webgpu') as BrowserContext | null;
    device = context?.getConfiguration?.()?.device;
    if (!device?.lost) throw Error('Cannot observe WebGPU device');
    const bitmap = await createImageBitmap(target);
    try {
      if (bitmap.width !== 2 || bitmap.height !== 2) throw Error('Invalid WebGPU frame size');
      ctx.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }
  } else {
    // Read WebGL synchronously, before the browser discards its drawing buffer.
    ctx.drawImage(target, 0, 0);
  }
  const pixels = ctx.getImageData(0, 0, 2, 2).data;
  // Blue glyph on red, with the green clear colour in the other column.
  const expected = [2, 1, 0, 1];
  for (let i = 0; i < 4; i++) {
    for (let c = 0; c < 4; c++) {
      const value = c === 3 || c === expected[i] ? 255 : 0;
      if (Math.abs(pixels[4 * i + c] - value) > 8) throw new GpuFrameVerificationError();
    }
  }
  return device;
}

function releaseSurface(target: HTMLCanvasElement, surface: Surface) {
  try {
    surface.free();
  } catch (error) {
    // A lost device can already have invalidated the wasm handle.
    console.warn('[Terminal] GPU cleanup failed', error);
  }
  // Browsers limit the number of live WebGL contexts, including detached
  // canvases awaiting GC. Switching tabs should not evict a different pane.
  if (target.dataset.renderer === 'wgpu-webgl2') {
    try {
      const gl = target.getContext?.('webgl2');
      if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Extensions may no longer be callable on the failed context.
    }
  }
  target.width = target.height = 0;
}

const STARTUP_TIMEOUT = 5000;

// A stalled driver must not hold up the next backend. The original operation
// can still complete after cancellation, so dispose its result in that case.
function duringStartup<T>(work: Promise<T>, signal?: AbortSignal, discard?: (result: T) => void) {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => stop(Error('GPU startup timed out')), STARTUP_TIMEOUT);
    const abort = () => stop(Error('GPU startup cancelled'));
    function finish() {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    function stop(error: unknown) {
      finish();
      reject(error);
    }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    work.then(value => {
      if (done) return discard?.(value);
      finish();
      resolve(value);
    }, stop);
  });
}

let modulePromise: Promise<Bindings> | undefined;
async function bindings() {
  const files = import.meta.glob<Bindings>('./wasm/terminal.js');
  const load = files['./wasm/terminal.js'];
  if (!load) throw Error('Build the wgpu module first');
  const module = await load();
  await module.default();
  return module;
}

export async function openGpu(canvas: HTMLCanvasElement, painter: GlyphPainter, signal?: AbortSignal) {
  // A pane can be closed during loading without cancelling other panes.
  modulePromise ??= duringStartup(bindings()).catch(error => {
    modulePromise = undefined;
    throw error;
  });
  const module = await duringStartup(modulePromise, signal);
  return createGpuSurface(canvas, painter, module.create, signal);
}

export async function createGpuSurface(canvas: HTMLCanvasElement, painter: GlyphPainter,
                                       create: Bindings['create'], signal?: AbortSignal) {
  const regions = import.meta.env.VITE_REDTERM_WGPU_REGIONS === '1';
  for (const webgpu of ('gpu' in navigator ? [true, false] : [false])) {
    if (signal?.aborted) throw Error('GPU startup cancelled');
    // Use a tiny, detached canvas for the probe. The first real paint sets
    // the backing size and CSS dimensions before exposing this layer.
    const target = canvas.cloneNode(false) as HTMLCanvasElement;
    target.width = target.height = 2;
    target.style.display = 'none';
    target.dataset.renderer = webgpu ? 'wgpu-webgpu' : 'wgpu-webgl2';
    let surface: Surface | undefined;
    try {
      surface = await duringStartup(create(target, webgpu, regions), signal,
        late => releaseSurface(target, late));
      const device = await duringStartup(checkFrame(target, surface, webgpu), signal);
      if (signal?.aborted) throw Error('GPU startup cancelled');
      return new WgpuSurface(canvas, target, surface, painter, device, regions);
    } catch (error) {
      if (surface) releaseSurface(target, surface);
      if (signal?.aborted || !webgpu) throw error;
    }
  }
  throw Error('No GPU surface');
}

class AtlasFull extends Error {}

// A glyph stays in the atlas until a font change or a full, atomic repack.
// Rasterize cache misses using the same font stack and vector glyphs as 2D.
export class WgpuSurface {
  private grid = new Float32Array(16);
  private records = EMPTY;
  private rows: Cell[][] = [];
  private previous: (Cell | undefined)[] = [];
  private tiles = new WeakMap<TextStyle, Map<string, Tile>>();
  private x = 0;
  private y = 0;
  private band = 0;
  private scratch?: CanvasRenderingContext2D;
  private background = 0;
  private count = 0;
  private visible = false;
  private smallFrames = 0;
  private readonly damage?: FrameDamage;
  private cacheReady = false;
  private scatteredFrames = 0;
  private retained = false;
  private cover?: Bounds;
  private capture?: object;
  private nextSnapshot = 0;
  private patch = new Float32Array(16);
  private disposed = false;
  private detachDevice?: () => void;
  private patchStep = 1;
  private dpr = 1;
  view?: { start: number; end: number; scrollback: number };

  constructor(
    private base: HTMLCanvasElement,
    private target: HTMLCanvasElement,
    private surface: Surface,
    private painter: GlyphPainter,
    device?: BrowserDevice,
    regions = false,
  ) {
    if (regions) this.damage = new FrameDamage();
    target.addEventListener('webglcontextlost', painter.lost);
    if (device) {
      // Detach the pane even when the device's promise outlives the tab.
      let callback: (() => void) | undefined = painter.lost;
      const fail = () => {
        const notify = callback;
        callback = undefined;
        notify?.();
      };
      this.detachDevice = () => {
        callback = undefined;
        device.removeEventListener('uncapturederror', fail);
      };
      device.addEventListener('uncapturederror', fail);
      void device.lost.then(fail, fail);
    }
  }

  get backend() { return this.target.dataset.renderer === 'wgpu-webgpu' ? 'WebGPU' : 'WebGL 2'; }
  get active() { return this.visible; }
  get presentedPixels() { return this.visible ? this.target.width * this.target.height : 0; }

  private glyph(cell: Cell, width: number, height: number, metrics: Metrics): Tile {
    const style = cell.style;
    if (cell.char === '' || cell.imagePlaceholder ||
        ((cell.char === ' ' || style.hidden) && !style.underline && !style.strikethrough)) {
      return BLANK;
    }
    let cache = this.tiles.get(style);
    if (!cache) this.tiles.set(style, cache = new Map());
    const key = width + '/' + height + '/' + cell.char;
    const hit = cache.get(key);
    if (hit) return hit;
    const left = Math.ceil(width / 2);
    const top = Math.ceil(height / 4);
    const w = left * 2 + width * 2;
    const h = height + top * 2;
    if (w > SIDE || h > SIDE) throw new AtlasFull();
    if (!this.scratch) {
      const canvas = this.base.ownerDocument.createElement('canvas');
      this.scratch = canvas.getContext('2d', { willReadFrequently: true }) ?? undefined;
      if (!this.scratch) throw Error('No font rasterizer');
    }
    const ctx = this.scratch;
    if (ctx.canvas.width < w) ctx.canvas.width = w;
    if (ctx.canvas.height < h) ctx.canvas.height = h;
    ctx.resetTransform();
    ctx.clearRect(0, 0, w, h);
    ctx.textBaseline = 'top';
    const vector = cell.char >= '\ue0b0' && cell.char <= '\ue0b3';
    ctx.setTransform(vector ? width / metrics.width : metrics.dpr, 0, 0,
      vector ? height / metrics.height : metrics.dpr, left, top);
    this.painter.paint(ctx, cell);
    const bytes = ctx.getImageData(0, 0, w, h).data;
    // Pack only the ink. Do not clip overhang to the cell: italic letters,
    // accents and double-width glyphs can cross its nominal boundaries.
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0, i = y * w * 4 + 3; x < w; x++, i += 4) {
        if (!bytes[i]) continue;
        if (x < x0) x0 = x;
        if (x >= x1) x1 = x + 1;
        if (y < y0) y0 = y;
        y1 = y + 1;
      }
    }
    if (x1 === 0) {
      cache.set(key, BLANK);
      return BLANK;
    }
    const tw = x1 - x0, th = y1 - y0;
    if (this.x + tw > SIDE) {
      this.x = 0;
      this.y += this.band;
      this.band = 0;
    }
    if (this.y + th > SIDE) throw new AtlasFull();
    // Compact rows in place in the ImageData scratch buffer.
    for (let y = 0; y < th; y++) {
      const src = ((y0 + y) * w + x0) * 4;
      bytes.copyWithin(y * tw * 4, src, src + tw * 4);
    }
    this.surface.tile(this.x, this.y, tw, th, new Uint8Array(bytes.buffer, bytes.byteOffset, tw * th * 4));
    const tile: Tile = [this.x, this.y, tw, th, x0 - left, y0 - top];
    this.x += tw;
    this.band = Math.max(this.band, th);
    cache.set(key, tile);
    return tile;
  }

  private resetCache() {
    if (this.cacheReady) this.surface.releaseCache();
    this.scatteredFrames = 0;
    this.cacheReady = false;
  }

  invalidate() {
    this.capture = undefined;
    this.resetCache();
    this.tiles = new WeakMap();
    this.x = this.y = this.band = 0;
    this.view = undefined;
    this.previous = [];
    this.rows = [];
  }

  paint(buffer: Cell[][], start: number, end: number, scrollback: number,
        dirty: DirtyRows | 'all', offset: number, metrics: Metrics, cursor: Cursor | null) {
    const cols = buffer[start]?.length ?? 0;
    const count = (end - start) * cols;
    if (!count || count > MAX_CELLS || !this.base.width || !this.base.height) return false;
    for (let row = start; row < end; row++) if (buffer[row].length !== cols) return false;
    const { dpr, padding, width, height, background } = metrics;
    const grid = this.grid;
    const view = this.view;
    const resized = !view || grid[0] !== this.base.width || grid[1] !== this.base.height ||
      grid[2] !== Math.fround(width*dpr) || grid[3] !== Math.fround(height*dpr) ||
      grid[4] !== Math.fround(padding*dpr) || grid[5] !== Math.fround(-offset*dpr) ||
      grid[6] !== cols || this.count !== count || this.background !== background || this.dpr !== dpr;
    const moved = !view || view.start !== start || view.end !== end || view.scrollback !== scrollback;
    // Row identity detects upward scroll even when history is full. It is
    // only a hint: compare every shifted cell, including edits to old rows.
    // Fractional heights can select different glyphs at the destination.
    const shift = !resized && (moved || dirty === 'all') && Number.isInteger(grid[3])
      ? Math.max(0, this.rows.indexOf(buffer[start], 1)) * cols : 0;
    const full = resized || moved || shift > 0;
    if (resized) {
      // An independently scaled sub-canvas can blur even unchanged letters
      // on Chromium. Align both edges to whole CSS and device pixels. If the
      // backing store itself is resampled, keep one full-size GPU layer.
      this.dpr = dpr;
      this.patchStep = 0;
      if (parseFloat(this.base.style.width) * dpr === this.base.width &&
          parseFloat(this.base.style.height) * dpr === this.base.height) {
        for (let css = 1; css <= 16; css++) {
          if (Number.isInteger(css * dpr)) {
            this.patchStep = css * dpr;
            break;
          }
        }
      }
    }
    this.count = count;
    if (this.records.length !== count * WORDS) {
      this.records = new Uint32Array(count * WORDS);
      this.previous = [];
    }
    // Slide a contiguous window over the vertex buffer. Rebase in one
    // upload at its end so draw order and overlapping ink never wrap.
    let base = full ? 0 : grid[7];
    if (shift) {
      base = grid[7] + shift;
      this.previous.copyWithin(0, shift).fill(undefined, count - shift);
      this.records.copyWithin(0, shift * WORDS);
    }
    const rebase = base + count > MAX_CELLS;
    grid.set([this.base.width, this.base.height, width*dpr, height*dpr, padding*dpr, -offset*dpr, cols,
      rebase ? 0 : base]);
    this.rows.length = end - start;
    const color = metrics.cursor;
    grid.set([(color >> 16 & 255)/255, (color >> 8 & 255)/255, (color & 255)/255, 0.95], 12);
    this.background = background;

    for (let attempt = 0; attempt < 2; attempt++) {
      let first = count, last = 0, gapStart = 0, gapEnd = 0;
      const damage = { x0: grid[0], y0: grid[1], x1: 0, y1: 0 };
      const incremental = !full && !attempt;
      this.damage?.reset();
      const compare = incremental || (shift > 0 && !attempt);
      if (attempt) grid[7] = 0;
      try {
        for (let row = start; row < end; row++) {
          const cells = this.rows[row - start] = buffer[row];
          // A moved viewport or atlas repack also needs the untouched cells.
          let left = 0, right = cols;
          if (incremental && dirty !== 'all') {
            const index = row - scrollback;
            if (!dirty.has(index)) continue;
            const span = dirty.columns?.[index];
            if (span) {
              left = span.start;
              right = span.end;
            }
          }
          const y = Math.round(grid[5] + (row-start)*grid[3]);
          const h = Math.round(grid[5] + (row-start+1)*grid[3]) - y;
          for (let col = left; col < right; col++) {
            const i = (row - start) * cols + col;
            const cell = cells[col], old = this.previous[i];
            if (compare && (old === cell || (old && cell.char === old.char && cell.style === old.style &&
                !!cell.imagePlaceholder === !!old.imagePlaceholder))) continue;
            const x = Math.round(grid[4] + col*grid[2]);
            const w = Math.round(grid[4] + (col+1)*grid[2]) - x;
            const tile = this.glyph(cell, w, h, metrics);
            const bg = this.painter.background(cell.style);
            const index = i * WORDS;
            if (incremental) {
              // Include both sets of ink before replacing the old bearings.
              // The cell itself covers background changes and wide tails.
              const size = this.records[index+2], bearing = this.records[index+3];
              const dx = bearing << 16 >> 16, dy = bearing >> 16;
              const x0 = x + Math.min(0, dx, tile[4]), y0 = y + Math.min(0, dy, tile[5]);
              const x1 = x + Math.max(w, dx + (size & 0xffff), tile[4] + tile[2]);
              const y1 = y + Math.max(h, dy + (size >>> 16), tile[5] + tile[3]);
              damage.x0 = Math.min(damage.x0, x0);
              damage.y0 = Math.min(damage.y0, y0);
              damage.x1 = Math.max(damage.x1, x1);
              damage.y1 = Math.max(damage.y1, y1);
              this.damage?.add(x0 - 1, y0 - 1, x1 + 1, y1 + 1);
              if (last && i - last > gapEnd - gapStart) {
                gapStart = last;
                gapEnd = i;
              }
            }
            this.records[index] = bg === background ? DEFAULT_BACKGROUND : bg;
            this.records[index+1] = tile[0] | tile[1] << 16;
            this.records[index+2] = tile[2] | tile[3] << 16;
            this.records[index+3] = (tile[4] & 0xffff) | tile[5] << 16;
            this.previous[i] = cell;
            first = Math.min(first, i);
            last = i + 1;
          }
        }
      } catch (error) {
        if (!(error instanceof AtlasFull)) throw error;
        this.invalidate();
        if (attempt) return false;
        continue;
      }
      // One extra write can skip a large clean band in a scrolling TUI
      // even if the band is less than half the distance between changes.
      const gap = gapEnd - gapStart;
      if (rebase) {
        first = 0;
        last = count;
      } else if (!this.cacheReady &&
        (gap >= LARGE_UPLOAD_GAP || (gap >= MIN_UPLOAD_GAP && gap * 2 >= last - first))) {
        this.surface.writeCells(grid[7] + first, this.records.subarray(first * WORDS, gapStart * WORDS));
        first = gapEnd;
      }
      this.view = { start, end, scrollback };
      this.present(cursor, !incremental, first, last, damage);
      return true;
    }
    return false;
  }

  private alignedOrigin() {
    if (Number.isInteger(this.dpr)) return true;
    // A pane can move without resizing. Fractional placement blends one
    // extra column or row along the edge of an otherwise aligned patch.
    const rect = this.target.parentElement?.getBoundingClientRect();
    return !!rect && Number.isInteger(rect.left * this.dpr) && Number.isInteger(rect.top * this.dpr);
  }

  private present(cursor: Cursor | null, full: boolean, first: number, last: number,
                  damage?: Bounds) {
    const g = this.grid;
    const x = Math.fround(cursor?.x ?? 0), y = Math.fround(cursor?.y ?? 0);
    const w = Math.fround(cursor?.width ?? 0), h = Math.fround(cursor?.height ?? 0);
    const moved = g[8] !== x || g[9] !== y || g[10] !== w || g[11] !== h;
    if (!full && !last && !moved && this.visible) return;

    // Allow a device pixel for differences in floating point edge rounding
    // between the shader and JavaScript. Cursor-only frames have exact bounds.
    let x0 = g[0], y0 = g[1], x1 = 0, y1 = 0;
    if (last && damage && !full) {
      x0 = damage.x0 - 1;
      x1 = damage.x1 + 1;
      y0 = damage.y0 - 1;
      y1 = damage.y1 + 1;
    }
    if (!damage) this.damage?.reset();
    if (moved) {
      if (g[10]) {
        this.damage?.add(g[8], g[9], g[8]+g[10], g[9]+g[11]);
        x0 = Math.min(x0, g[8]);
        y0 = Math.min(y0, g[9]);
        x1 = Math.max(x1, g[8] + g[10]);
        y1 = Math.max(y1, g[9] + g[11]);
      }
      if (w) {
        this.damage?.add(x, y, x+w, y+h);
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + w);
        y1 = Math.max(y1, y + h);
      }
      g.set([x, y, w, h], 8);
    }
    const step = this.patchStep || 1;
    x0 = Math.max(0, Math.floor(x0 / step) * step);
    y0 = Math.max(0, Math.floor(y0 / step) * step);
    x1 = Math.min(g[0], Math.ceil(x1 / step) * step);
    y1 = Math.min(g[1], Math.ceil(y1 / step) * step);
    if (this.cover) {
      // Give a growing text line room to stream without resizing the swap
      // chain for every character. Keep the padding inside the patch budget.
      if (last && x1 > this.cover.x1) {
        const chunk = Math.max(step, Math.ceil(GROWTH_COLUMNS * g[2] / step) * step);
        const padded = Math.min(g[0], Math.ceil(x1 / chunk) * chunk);
        const area = (padded - Math.min(x0, this.cover.x0)) *
          (Math.max(y1, this.cover.y1) - Math.min(y0, this.cover.y0));
        if (area <= MAX_PATCH_PIXELS && area * 5 < g[0] * g[1]) x1 = padded;
      }
      x0 = Math.min(x0, this.cover.x0);
      x1 = Math.max(x1, this.cover.x1);
      y0 = Math.min(y0, this.cover.y0);
      y1 = Math.max(y1, this.cover.y1);
    }
    const pixels = (x1 - x0) * (y1 - y0);
    const small = !full && this.patchStep > 0 && x1 > x0 && y1 > y0 &&
      pixels <= MAX_PATCH_PIXELS && pixels * 5 < g[0] * g[1] && this.alignedOrigin();
    this.smallFrames = small ? this.smallFrames + 1 : 0;
    this.capture = undefined;
    // Keep a fixed background and draw the union of all changes since that
    // snapshot. Retire the entire layer as soon as its area grows too large.
    const overlay = small && this.retained;
    let frame = g;
    if (overlay) {
      frame = this.patch;
      frame.set(g);
      frame[0] = x1 - x0;
      frame[1] = y1 - y0;
      frame[4] -= x0;
      frame[5] -= y0;
      frame[8] -= x0;
      frame[9] -= y0;
    }
    const canvas = this.target;
    if (canvas.width !== frame[0]) canvas.width = frame[0];
    if (canvas.height !== frame[1]) canvas.height = frame[1];
    const data = last ? this.records.subarray(first*WORDS, last*WORDS) : EMPTY;
    // A single small overlay is cheaper than a full presentation. For
    // sustained edits far apart, keep the last frame in a GPU attachment.
    // Cap the additional RGBA texture at 24 MiB per active terminal.
    const area = g[0] * g[1];
    const scattered = !full && !small && area >= 512 * 1024 && area <= 6 * 1024 * 1024 &&
      this.damage?.fits(g[0], g[1]);
    this.scatteredFrames = scattered ? this.scatteredFrames + 1 : 0;
    const cache = this.scatteredFrames >= PATCH_STREAK;
    const batch = cache && this.cacheReady
      ? this.damage?.pack(g, this.background, this.count, this.records) : undefined;
    if (cache && (!this.cacheReady || batch)) {
      this.surface.drawCached(g, this.background, this.count, !batch && last ? first : 0,
        batch ? EMPTY : data, batch ?? EMPTY);
      this.cacheReady = true;
    } else {
      // While the texture was authoritative, the full vertex buffer
      // skipped uploads. Restore it once when leaving the sparse path.
      this.surface.draw(frame, this.background, this.count, !this.cacheReady && last ? first : 0,
        this.cacheReady ? this.records : data);
      this.cacheReady = false;
    }
    if (overlay) {
      if (!this.cover || this.cover.x0 !== x0 || this.cover.x1 !== x1 ||
          this.cover.y0 !== y0 || this.cover.y1 !== y1) {
        const sx = parseFloat(this.base.style.width) / g[0];
        const sy = parseFloat(this.base.style.height) / g[1];
        Object.assign(canvas.style, {
          position: 'absolute', left: x0 * sx + 'px', top: y0 * sy + 'px',
          width: frame[0] * sx + 'px', height: frame[1] * sy + 'px',
        });
        this.base.style.display = 'block';
        this.cover = { x0, x1, y0, y1 };
      }
    } else {
      if (full || !this.visible || this.cover) {
        if (!canvas.isConnected) this.base.after(canvas);
        Object.assign(canvas.style, {
          position: '', left: '', top: '', display: 'block',
          width: this.base.style.width, height: this.base.style.height,
        });
        this.base.style.display = 'none';
      }
      this.cover = undefined;
      this.retained = false;
      if (this.smallFrames >= PATCH_STREAK && performance.now() >= this.nextSnapshot) void this.snapshot();
    }
    this.visible = true;
  }

  private async snapshot() {
    // Limit retried captures if the viewport keeps moving faster than the
    // WebView can deliver a bitmap. A later frame always supersedes it.
    this.nextSnapshot = performance.now() + 1000;
    const capture = this.capture = {};
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(this.target);
      if (capture !== this.capture || !opaqueFrame(this.target, bitmap)) return;
      const ctx = this.base.getContext('2d')!;
      ctx.save();
      try {
        ctx.resetTransform();
        ctx.drawImage(bitmap, 0, 0);
        this.retained = true;
      } finally {
        ctx.restore();
      }
    } catch {
      // A resize can reject the old request after a new one has started.
      // Keep the direct GPU frame and retry transient failures after cooldown.
      if (capture === this.capture && typeof createImageBitmap !== 'function') this.nextSnapshot = Infinity;
    } finally {
      if (capture === this.capture) this.capture = undefined;
      bitmap?.close();
    }
  }

  blink(cursor: Cursor | null) {
    if (this.visible && this.view) this.present(cursor, false, 0, 0);
  }

  hide() {
    this.resetCache();
    this.smallFrames = 0;
    this.capture = undefined;
    this.cover = undefined;
    this.retained = false;
    if (this.visible) {
      this.target.style.display = 'none';
      this.base.style.display = '';
      this.visible = false;
    }
    this.view = undefined;
  }

  destroy() {
    if (this.disposed) return;
    this.disposed = true;
    this.detachDevice?.();
    // The whole surface is being freed. Do not call releaseCache on a lost device.
    this.cacheReady = false;
    this.hide();
    this.target.removeEventListener('webglcontextlost', this.painter.lost);
    this.target.remove();
    releaseSurface(this.target, this.surface);
  }
}
