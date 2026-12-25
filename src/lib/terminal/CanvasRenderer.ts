import { drawPowerline } from './powerline';
import type { Cell, TerminalImage, TextStyle } from './ansi-parser';

export interface CanvasRendererConfig {
  fontSize: number;
  fontFamily: string;
  lineHeightMultiplier: number;
  defaultFg: string;
  defaultBg: string;
  cursorColor: string;
  horizontalPadding: number;
  onImageLoad?: () => void;
}

const DEFAULT_CONFIG: CanvasRendererConfig = {
  fontSize: 14,
  fontFamily: '"Sarasa Term K Nerd", "JetBrains Mono", "Fira Code", monospace',
  lineHeightMultiplier: 1.4,
  defaultFg: '#e8d4d4',
  defaultBg: '#1a0f0f',
  cursorColor: '#ff6b6b',
  horizontalPadding: 8,
};

const MAX_IMAGE_CACHE_ENTRIES = 64;
const MAX_IMAGE_CACHE_PIXELS = 32 * 1024 * 1024;
const MAX_ANIMATED_IMAGE_FRAME_PIXELS = 8 * 1024 * 1024;
const KITTY_Z_INDEX_BELOW_CELL_BACKGROUNDS = -0x40000000;

export function compareTerminalImageOrder(left: TerminalImage, right: TerminalImage): number {
  const zOrder = left.zIndex - right.zIndex;
  if (zOrder !== 0) return zOrder;
  if (left.protocol === 'kitty' && right.protocol === 'kitty') {
    const imageOrder = (left.imageId ?? left.id) - (right.imageId ?? right.id);
    if (imageOrder !== 0) return imageOrder;
  }
  return left.id - right.id;
}

type ImageCacheEntry =
  | { kind: 'ready'; source: CanvasImageSource; pixelCount: number; url?: string; animated: boolean }
  | { kind: 'loading'; url: string; pixelCount: number };

type CursorRect = { x: number; y: number; width: number; height: number };
type TextViewport = {
  start: number;
  end: number;
  offset: number;
  scrollback: number;
  rows: Cell[][];
};

// Plain cells are replaced by the parser, and styles are frozen and interned.
// Compare the painted contents, not hyperlink metadata or row array identity.
function sameTextRow(previous: Cell[], current: Cell[]): boolean {
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = previous[i];
    const b = current[i];
    if (a !== b && (a.char !== b.char || a.style !== b.style ||
        !!a.imagePlaceholder !== !!b.imagePlaceholder)) return false;
  }
  return true;
}

export class CanvasRenderer {
  private canvas: HTMLCanvasElement;
  private visibleCtx: CanvasRenderingContext2D;
  /** 오프스크린 버퍼 — 모든 draw 호출은 여기에, endDraw에서 visible canvas로 복사 (더블 버퍼링) */
  private offscreen: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private config: CanvasRendererConfig;
  private dpr: number;
  private imageCache = new Map<number, ImageCacheEntry>();
  private imageCachePixels = 0;
  private protectedImageCacheIds = new Set<number>();
  private animatedImageTimer: ReturnType<typeof setInterval> | null = null;
  private animatedImageSeenThisFrame = false;
  private animationsEnabled = true;
  private cursor: CursorRect | null = null;
  private nextCursor: CursorRect | null = null;
  private frameOffset = 0;
  private cursorOnly = false;
  private textViewport: TextViewport | null = null;
  private suspended = false;
  private savedWidth = 0;
  private savedHeight = 0;


  charWidth = 0;
  charHeight = 0;

  private cols = 0;
  private rows = 0;

