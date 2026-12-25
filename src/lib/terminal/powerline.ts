// Powerline separators span the cell, independent of the font's ink bounds.
export function drawPowerline(
  ctx: CanvasRenderingContext2D, char: string, x: number, y: number,
  width: number, height: number,
): boolean {
  if (char.length !== 1 || char < '\uE0B0' || char > '\uE0B3') return false;
  // Keep adjoining cells on the same device-pixel boundary at fractional DPR.
  const { a, d, e, f } = ctx.getTransform();
  const top = (Math.round(y * d + f) - f) / d;
  const bottom = (Math.round((y + height) * d + f) - f) / d;
  const left = char === '\uE0B2' || char === '\uE0B3';
  const thin = char === '\uE0B1' || char === '\uE0B3';
  const start = (Math.round(x * a + e) - e) / a;
  const end = (Math.round((x + width) * a + e) - e) / a;
  // OSC 66 can shrink a separator below one device pixel.
  if (end <= start || bottom <= top) return true;
  const base = left ? end : start;
  const tip = left ? start : end;
  ctx.beginPath();
  ctx.moveTo(base, top);
  ctx.lineTo(tip, (top + bottom) / 2);
  ctx.lineTo(base, bottom);
  if (thin) {
    const inset = Math.min(1.5, end - start, (bottom - top) / 2);
    ctx.lineTo(base, bottom - inset);
    ctx.lineTo(tip + (left ? inset : -inset), (top + bottom) / 2);
    ctx.lineTo(base, top + inset);
  }
  ctx.closePath();
  ctx.fill();
  return true;
}
