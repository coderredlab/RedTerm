import type { GpuState } from '../stores/gpu-status';
import { GpuFrameVerificationError } from './gpu-errors';
import type { WgpuSurface } from './wgpu-surface';
import { drawPowerline } from './powerline';
import type { Cell, DirtyRows, TerminalImage, TextStyle } from './ansi-parser';

export interface CanvasRendererConfig {
  fontSize: number;
  fontFamily: string;
  lineHeightMultiplier: number;
  defaultFg: string;
  defaultBg: string;
  cursorColor: string;
  horizontalPadding: number;
  onImageLoad?: () => void;
  onGpuState?: (state: GpuState | null) => void;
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
function sameTextCell(a: Cell, b: Cell): boolean {
  return a === b || (a.char === b.char && a.style === b.style &&
    !!a.imagePlaceholder === !!b.imagePlaceholder);
}

// WebKit can round partial coverage differently when a clip cuts through a
// fractional underline or strike. Check both sides, including a wide lead.
function decorationAtEdge(cells: Cell[], edge: number): boolean {
  for (let col = Math.max(0, edge - 2); col <= edge && col < cells.length; col++) {
    const style = cells[col].style;
    if (style.underline || style.strikethrough) return true;
  }
  return false;
}

const REPLAY_ROWS = 2;
const DAMAGE_COLUMNS = 2;
const REPLAY_COLUMNS = 3;
// Keep small savings in a single clip to avoid extra canvas state changes.
const MIN_SPLIT_SAVINGS = 12;

// Estimate the cells visited by both paint loops, including glyph overhang.
// Ignore viewport clipping and any expansion for text decorations here.
function bandCells(rows: number, columns: number): number {
  return (rows + 2 * REPLAY_ROWS) * (columns + 2 * (DAMAGE_COLUMNS + REPLAY_COLUMNS));
}

export class CanvasRenderer {
  private gpu?: WgpuSurface;
  private gpuGeneration = 0;
  private gpuStarting = false;
  private gpuEnabled = false;
  private gpuFailed = false;
  private gpuRequest?: AbortController;
  private gpuRetryTimer?: number;
  private gpuRetried = false;
  private canvas: HTMLCanvasElement;
  private visibleCtx: CanvasRenderingContext2D;
  // Direct rendering reuses the offscreen canvas for just the pixels under
  // the cursor. Other backends retain the full double buffer.
  private readonly cursorBackup?: CanvasRenderingContext2D;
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

  constructor(canvas: HTMLCanvasElement, config?: Partial<CanvasRendererConfig>, direct = false) {
    this.canvas = canvas;
    this.config = { ...DEFAULT_CONFIG, ...config };
    const visibleCtx = canvas.getContext('2d', { alpha: false });
    if (!visibleCtx) throw new Error('Failed to get 2d context');
    this.visibleCtx = visibleCtx;
    this.offscreen = document.createElement('canvas');
    const offCtx = this.offscreen.getContext('2d', { alpha: false });
    if (!offCtx) throw new Error('Failed to get offscreen 2d context');
    this.ctx = direct ? visibleCtx : offCtx;
    if (direct) this.cursorBackup = offCtx;
    this.dpr = window.devicePixelRatio || 1;
  }

  setGpuEnabled(enabled: boolean) {
    if (this.gpuEnabled === enabled) return;
    this.gpuEnabled = enabled;
    if (enabled) {
      this.gpuFailed = this.gpuRetried = false;
      void this.startGpu();
    } else {
      // Cancel in-flight initialization as well as a visible GPU layer.
      // A retained bitmap might only contain the background of a patch.
      this.releaseGpu();
      this.textViewport = null;
      this.cursor = null;
      this.nextCursor = null;
      if (!this.suspended) this.config.onImageLoad?.();
    }
  }

  retryGpu() {
    if (!this.gpuEnabled || this.suspended || !this.gpuFailed) return;
    this.gpuFailed = false;
    this.gpuRetried = false;
    void this.startGpu();
  }

  private releaseGpu() {
    this.gpuGeneration++;
    this.gpuRequest?.abort();
    this.gpuRequest = undefined;
    if (this.gpuRetryTimer !== undefined) window.clearTimeout(this.gpuRetryTimer);
    this.gpuRetryTimer = undefined;
    this.gpuStarting = false;
    this.config.onGpuState?.(null);
    const gpu = this.gpu;
    this.gpu = undefined;
    gpu?.destroy();
  }

