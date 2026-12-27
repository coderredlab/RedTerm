// Keep a bounded set of rectangles. A cursor or a clock on the other side
// of the terminal should not expand a narrow column into a full frame.
export type Bounds = { x0: number; y0: number; x1: number; y1: number };
const MAX_REGIONS = 4;
const MAX_CHANGES = 512;
const MAX_PATCH_CELLS = 16384;
// Grid record, draw kind in the top two bits of the cell index, then
// two packed corners for the clip rectangle. See vs_patch in terminal.wgsl.
const PATCH_WORDS = 7;
const INK = 1 << 30;
const CURSOR = 2 << 30;
const CLEAR = 3 << 30;
const DEFAULT_BACKGROUND = 0x1000000;

function area(a: Bounds) {
  return (a.x1 - a.x0) * (a.y1 - a.y0);
}

function unionCost(a: Bounds, b: Bounds) {
  const w = Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0);
  const h = Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0);
  return w * h - area(a) - area(b);
}

function include(a: Bounds, b: Bounds) {
  a.x0 = Math.min(a.x0, b.x0);
  a.x1 = Math.max(a.x1, b.x1);
  a.y0 = Math.min(a.y0, b.y0);
  a.y1 = Math.max(a.y1, b.y1);
}

function rect(): Bounds {
  return { x0: 0, y0: 0, x1: 0, y1: 0 };
}

export class FrameDamage {
  private boxes = Array.from({ length: MAX_REGIONS + 1 }, rect);
  private used = 0;
  private changes = 0;
  private cells = new Uint32Array(0);

  reset() {
    this.used = this.changes = 0;
  }

  add(x0: number, y0: number, x1: number, y1: number) {
    if (++this.changes > MAX_CHANGES) return;
    const next = this.boxes[this.used];
    next.x0 = Math.floor(x0);
    next.y0 = Math.floor(y0);
    next.x1 = Math.ceil(x1);
    next.y1 = Math.ceil(y1);
    let best = Infinity, a = 0, b = this.used;
    for (let i = 0; i < this.used; i++) {
      const cost = unionCost(this.boxes[i], next);
      if (cost < best) { best = cost; a = i; }
    }
    if (best > 0 && this.used < MAX_REGIONS) {
      this.used++;
      return;
    }
    // When all four are occupied, merging two existing rectangles can
    // leave a much better slot for a new, distant edit.
    if (best > 0) {
      for (let i = 0; i < this.used; i++) {
        for (let j = i + 1; j < this.used; j++) {
          const cost = unionCost(this.boxes[i], this.boxes[j]);
          if (cost < best) { best = cost; a = i; b = j; }
        }
      }
    }
    include(this.boxes[a], this.boxes[b]);
    if (b !== this.used) {
      this.boxes[this.used] = this.boxes[b];
      this.boxes[b] = next;
    }
  }

  fits(width: number, height: number) {
    if (!this.used || this.changes > MAX_CHANGES) return false;
    let pixels = 0;
    for (let i = 0; i < this.used; i++) pixels += area(this.boxes[i]);
    return pixels * 4 < width * height;
  }

  // A patch clears its whole clip rectangle. Redraw the unchanged ink
  // that intersects it too. The glyph rasterizer can extend half a cell
  // left, 2.5 cells right, and a quarter of a row vertically.
  pack(grid: Float32Array, background: number, count: number, records: Uint32Array) {
    const [width, height, cw, ch, ox, oy, cols] = grid;
    const rows = count / cols;
    if (cw < 1 || ch < 1 || !Number.isInteger(rows) || width > 65535 || height > 65535) return;
    let end = 0;
    for (let i = 0; i < this.used; i++) {
      const box = this.boxes[i];
      const left = Math.max(0, box.x0), top = Math.max(0, box.y0);
      const right = Math.min(width, box.x1), bottom = Math.min(height, box.y1);
      if (right <= left || bottom <= top) continue;
      const x0 = Math.max(0, Math.floor((left - ox - 1) / cw) - 3);
      const x1 = Math.min(cols, Math.ceil((right - ox + 1) / cw) + 2);
      const y0 = Math.max(0, Math.floor((top - oy - 1) / ch) - 2);
      const y1 = Math.min(rows, Math.ceil((bottom - oy + 1) / ch) + 2);
      const needed = end + (2 + 2 * Math.max(0, x1-x0) * Math.max(0, y1-y0)) * PATCH_WORDS;
      if (needed > MAX_PATCH_CELLS * PATCH_WORDS) return;
      if (needed > this.cells.length) {
        const larger = new Uint32Array(Math.min(MAX_PATCH_CELLS * PATCH_WORDS, 2 ** Math.ceil(Math.log2(needed))));
        larger.set(this.cells);
        this.cells = larger;
      }
      const out = this.cells;
      const low = left | top << 16, high = right | bottom << 16;
      out[end++] = background;
      out.fill(0, end, end + 3);
      end += 3;
      out[end++] = CLEAR;
      out[end++] = low;
      out[end++] = high;
      for (let layer = 0; layer <= INK; layer += INK) {
        for (let y = y0; y < y1; y++) {
          const py = Math.round(y * ch + oy);
          for (let j = y*cols+x0; j < y*cols+x1; j++) {
            const k = j*4;
            if (layer === INK ? records[k+2] === 0 : records[k] === DEFAULT_BACKGROUND) continue;
            // The search bounds include generous margins for wide letters.
            // Keep only ink touching the clip, with one pixel for rounding.
            if (layer === INK) {
              const size = records[k+2], bearing = records[k+3];
              const inkY = py + (bearing >> 16);
              if (inkY > bottom || inkY + (size >>> 16) < top) continue;
              const inkX = Math.round((j - y * cols) * cw + ox) + (bearing << 16 >> 16);
              if (inkX > right || inkX + (size & 0xffff) < left) continue;
            }
            out[end++] = records[k];
            out[end++] = records[k+1];
            out[end++] = records[k+2];
            out[end++] = records[k+3];
            out[end++] = layer | j;
            out[end++] = low;
            out[end++] = high;
          }
        }
      }
      if (grid[10] > 0) {
        out.fill(0, end, end + 4);
        end += 4;
        out[end++] = CURSOR;
        out[end++] = low;
        out[end++] = high;
      }
    }
    if (end) return this.cells.subarray(0, end);
  }
}