  constructor(canvas: HTMLCanvasElement, config?: Partial<CanvasRendererConfig>) {
    this.canvas = canvas;
    this.config = { ...DEFAULT_CONFIG, ...config };
    const visibleCtx = canvas.getContext('2d', { alpha: false });
    if (!visibleCtx) throw new Error('Failed to get 2d context');
    this.visibleCtx = visibleCtx;
    this.offscreen = document.createElement('canvas');
    const offCtx = this.offscreen.getContext('2d', { alpha: false });
    if (!offCtx) throw new Error('Failed to get offscreen 2d context');
    this.ctx = offCtx;
    this.dpr = window.devicePixelRatio || 1;
  }
  measureFont() {
    const { fontSize, fontFamily, lineHeightMultiplier } = this.config;

    // 그릴 그 ctx에서 직접 잰다 — DOM과 Canvas가 서로 다른 폰트로 fallback되면
    // 측정값과 실제 글리프 폭이 어긋나 셀이 글자보다 훨씬 넓어진다.
    const measureWith = (family: string) => {
      this.ctx.font = `${fontSize}px ${family}`;
      const m = this.ctx.measureText('M').width;
      const i = this.ctx.measureText('i').width;
      return { m, i, monospace: Math.abs(m - i) < 0.5 };
    };

    let result = measureWith(fontFamily);
    let appliedFamily = fontFamily;
    if (!result.monospace) {
      const fallback = measureWith('monospace');
      if (fallback.monospace) {
        result = fallback;
        appliedFamily = 'monospace';
      }
    }

    this.charWidth = result.m;
    this.charHeight = Math.round(fontSize * lineHeightMultiplier);
    this.ctx.font = `${fontSize}px ${appliedFamily}`;
  }
  resize(widthCss: number, heightCss: number, cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.dpr = window.devicePixelRatio || 1;

    this.savedWidth = Math.round(widthCss * this.dpr);
    this.savedHeight = Math.round(heightCss * this.dpr);
    this.canvas.style.width = `${widthCss}px`;
    this.canvas.style.height = `${heightCss}px`;

    // 숨은 표면(백그라운드 탭·비활성 패인)에서는 백킹 스토어를 유지하지 않는다.
    // resume()에서 저장된 크기로 재할당한다.
    if (this.suspended) return;

    this.applyCanvasSize();
  }

  /**
   * 표면이 보이지 않는 동안 캔버스 백킹 스토어와 디코드된 이미지 캐시를 해제한다.
   * HTMLCanvasElement는 width/height가 0이면 픽셀 버퍼를 유지하지 않는다.
   */
  suspend() {
    if (this.suspended) return;
    this.suspended = true;
    this.cursor = null;
    this.textViewport = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.offscreen.width = 0;
    this.offscreen.height = 0;
    this.resetImageCache();
  }

  /** 백킹 스토어를 저장된 크기로 복원한다. 이후 전체 재렌더링이 필요하면 true를 반환한다. */
  resume(): boolean {
    if (!this.suspended) return false;
    this.suspended = false;
    this.applyCanvasSize();
    return true;
  }

  private applyCanvasSize() {
    this.canvas.width = this.savedWidth;
    this.canvas.height = this.savedHeight;

    this.offscreen.width = this.savedWidth;
    this.offscreen.height = this.savedHeight;
    this.cursor = null;
    this.textViewport = null;

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.font = `${this.config.fontSize}px ${this.config.fontFamily}`;
    this.ctx.textBaseline = 'top';
  }


  /** 런타임에 config 업데이트 (폰트 크기, 색상 등). 호출 후 measureFont()→resize() 필요. */
  updateConfig(newConfig: Partial<CanvasRendererConfig>) {
    this.textViewport = null;
    this.config = { ...this.config, ...newConfig };
  }

  clear() {
    this.cursor = null;
    this.textViewport = null;
    const w = this.canvas.width / this.dpr;
    const h = this.canvas.height / this.dpr;
    // clearRect로 pixel buffer를 완전 리셋 후, fillRect로 배경 채우기 (Android WebView 잔상 방지)
    this.ctx.clearRect(0, 0, w, h);
    this.ctx.fillStyle = this.config.defaultBg;
    this.ctx.fillRect(0, 0, w, h);
  }