  private failGpu(error: unknown, lost = false) {
    // A driver can return a bad first frame even after creating a context.
    // Share one retry with runtime loss. Missing adapters never retry.
    const transient = (lost && !!this.gpu) || error instanceof GpuFrameVerificationError;
    const recover = transient && !this.gpuRetried;
    this.releaseGpu();
    this.gpuFailed = !recover;
    this.textViewport = null;
    this.cursor = null;
    this.nextCursor = null;
    if (recover) {
      this.gpuRetried = true;
      this.config.onGpuState?.('recovering');
      this.gpuRetryTimer = window.setTimeout(() => {
        this.gpuRetryTimer = undefined;
        void this.startGpu();
      }, 1500);
    } else {
      this.config.onGpuState?.('fallback');
    }
    console.warn('[Terminal] wgpu unavailable, using Canvas', error);
    this.config.onImageLoad?.();
  }

  private async startGpu() {
    // Guard the import itself so Canvas-only builds omit generated Wasm assets.
    if (import.meta.env.VITE_REDTERM_WGPU !== '1' || !this.gpuEnabled || this.suspended) return;
    if (this.gpu || this.gpuStarting || this.gpuRetryTimer !== undefined || !this.savedWidth || !this.savedHeight) return;
    if (this.gpuFailed) {
      this.config.onGpuState?.('fallback');
      return;
    }
    const generation = ++this.gpuGeneration;
    const request = new AbortController();
    this.gpuRequest = request;
    this.gpuStarting = true;
    this.config.onGpuState?.('starting');
    try {
      const { openGpu } = await import('./wgpu-surface');
      if (generation !== this.gpuGeneration) return;
      const gpu = await openGpu(this.canvas, {
        background: style => this.rgb(this.resolveBg(style)),
        paint: (ctx, cell) => this.drawRowText(0, [cell], 0, 1, ctx, 0),
        lost: () => {
          if (generation === this.gpuGeneration) this.failGpu('Graphics context lost', true);
        },
      }, request.signal);
      if (generation !== this.gpuGeneration) {
        gpu.destroy();
        return;
      }
      this.gpu = gpu;
      this.gpuRequest = undefined;
      this.gpuStarting = false;
      this.config.onGpuState?.(gpu.backend);
      this.config.onImageLoad?.();
    } catch (error) {
      if (generation === this.gpuGeneration) this.failGpu(error);
    }
  }

  private rgb(color: string) {
    const c = this.parseColor(color);
    if (!c) throw Error('Unsupported terminal color');
    return c.r << 16 | c.g << 8 | c.b;
  }

  get gpuReady() { return !!this.gpu; }
  get largeGpuFrame() { return (this.gpu?.presentedPixels ?? 0) >= 2 * 1024 * 1024; }

  drawGpuFrame(buffer: Cell[][], start: number, end: number, offset: number,
               scrollback: number, dirty: DirtyRows | 'all', cursor: { col: number; row: number } | null) {
    if (!this.gpu || this.suspended) return false;
    this.frameOffset = offset;
    try {
      const drawn = this.gpu.paint(buffer, start, end, scrollback, dirty, offset, {
        width: this.charWidth, height: this.charHeight, dpr: this.dpr,
        padding: this.config.horizontalPadding, background: this.rgb(this.config.defaultBg),
        cursor: this.rgb(this.config.cursorColor),
      }, cursor ? this.cursorRect(cursor.col, cursor.row) : null);
      if (drawn) {
        this.textViewport = null;
        this.cursor = null;
        this.animatedImageSeenThisFrame = false;
        this.updateAnimatedImageTimer();
      }
      return drawn;
    } catch (error) {
      this.failGpu(error, true);
      return false;
    }
  }

  measureFont() {
    this.gpu?.invalidate();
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
    this.releaseGpu();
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
    this.gpu?.invalidate();
    void this.startGpu();
    this.canvas.width = this.savedWidth;
    this.canvas.height = this.savedHeight;

    this.offscreen.width = this.cursorBackup ? 0 : this.savedWidth;
    this.offscreen.height = this.cursorBackup ? 0 : this.savedHeight;
    this.cursor = null;
    this.textViewport = null;

    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.font = `${this.config.fontSize}px ${this.config.fontFamily}`;
    this.ctx.textBaseline = 'top';
  }


  /** 런타임에 config 업데이트 (폰트 크기, 색상 등). 호출 후 measureFont()→resize() 필요. */
  updateConfig(newConfig: Partial<CanvasRendererConfig>) {
    this.textViewport = null;
    this.gpu?.invalidate();
    this.config = { ...this.config, ...newConfig };
  }

  clear() {
    this.gpu?.hide();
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
    // Restore before repainting a band, including when the old cursor is
    // outside the band and the new frame hides or moves it.
    if (this.cursorBackup && this.cursor) this.presentCursor(null);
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
    if (!this.cursorBackup) this.visibleCtx.drawImage(this.offscreen, 0, 0);
    this.cursor = null;
    this.presentCursor(this.nextCursor);
    this.updateAnimatedImageTimer();
  }

  drawRow(screenY: number, cells: Cell[]) {
    this.drawRowBackground(screenY, cells, true);
    this.drawRowText(screenY, cells);
  }

