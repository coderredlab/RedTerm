// Only coalesce display operations. Keep queries, images, other OSC, incomplete
// escapes and transitions into/out of an open sync block immediate.
export type TextOutput = "text" | "redraw" | "scroll" | false;

export function classifyTextChunks(chunks: readonly { text: string }[], head: number): TextOutput {
  let kind: TextOutput = "text";
  let synchronized = false;
  for (let i = head; i < chunks.length; i++) {
    // Herdr resets OSC 8 before painting each frame. Only mask complete
    // empty closes for classification. A separator keeps CSI fragments apart,
    // and the parser still receives every byte, including the link reset.
    const raw = chunks[i].text;
    const text = raw.includes("\x1b]8;;") ? raw.replaceAll("\x1b]8;;\x1b\\", "\0") : raw;
    if (/[\x07\x90\x9b\x9d\x9f]|\x1b(?!\[(?:[0-9;:]*[ABCDEFGHJKSTXdfm]|(?:\d+;\d+)?r|\?(?:25|2026)[hl]))/.test(text)) return false;
    // A line feed or explicit scroll anywhere in the batch wins over cursor
    // positioning. Keep scrolling logs moving at their normal cadence.
    if (/\n|\x1b\[[0-9;]*[STr]/.test(text)) kind = "scroll";
    else if (kind === "text" && /\r|\x1b\[[0-9;]*[ABCDEFGHJKXdf]/.test(text)) kind = "redraw";
    if (!text.includes("\x1b[?2026")) continue;
    for (const marker of text.matchAll(/\x1b\[\?2026([hl])/g)) {
      const opening = marker[1] === "h";
      if (opening === synchronized) return false;
      synchronized = opening;
    }
  }
  return synchronized ? false : kind;
}

// WebKitGTK composites the terminal surface even for a one-cell change.
// Give short bursts and interactive echoes priority. Once a TUI is repeatedly
// repainting lines, leave more time for adjacent updates to coalesce.
export class TextFramePacer {
  private burstSince = Infinity;
  private burstKind: TextOutput = false;
  private lastOutput = -Infinity;
  private lastPaint = -Infinity;
  private interactiveUntil = -Infinity;
  private streak = 0;
  private due = -Infinity;
  private interval = 0;
  private joinAfter = -Infinity;

  get cadence() { return this.interval; }

  // Allow one early join to align out-of-phase panes. Subsequent
  // deadlines can absorb timer jitter without speeding up a busy pane.
  canJoin(now: number) {
    const early = this.delay(now);
    return early <= 3 || (now >= this.joinAfter && early <= this.interval / 2);
  }

  presented(now: number) {
    if (this.delay(now) > 3) this.joinAfter = now + this.interval * 4;
    // Inputs arriving before the pending RAF are folded into it. Count
    // this queued paint as activity so that the next chunk stays in the burst.
    this.lastOutput = now;
    this.lastPaint = now;
  }

  input(now: number) {
    this.interactiveUntil = now + 250;
    this.streak = 0;
    this.burstKind = false;
  }

  delay(now: number) {
    return Math.max(0, this.due - now);
  }

  defer(now: number, output: TextOutput, background = false, largeGpuFrame = false): boolean {
    if (!output || now < this.interactiveUntil) {
      this.streak = 0;
      this.burstKind = false;
      this.lastPaint = now;
      return false;
    }
    this.streak = now - this.lastOutput < (background ? 220 : 110) ? this.streak + 1 : 1;
    this.lastOutput = now;
    // Only extend a continuous run of the same kind. Scrolling on a large
    // wgpu surface composites the entire viewport for each submitted frame.
    const kind = !background && (output === "redraw" || (largeGpuFrame && output === "scroll"))
      ? output : false;
    if (this.streak === 1 || this.burstKind !== kind) this.burstSince = now;
    this.burstKind = kind;
    const sustained = kind && now - this.burstSince >= 500;
    let interval = output === "text" ? 46 : 80;
    if (background || (sustained && kind === "redraw")) interval = 160;
    else if (sustained) interval = 112;
    this.interval = interval;
    this.due = this.lastPaint + interval;
    if (this.streak > (background ? 1 : 4) && now < this.due) return true;
    this.lastPaint = now;
    return false;
  }
}

// One queue per WebView. Only panes already waiting for their local text
// deadline can join a paint. No extra animation frame is requested at idle.
export class TextFrameQueue {
  constructor(private readonly clock = {
    now: () => performance.now(),
    set: (task: () => void, delay: number) => window.setTimeout(task, delay),
    clear: (id: number) => window.clearTimeout(id),
  }) {}

  private waiting = new Map<TextFramePacer, () => void>();
  private timer: number | null = null;
  private deadline = Infinity;

  has(pacer: TextFramePacer) {
    return this.waiting.has(pacer);
  }

  schedule(pacer: TextFramePacer, now: number, paint: () => void) {
    this.waiting.set(pacer, paint);
    const due = now + pacer.delay(now);
    if (due < this.deadline) this.arm(now, due);
  }

  cancel(pacer: TextFramePacer) {
    if (this.waiting.delete(pacer) && !this.waiting.size) this.disarm();
  }

  private disarm() {
    if (this.timer !== null) this.clock.clear(this.timer);
    this.timer = null;
    this.deadline = Infinity;
  }

  private arm(now: number, due: number) {
    this.disarm();
    this.deadline = due;
    this.timer = this.clock.set(() => this.flush(this.clock.now()), Math.ceil(due - now));
  }

  private flush(now: number) {
    this.disarm();
    const ready = new Set<number>();
    for (const pacer of this.waiting.keys()) {
      if (!pacer.delay(now)) ready.add(pacer.cadence);
    }
    // All callbacks request their own RAF synchronously before WebKit
    // composites the window. Never postpone an earlier or unrelated timer.
    const paints: (() => void)[] = [];
    let next = Infinity;
    for (const [pacer, paint] of this.waiting) {
      if (ready.has(pacer.cadence) && pacer.canJoin(now)) {
        this.waiting.delete(pacer);
        pacer.presented(now);
        paints.push(paint);
      } else {
        next = Math.min(next, now + pacer.delay(now));
      }
    }
    if (next < Infinity) this.arm(now, next);
    for (const paint of paints) paint();
  }
}

export const textFrames = new TextFrameQueue();

const BLINK_INTERVAL = 530;
const blinking = new Set<() => void>();
let blinkTimer: number | undefined;

// One WebKit presentation per blink even when panes were opened at
// different times. Each pane still owns its own visibility and phase.
export function subscribeCursorBlink(blink: () => void, shared: boolean) {
  if (!shared) {
    const timer = window.setInterval(blink, BLINK_INTERVAL);
    return () => window.clearInterval(timer);
  }
  blinking.add(blink);
  blinkTimer ??= window.setInterval(() => {
    for (const tick of blinking) tick();
  }, BLINK_INTERVAL);
  return () => {
    if (!blinking.delete(blink) || blinking.size) return;
    window.clearInterval(blinkTimer);
    blinkTimer = undefined;
  };
}