  /** 스크롤 소수점 오프셋 적용 — clear() 후, 모든 draw 호출 전에 호출 */
  beginDraw(scrollFracY: number) {
    // 수축된 0×0 캔버스에는 그릴 내용이 없다. endDraw도 같은 조건으로 스킵한다.
    if (this.suspended) return;
    this.nextCursor = null;
    this.frameOffset = scrollFracY;
    this.cursorOnly = false;
    this.animatedImageSeenThisFrame = false;
    this.protectedImageCacheIds.clear();
    this.ctx.save();
    this.ctx.translate(0, -scrollFracY);
  }

  endDraw() {
    if (this.suspended) return;
    if (this.cursorOnly) {
      this.presentCursor(this.nextCursor);
      return;
    }
    this.ctx.restore();
    this.visibleCtx.drawImage(this.offscreen, 0, 0);
    this.cursor = null;
    this.presentCursor(this.nextCursor);
    this.updateAnimatedImageTimer();
  }

  drawRow(screenY: number, cells: Cell[]) {
    this.drawRowBackground(screenY, cells, true);
    this.drawRowText(screenY, cells);
  }

  private drawRowBackground(screenY: number, cells: Cell[], clearDefaultBackground = false) {
    const { horizontalPadding, defaultBg } = this.config;
    const y = screenY * this.charHeight;
    // Match the device-pixel edges of Powerline separators without overlapping the next row.
    const { a, d, e, f } = this.ctx.getTransform();
    const top = (Math.round(y * d + f) - f) / d;
    const rowH = (Math.round((y + this.charHeight) * d + f) - f) / d - top;
    const fillRun = (x: number, width: number) => {
      const start = (Math.round(x * a + e) - e) / a;
      const end = (Math.round((x + width) * a + e) - e) / a;
      this.ctx.fillRect(start, top, end - start, rowH);
    };
    if (clearDefaultBackground) {
      this.ctx.fillStyle = defaultBg;
      fillRun(0, this.canvas.width / this.dpr);
    }
    let runBg = '';
    let runX = 0;
    let runW = 0;
    for (let col = 0; col < cells.length; col++) {
      const bg = this.resolveBg(cells[col].style);
      const x = horizontalPadding + col * this.charWidth;
      if (bg !== defaultBg) {
        if (runW > 0 && bg === runBg) {
          runW += this.charWidth;
        } else {
          if (runW > 0) {
            this.ctx.fillStyle = runBg;
            fillRun(runX, runW);
          }
          runBg = bg;
          runX = x;
          runW = this.charWidth;
        }
      } else if (runW > 0) {
        this.ctx.fillStyle = runBg;
        fillRun(runX, runW);
        runW = 0;
      }
    }
    if (runW > 0) {
      this.ctx.fillStyle = runBg;
      fillRun(runX, runW);
    }
  }