  private drawRowBackground(screenY: number, cells: Cell[], clearDefaultBackground = false,
                            fromCol = 0, toCol = cells.length) {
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
    const end = Math.min(toCol, cells.length);
    for (let col = fromCol; col < end; col++) {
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

  private drawRowText(screenY: number, cells: Cell[], fromCol = 0, toCol = cells.length,
                      ctx = this.ctx, horizontalPadding = this.config.horizontalPadding) {
    const { fontSize, fontFamily } = this.config;
    const y = screenY * this.charHeight;
    const baseFont = fontSize + 'px ' + fontFamily;
    let currentFont = '';
    ctx.textAlign = 'center';

    const end = Math.min(toCol, cells.length);
    for (let col = fromCol; col < end; col++) {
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
        ctx.fillStyle = this.resolveFg(style);
        if (!drawPowerline(ctx, cell.char, renderX, renderY, renderWidth, renderHeight)) {
          const fontPrefix = this.getFontPrefix(style);
          const sizedFont = sizing ? targetFontSize + 'px ' + fontFamily : baseFont;
          const targetFont = fontPrefix ? fontPrefix + sizedFont : sizedFont;
          if (targetFont !== currentFont) {
            ctx.font = targetFont;
            currentFont = targetFont;
          }
          const textX = renderX + renderWidth / 2;
          const textY = renderY + (renderHeight - targetFontSize) / 2;
          if (sizing) ctx.fillText(cell.char, textX, textY, renderWidth);
          else ctx.fillText(cell.char, textX, textY);
        }
      }
      if (style.underline && !cell.imagePlaceholder) {
        ctx.fillStyle = this.resolveFg(style);
        // Keep the underline inside the same physical edge as the background.
        const { d, f } = ctx.getTransform();
        const bottom = Math.round((y + cellHeight) * d + f);
        const thickness = Math.max(1, Math.round(d));
        ctx.fillRect(x, (bottom - thickness - f) / d, cellWidth, thickness / d);
      }
      if (style.strikethrough && !cell.imagePlaceholder) {
        ctx.fillStyle = this.resolveFg(style);
        ctx.fillRect(x, y + cellHeight / 2, cellWidth, 1);
      }
    }
    ctx.textAlign = 'start';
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

  // Round outwards in device pixels to include partially covered edges.
  private copyCursorPixels(rect: CursorRect, save: boolean) {
    const x = Math.max(0, Math.floor(rect.x));
    const y = Math.max(0, Math.floor(rect.y));
    const w = Math.min(this.canvas.width, Math.ceil(rect.x + rect.width)) - x;
    const h = Math.min(this.canvas.height, Math.ceil(rect.y + rect.height)) - y;
    if (w <= 0 || h <= 0) return;
    if (save && this.cursorBackup) {
      if (this.offscreen.width < w) this.offscreen.width = w;
      if (this.offscreen.height < h) this.offscreen.height = h;
      this.cursorBackup.drawImage(this.canvas, x, y, w, h, 0, 0, w, h);
    } else {
      this.visibleCtx.drawImage(this.offscreen, this.cursorBackup ? 0 : x,
        this.cursorBackup ? 0 : y, w, h, x, y, w, h);
    }
  }

  private presentCursor(next: CursorRect | null) {
    if (this.gpu?.active) {
      try { this.gpu.blink(next); }
      catch (error) { this.failGpu(error, true); }
      return;
    }
    const old = this.cursor;
    if (old === next || (old && next && old.x === next.x && old.y === next.y &&
        old.width === next.width && old.height === next.height)) return;
    if (this.cursorBackup) {
      this.visibleCtx.save();
      this.visibleCtx.resetTransform();
    }
    if (old) this.copyCursorPixels(old, false);
    this.cursor = next;
    if (next) {
      if (this.cursorBackup) this.copyCursorPixels(next, true);
      this.visibleCtx.fillStyle = this.config.cursorColor;
      this.visibleCtx.globalAlpha = 0.95;
      this.visibleCtx.fillRect(next.x, next.y, next.width, next.height);
      this.visibleCtx.globalAlpha = 1;
    }
    if (this.cursorBackup) this.visibleCtx.restore();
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
    return !!this.gpu?.active || this.textViewport !== null;
  }

  isPlainText(buffer: Cell[][], start: number, end: number, scrollback: number,
              dirty: DirtyRows | 'all'): boolean {
    // OSC 66 cells can overlap from six preceding rows. Unchanged rows of a
    // retained text viewport have already passed this check.
    const view = this.gpu?.view ?? this.textViewport;
    const from = Math.max(0, start - 6);
    if (view && view.start === start && view.end === end &&
        view.scrollback === scrollback && dirty !== 'all') {
      for (const index of dirty) {
        const row = index + scrollback;
        if (row < from || row >= end) continue;
        const cells = buffer[row];
        const span = dirty.columns?.[index];
        const limit = span?.end ?? cells.length;
        for (let col = span?.start ?? 0; col < limit; col++) {
          if (cells[col].textSizing) return false;
        }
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
                scrollback: number, dirty: DirtyRows | 'all') {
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
    let left = Infinity;
    let right = 0;
    for (let row = retainedStart; row < end; row++) {
      if (dirty !== 'all' && !dirty.has(row - scrollback)) continue;
      const index = row - retainedStart;
      const before = previous.rows[index];
      const cells = buffer[row];
      let lo = 0;
      let hi = cells.length;
      if (before.length === hi) {
        const span = dirty !== 'all' && dirty.columns?.[row - scrollback];
        if (span) {
          lo = span.start;
          hi = span.end;
        }
        while (lo < hi && sameTextCell(before[lo], cells[lo])) lo++;
        if (lo === hi) continue;
        while (hi > lo + 1 && sameTextCell(before[hi - 1], cells[hi - 1])) hi--;
        for (let col = lo; col < hi; col++) before[col] = cells[col];
      } else {
        // Clear the previous line's tail even when the new row is shorter.
        previous.rows[index] = cells.slice();
        hi = Infinity;
      }
      if (first < 0) {
        this.beginDraw(offset);
        first = row;
      } else if (row > last + 3 ||
          bandCells(row - first + 1, Math.max(right, hi) - Math.min(left, lo)) >
          bandCells(last - first + 1, right - left) + bandCells(1, hi - lo) + MIN_SPLIT_SAVINGS) {
        // Nearby rows can change at opposite ends of the screen. Avoid
        // repainting all the text between them just to use one rectangle.
        this.drawTextBand(buffer, previous, first, last, left, right);
        first = row;
        left = Infinity;
        right = 0;
      }
      last = row;
      left = Math.min(left, lo);
      right = Math.max(right, hi);
    }
    if (first < 0) {
      this.cursorOnly = true;
      this.nextCursor = null;
      return;
    }
    this.drawTextBand(buffer, previous, first, last, left, right);
  }

  private drawTextBand(buffer: Cell[][], view: TextViewport, first: number, last: number,
                       left: number, right: number) {
    const { start, end, offset } = view;
    // Clip at the same physical edges as the neighboring cell backgrounds.
    // Replay an extra row on either side to include glyph overhang.
    const top = Math.round(((first - start - 1) * this.charHeight - offset) * this.dpr);
    const bottom = Math.round(((last - start + 2) * this.charHeight - offset) * this.dpr);
    // A wide glyph can occupy the next cell and spill into one more. Include
    // that space in the damage, then replay neighbors that can reach the clip.
    const from = Math.max(0, first - REPLAY_ROWS);
    const to = Math.min(end, last + 1 + REPLAY_ROWS);
    let clipLeft = left - DAMAGE_COLUMNS;
    let clipRight = right + DAMAGE_COLUMNS;
    for (let row = from; row < to; row++) {
      if (clipLeft > 0 && decorationAtEdge(buffer[row], clipLeft)) clipLeft = 0;
      if (clipRight < this.cols && decorationAtEdge(buffer[row], clipRight)) clipRight = this.cols;
    }
    const { horizontalPadding } = this.config;
    const x = clipLeft <= 0 ? 0 : Math.round((horizontalPadding + clipLeft * this.charWidth) * this.dpr);
    const xEnd = clipRight >= this.cols ? this.canvas.width
      : Math.round((horizontalPadding + clipRight * this.charWidth) * this.dpr);
    const fromCol = Math.max(0, clipLeft - REPLAY_COLUMNS);
    const toCol = clipRight + REPLAY_COLUMNS;
    this.ctx.save();
    this.ctx.resetTransform();
    this.ctx.beginPath();
    this.ctx.rect(x, top, xEnd - x, bottom - top);
    this.ctx.clip();
    this.ctx.fillStyle = this.config.defaultBg;
    this.ctx.fillRect(x, top, xEnd - x, bottom - top);
    // Use the same transform operations as beginDraw. Pre-multiplying a
    // fractional offset in JS can round a half-pixel edge to the other row.
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.translate(0, -offset);
    for (let row = Math.max(start, from); row < to; row++) {
      this.drawRowBackground(row - start, buffer[row], false, fromCol, toCol);
    }
    // The row above the viewport can still contribute descenders. Match
    // drawVisibleRowText when a changed band reaches the top of the canvas.
    for (let row = from; row < to; row++) {
      this.drawRowText(row - start, buffer[row], fromCol, toCol);
    }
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
    this.gpuEnabled = false;
    this.releaseGpu();
    this.resetImageCache();
    this.colorCache.clear();
    this.wideCharCache.clear();
  }
}
