// @ts-ignore Bun supplies this module at test time.
import { expect, test } from 'bun:test';
import { FrameDamage } from './wgpu-damage';

function grid(cols = 100, width = 10, height = 20) {
  return new Float32Array([1000, 1000, width, height, 0, 0, cols, 0, 0, 0, 0, 0]);
}

test('four clusters cover every edit, including overlap, fractional edges and clipping', () => {
  const damage = new FrameDamage();
  const edits = [[-2, 2], [830.1, 12.3], [315, 730], [40, 920], [998, 997], [832, 13]];
  for (const [x, y] of edits) damage.add(x, y, x + 5, y + 7);
  expect(damage.fits(1000, 1000)).toBeTrue();
  const batch = damage.pack(grid(), 0x112233, 5000, new Uint32Array(20000))!;
  const rectangles = [];
  for (let i = 0; i < batch.length; i += 7) {
    if (batch[i+4] >>> 30 !== 3) continue;
    const a = batch[i+5], b = batch[i+6];
    expect(batch[i]).toBe(0x112233);
    rectangles.push([a & 65535, a >>> 16, b & 65535, b >>> 16]);
  }
  expect(rectangles.length).toBeLessThanOrEqual(4);
  for (const [x, y] of edits) {
    expect(rectangles.some(([l, t, r, b]) => l <= Math.max(0, x) && t <= y &&
      r >= Math.min(1000, x+5) && b >= Math.min(1000, y+7))).toBeTrue();
  }
});

test('overhang survives clipping, unrelated glyphs are omitted and backgrounds precede ink', () => {
  const damage = new FrameDamage();
  damage.add(51, 40, 59, 60);
  const data = new Uint32Array(4*5000);
  for (let i = 0; i < 5000; i++) data[4*i] = 0x1000000;
  data[4*203+2] = 24 | 12 << 16;
  data[4*205] = 0xaa0000;
  data[4*206+2] = 8 | 12 << 16;
  data[4*206+3] = 0xfffb;
  data[4*207+2] = 4 | 12 << 16;
  const batch = damage.pack(grid(), 0, 5000, data)!;
  const keys = [...batch].filter((_, i) => i % 7 === 4);
  expect(keys).toEqual([3 * 2**30, 205, 2**30 + 203, 2**30 + 206]);
});

test('dense or over-budget damage uses the regular renderer', () => {
  const damage = new FrameDamage();
  damage.add(0, 0, 600, 700);
  expect(damage.fits(1000, 1000)).toBeFalse();
  damage.reset();
  expect(damage.fits(1000, 1000)).toBeFalse();
  for (let i = 0; i < 513; i++) damage.add(2, 2, 8, 8);
  expect(damage.fits(1000, 1000)).toBeFalse();
  damage.reset();
  damage.add(0, 0, 240, 200);
  expect(damage.fits(1000, 1000)).toBeTrue();
  expect(damage.pack(grid(512, 1, 1), 0, 512*256, new Uint32Array(512*256*4))).toBeUndefined();
});