  private drawRowText(screenY: number, cells: Cell[]) {
    const { horizontalPadding, fontSize, fontFamily } = this.config;
    const y = screenY * this.charHeight;
    const baseFont = fontSize + 'px ' + fontFamily;
    let currentFont = '';
    this.ctx.textAlign = 'center';

    for (let col = 0; col < cells.length; col++) {
      const cell = cells[col];
      const sizing = cell.textSizing;
      if (cell.char === '' || (sizing && (sizing.row !== 0 || sizing.col !== 0))) continue;

      const style = cell.style;
      const x = horizontalPadding + col * this.charWidth;
      const cellWidth = sizing
        ? sizing.scale * sizing.width * this.charWidth
        : this.isWideChar(cell.char) ? this.charWidth * 2 : this.charWidth;
      const cellHeight = sizing ? sizing.scale * this.charHeight : this.charHeight;
      const fraction = sizing?.denominator ? sizing.numerator / sizing.denominator : 1;
      const renderWidth = cellWidth * fraction;
      const renderHeight = cellHeight * fraction;
      const renderX = sizing
        ? x + (sizing.horizontalAlign === 1
            ? cellWidth - renderWidth
            : sizing.horizontalAlign === 2 ? (cellWidth - renderWidth) / 2 : 0)
        : x;
      const renderY = sizing
        ? y + (sizing.verticalAlign === 1
            ? cellHeight - renderHeight
            : sizing.verticalAlign === 2 ? (cellHeight - renderHeight) / 2 : 0)
        : y;
      const targetFontSize = sizing ? fontSize * sizing.scale * fraction : fontSize;
      if (cell.char !== ' ' && !style.hidden && !cell.imagePlaceholder && targetFontSize > 0) {
        this.ctx.fillStyle = this.resolveFg(style);
        if (!drawPowerline(this.ctx, cell.char, renderX, renderY, renderWidth, renderHeight)) {
          const fontPrefix = this.getFontPrefix(style);
          const sizedFont = sizing ? targetFontSize + 'px ' + fontFamily : baseFont;
          const targetFont = fontPrefix ? fontPrefix + sizedFont : sizedFont;
          if (targetFont !== currentFont) {
            this.ctx.font = targetFont;
            currentFont = targetFont;
          }
          const textX = renderX + renderWidth / 2;
          const textY = renderY + (renderHeight - targetFontSize) / 2;
          if (sizing) this.ctx.fillText(cell.char, textX, textY, renderWidth);
          else this.ctx.fillText(cell.char, textX, textY);
        }
      }
      if (style.underline && !cell.imagePlaceholder) {
        this.ctx.fillStyle = this.resolveFg(style);
        // Keep the underline inside the same physical edge as the background.
        const { d, f } = this.ctx.getTransform();
        const bottom = Math.round((y + cellHeight) * d + f);
        const thickness = Math.max(1, Math.round(d));
        this.ctx.fillRect(x, (bottom - thickness - f) / d, cellWidth, thickness / d);
      }
      if (style.strikethrough && !cell.imagePlaceholder) {
        this.ctx.fillStyle = this.resolveFg(style);
        this.ctx.fillRect(x, y + cellHeight / 2, cellWidth, 1);
      }
    }
    this.ctx.textAlign = 'start';
  }

  private cursorRect(col: number, row: number, cell?: Cell): CursorRect {
    const sizing = cell?.textSizing;
    const x = this.config.horizontalPadding + (col - (sizing?.col ?? 0)) * this.charWidth;
    const y = (row - (sizing?.row ?? 0)) * this.charHeight;
    const scale = sizing?.scale ?? 1;
    return {
      x: x * this.dpr,
      y: (y - this.frameOffset) * this.dpr,
      width: Math.max(1, scale * (sizing?.width ?? 1) * this.charWidth) * this.dpr,
      height: scale * this.charHeight * this.dpr,
    };
  }

  drawCursor(col: number, row: number, cell?: Cell) {
    this.nextCursor = this.cursorRect(col, row, cell);
  }

  // The backing canvas never contains the cursor. Restore only its previous
  // device pixels, including partially covered pixels at fractional scales.
  private presentCursor(next: CursorRect | null) {
    const old = this.cursor;
    if (old) {
      if (next && old.x === next.x && old.y === next.y &&
          old.width === next.width && old.height === next.height) return;
      const x = Math.max(0, Math.floor(old.x));
      const y = Math.max(0, Math.floor(old.y));
      const w = Math.min(this.canvas.width, Math.ceil(old.x + old.width)) - x;
      const h = Math.min(this.canvas.height, Math.ceil(old.y + old.height)) - y;
      if (w > 0 && h > 0) this.visibleCtx.drawImage(this.offscreen, x, y, w, h, x, y, w, h);
    }
    this.cursor = next;
    if (next) {
      this.visibleCtx.fillStyle = this.config.cursorColor;
      this.visibleCtx.globalAlpha = 0.95;
      this.visibleCtx.fillRect(next.x, next.y, next.width, next.height);
      this.visibleCtx.globalAlpha = 1;
    }
  }

  blinkCursor(visible: boolean, col: number, row: number, cell?: Cell) {
    if (!this.suspended) this.presentCursor(visible ? this.cursorRect(col, row, cell) : null);
  }

  hideCursor() {
    this.presentCursor(null);
  }

  drawSelection(startRow: number, startCol: number, endRow: number, endCol: number, viewStartRow: number) {
    this.ctx.fillStyle = 'rgba(255, 107, 107, 0.3)';

    for (let row = startRow; row <= endRow; row++) {
      const screenY = row - viewStartRow;
      if (screenY < 0 || screenY >= this.rows + 2) continue;

      const y = screenY * this.charHeight;
      const colStart = row === startRow ? startCol : 0;
      const lastCol = row === endRow ? endCol : this.cols - 1;
      if (lastCol < colStart) continue;

      const x = this.config.horizontalPadding + colStart * this.charWidth;
      const w = (lastCol - colStart + 1) * this.charWidth;
      this.ctx.fillRect(x, y, w, this.charHeight);
    }
  }

  drawVisibleRows(buffer: Cell[][], startRow: number, endRow: number) {
    for (let bufferY = startRow; bufferY < endRow && bufferY < buffer.length; bufferY++) {
      this.drawRowBackground(bufferY - startRow, buffer[bufferY], true);
    }
    for (let bufferY = Math.max(0, startRow - 6); bufferY < endRow && bufferY < buffer.length; bufferY++) {
      this.drawRowText(bufferY - startRow, buffer[bufferY]);
    }
  }

  drawVisibleRowBackgrounds(buffer: Cell[][], startRow: number, endRow: number) {
    for (let bufferY = startRow; bufferY < endRow && bufferY < buffer.length; bufferY++) {
      this.drawRowBackground(bufferY - startRow, buffer[bufferY]);
    }
  }

  drawVisibleRowText(buffer: Cell[][], startRow: number, endRow: number) {
    for (let bufferY = Math.max(0, startRow - 6); bufferY < endRow && bufferY < buffer.length; bufferY++) {
      this.drawRowText(bufferY - startRow, buffer[bufferY]);
    }
  }

  drawImages(
    images: TerminalImage[],
    startRow: number,
    endRow: number,
    layer: 'background' | 'below' | 'above' | 'all' = 'all',
  ) {
    for (const image of images) {
      if (image.row < endRow && image.row + image.heightCells > startRow) {
        this.protectedImageCacheIds.add(image.dataId ?? image.id);
      }
    }
    const orderedImages = images
      .filter((image) => {
        if (layer === 'all') return true;
        if (layer === 'background') return image.zIndex < KITTY_Z_INDEX_BELOW_CELL_BACKGROUNDS;
        if (layer === 'below') {
          return image.zIndex >= KITTY_Z_INDEX_BELOW_CELL_BACKGROUNDS && image.zIndex < 0;
        }
        return image.zIndex >= 0;
      })
      .sort(compareTerminalImageOrder);
    for (const image of orderedImages) {
      if (image.row >= endRow || image.row + image.heightCells <= startRow) continue;
      const source = this.getImageCanvas(image);
      if (!source) continue;

      const x = this.config.horizontalPadding + image.col * this.charWidth + image.offsetX;
      const y = (image.row - startRow) * this.charHeight + image.offsetY;
      const width = image.destinationPixelWidth ?? image.widthCells * this.charWidth;
      const height = image.destinationPixelHeight ?? image.heightCells * this.charHeight;
      this.ctx.drawImage(
        source,
        image.sourceX,
        image.sourceY,
        image.sourceWidth,
        image.sourceHeight,
        x,
        y,
        width,
        height,
      );
    }
  }

  private getImageCanvas(image: TerminalImage): CanvasImageSource | null {
    const cacheId = image.dataId ?? image.id;
    const cached = this.imageCache.get(cacheId);
    if (cached) {
      this.imageCache.delete(cacheId);
      this.imageCache.set(cacheId, cached);
      if (cached.kind !== 'ready') return null;
      if (cached.animated) this.animatedImageSeenThisFrame = true;
      return cached.source;
    }

    const pixelCount = image.kind === 'encoded' && image.animated
      ? image.decodedFramePixels ?? MAX_ANIMATED_IMAGE_FRAME_PIXELS
      : image.pixelWidth * image.pixelHeight;
    if (!this.evictImageCacheIfNeeded(pixelCount)) return null;

    if (image.kind === 'png' || image.kind === 'encoded') {
      const blob = new Blob([image.data], { type: image.mimeType });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      const loadingEntry: ImageCacheEntry = { kind: 'loading', url, pixelCount };
      this.imageCache.set(cacheId, loadingEntry);
      this.imageCachePixels += pixelCount;
      img.onload = () => {
        if (this.imageCache.get(cacheId) !== loadingEntry) {
          URL.revokeObjectURL(url);
          return;
        }
        if (image.kind === 'encoded' && image.animated) {
          this.imageCache.set(cacheId, { kind: 'ready', source: img, pixelCount, url, animated: true });
        } else {
          const canvas = document.createElement('canvas');
          canvas.width = image.pixelWidth;
          canvas.height = image.pixelHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            this.deleteImageCacheEntry(cacheId);
            return;
          }
          ctx.drawImage(img, 0, 0, image.pixelWidth, image.pixelHeight);
          URL.revokeObjectURL(url);
          this.imageCache.set(cacheId, { kind: 'ready', source: canvas, pixelCount, animated: false });
        }
        this.config.onImageLoad?.();
      };

      img.onerror = () => {
        if (this.imageCache.get(cacheId) === loadingEntry) {
          this.deleteImageCacheEntry(cacheId);
        }
      };
      img.src = url;
      return null;
    }

    const canvas = document.createElement('canvas');
    canvas.width = image.pixelWidth;
    canvas.height = image.pixelHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get image canvas context');
    ctx.putImageData(new ImageData(image.data, image.pixelWidth, image.pixelHeight), 0, 0);

    this.imageCache.set(cacheId, { kind: 'ready', source: canvas, pixelCount, animated: false });
    this.imageCachePixels += pixelCount;
    return canvas;
  }

  private evictImageCacheIfNeeded(incomingPixels: number): boolean {
    if (incomingPixels > MAX_IMAGE_CACHE_PIXELS) return false;

    while (
      this.imageCache.size >= MAX_IMAGE_CACHE_ENTRIES ||
      this.imageCachePixels + incomingPixels > MAX_IMAGE_CACHE_PIXELS
    ) {
      let oldestKey: number | undefined;
      for (const cacheId of this.imageCache.keys()) {
        if (!this.protectedImageCacheIds.has(cacheId)) {
          oldestKey = cacheId;
          break;
        }
      }
      if (oldestKey === undefined) return false;
      this.deleteImageCacheEntry(oldestKey);
    }
    return true;
  }


  pruneImageCache(retainedCacheIds: ReadonlySet<number>) {
    for (const cacheId of this.imageCache.keys()) {
      if (!retainedCacheIds.has(cacheId)) this.deleteImageCacheEntry(cacheId);
    }
  }

  private deleteImageCacheEntry(imageId: number) {
    const entry = this.imageCache.get(imageId);
    if (!entry) return;
    if (entry.kind === 'loading') URL.revokeObjectURL(entry.url);
    else if (entry.url) URL.revokeObjectURL(entry.url);
    this.imageCachePixels -= entry.pixelCount;
    this.imageCache.delete(imageId);
  }

  setAnimationsEnabled(enabled: boolean) {
    if (this.animationsEnabled === enabled) return;
    this.animationsEnabled = enabled;
    this.updateAnimatedImageTimer();
    if (enabled && this.animatedImageSeenThisFrame) this.config.onImageLoad?.();
  }

  private updateAnimatedImageTimer() {
    if (this.animationsEnabled && this.animatedImageSeenThisFrame) {
      if (this.animatedImageTimer === null) {
        this.animatedImageTimer = setInterval(() => this.config.onImageLoad?.(), 33);
      }
      return;
    }
    if (this.animatedImageTimer !== null) {
      clearInterval(this.animatedImageTimer);
      this.animatedImageTimer = null;
    }
  }

  hasTextFrame(): boolean {
    return this.textViewport !== null;
  }

  isPlainText(buffer: Cell[][], start: number, end: number, scrollback: number,
              dirty: Set<number> | 'all'): boolean {
    // OSC 66 cells can overlap from six preceding rows. Unchanged rows of a
    // retained text viewport have already passed this check.
    const view = this.textViewport;
    const from = Math.max(0, start - 6);
    if (view && view.start === start && view.end === end &&
        view.scrollback === scrollback && dirty !== 'all') {
      for (const index of dirty) {
        const row = index + scrollback;
        if (row >= from && row < end && buffer[row].some(cell => cell.textSizing)) return false;
      }
    } else {
      for (let row = from; row < end; row++) {
        if (buffer[row].some(cell => cell.textSizing)) return false;
      }
    }
    return true;
  }

  // Reuse only plain text frames. A full clear (scroll, resize, selection,
  // images or a font change) invalidates the retained viewport.
  drawTextFrame(buffer: Cell[][], start: number, end: number, offset: number,
                scrollback: number, dirty: Set<number> | 'all') {
    const previous = this.textViewport;
    // Descenders can enter the top of the viewport. Once scrollback is full,
    // its last row can change while every visible cell remains the same.
    const retainedStart = Math.max(0, start - 1);
    if (!previous || previous.start !== start || previous.end !== end ||
        previous.offset !== offset || previous.scrollback !== scrollback) {
      this.clear();
      this.beginDraw(offset);
      this.drawVisibleRowBackgrounds(buffer, start, end);
      this.drawVisibleRowText(buffer, start, end);
      this.textViewport = {
        start, end, offset, scrollback,
        rows: buffer.slice(retainedStart, end).map(row => row.slice()),
      };
      return;
    }

    // A dirty mark means the parser wrote to a row, not that its pixels changed.
    // Walk in screen order even if the TUI updated the footer before the header.
    let first = -1;
    let last = -1;
    for (let row = retainedStart; row < end; row++) {
      if (dirty !== 'all' && !dirty.has(row - scrollback)) continue;
      const index = row - retainedStart;
      if (sameTextRow(previous.rows[index], buffer[row])) continue;
      previous.rows[index] = buffer[row].slice();
      if (first < 0) {
        this.beginDraw(offset);
        first = row;
      } else if (row > last + 3) {
        // Disjoint bands, including one row of glyph overhang on each side.
        this.drawTextBand(buffer, previous, first, last);
        first = row;
      }
      last = row;
    }
    if (first < 0) {
      this.cursorOnly = true;
      this.nextCursor = null;
      return;
    }
    this.drawTextBand(buffer, previous, first, last);
  }

  private drawTextBand(buffer: Cell[][], view: TextViewport, first: number, last: number) {
    const { start, end, offset } = view;
    // Clip at the same physical edges as the neighboring cell backgrounds.
    // Replay an extra row on either side to include glyph overhang.
    const top = Math.round(((first - start - 1) * this.charHeight - offset) * this.dpr);
    const bottom = Math.round(((last - start + 2) * this.charHeight - offset) * this.dpr);
    this.ctx.save();
    this.ctx.resetTransform();
    this.ctx.beginPath();
    this.ctx.rect(0, top, this.canvas.width, bottom - top);
    this.ctx.clip();
    this.ctx.fillStyle = this.config.defaultBg;
    this.ctx.fillRect(0, top, this.canvas.width, bottom - top);
    // Use the same transform operations as beginDraw. Pre-multiplying a
    // fractional offset in JS can round a half-pixel edge to the other row.
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.translate(0, -offset);
    const from = Math.max(start, first - 2);
    const to = Math.min(end, last + 3);
    for (let row = from; row < to; row++) this.drawRowBackground(row - start, buffer[row]);
    // The row above the viewport can still contribute descenders. Match
    // drawVisibleRowText when a changed band reaches the top of the canvas.
    for (let row = Math.max(0, first - 2); row < to; row++) this.drawRowText(row - start, buffer[row]);
    this.ctx.restore();
  }

  // ─── Style helpers ─────────────────────────────────────

  private resolveNormalFg(style: TextStyle): string {
    return style.fg ?? this.config.defaultFg;
  }

  private resolveFg(style: TextStyle): string {
    const fg = this.resolveNormalFg(style);

    if (style.inverse) {
      return style.bg === 'transparent' ? this.config.defaultBg : style.bg;
    }
    if (style.dim) {
      return this.blendWithBg(fg, 0.5);
    }
    return fg;
  }

  private resolveBg(style: TextStyle): string {
    if (style.inverse) {
      return this.resolveNormalFg(style);
    }
    return style.bg === 'transparent' ? this.config.defaultBg : style.bg;
  }

  private getFontPrefix(style: TextStyle): string {
    const parts: string[] = [];
    if (style.italic) parts.push('italic');
    if (style.bold) parts.push('bold');
    return parts.length > 0 ? parts.join(' ') + ' ' : '';
  }

  private blendWithBg(fgHex: string, alpha: number): string {
    const fg = this.parseColor(fgHex);
    const bg = this.parseColor(this.config.defaultBg);
    if (!fg || !bg) return fgHex;

    const r = Math.round(fg.r * alpha + bg.r * (1 - alpha));
    const g = Math.round(fg.g * alpha + bg.g * (1 - alpha));
    const b = Math.round(fg.b * alpha + bg.b * (1 - alpha));
    return `rgb(${r},${g},${b})`;
  }

  private colorCache = new Map<string, { r: number; g: number; b: number } | null>();

  private parseColor(color: string): { r: number; g: number; b: number } | null {
    const cached = this.colorCache.get(color);
    if (cached !== undefined) return cached;

    let result: { r: number; g: number; b: number } | null = null;

    if (color.startsWith('#')) {
      const hex = color.slice(1);
      if (hex.length === 3) {
        result = {
          r: parseInt(hex[0] + hex[0], 16),
          g: parseInt(hex[1] + hex[1], 16),
          b: parseInt(hex[2] + hex[2], 16),
        };
      } else if (hex.length === 6) {
        result = {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
        };
      }
    } else if (color.startsWith('rgb')) {
      const match = color.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (match) {
        result = { r: +match[1], g: +match[2], b: +match[3] };
      }
    }

    if (this.colorCache.size > 512) {
      const first = this.colorCache.keys().next().value;
      if (first !== undefined) this.colorCache.delete(first);
    }
    this.colorCache.set(color, result);
    return result;
  }

  // ─── Character width detection ─────────────────────────

  private wideCharCache = new Map<string, boolean>();

  private isWideChar(char: string): boolean {
    const cached = this.wideCharCache.get(char);
    if (cached !== undefined) return cached;

    const code = char.codePointAt(0)!;
    const isWide =
      (code >= 0xAC00 && code <= 0xD7AF) ||
      (code >= 0x1100 && code <= 0x11FF) ||
      (code >= 0x3130 && code <= 0x318F) ||
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0x20000 && code <= 0x2A6DF) ||  // CJK Ext-B
      (code >= 0x2A700 && code <= 0x2CEAF) ||  // CJK Ext-C/D/E/F
      (code >= 0xF900 && code <= 0xFAFF) ||    // CJK Compatibility Ideographs
      (code >= 0x3040 && code <= 0x309F) ||
      (code >= 0x30A0 && code <= 0x30FF) ||
      (code >= 0xFF00 && code <= 0xFFEF);

    if (this.wideCharCache.size >= 2048) {
      const first = this.wideCharCache.keys().next().value;
      if (first !== undefined) this.wideCharCache.delete(first);
    }
    this.wideCharCache.set(char, isWide);
    return isWide;
  }

  resetImageCache() {
    if (this.animatedImageTimer !== null) {
      clearInterval(this.animatedImageTimer);
      this.animatedImageTimer = null;
    }
    while (this.imageCache.size > 0) {
      const imageId = this.imageCache.keys().next().value as number | undefined;
      if (imageId === undefined) break;
      this.deleteImageCacheEntry(imageId);
    }
    this.imageCachePixels = 0;
    this.animatedImageSeenThisFrame = false;
  }

  destroy() {
    this.resetImageCache();
    this.colorCache.clear();
    this.wideCharCache.clear();
  }
}
