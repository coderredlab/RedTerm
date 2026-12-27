// @ts-ignore Bun supplies this module at test time.
import { expect, test } from "bun:test";
import { classifyTextChunks, subscribeCursorBlink, TextFramePacer, TextFrameQueue } from "./text-frame-pacer";
import { findUrlAtCell } from "./terminal-links";
import { AnsiParser } from "./ansi-parser";

test("short bursts, slow output and interactive echoes render immediately", () => {
  const pacer = new TextFramePacer();
  for (const t of [0, 16, 32, 48]) expect(pacer.defer(t, "text")).toBe(false);
  expect(pacer.defer(64, "text")).toBe(true);
  pacer.input(65);
  for (let t = 80; t < 310; t += 16) expect(pacer.defer(t, "text")).toBe(false);
  for (let t = 400; t < 900; t += 50) expect(pacer.defer(t, "text")).toBe(false);
});

test("only ordinary text, formatting and cursor moves can wait for another frame", () => {
  const ordinary = { text: "\x1b[2;1H\x1b[36m한글\x1b[0m\r\n" };
  for (const text of ["\x1b[6n", "\x1b[?2026h", "\x1b_G", "\x1b]66;", "\x07", "\x1b[3;"]) {
    expect(classifyTextChunks([ordinary, { text }], 0)).toBe(false);
    expect(classifyTextChunks([{ text }, ordinary], 1)).toBe("scroll");
  }
});

test("a deferred link stays clickable until the final queued write is presented", () => {
  const parser = new AnsiParser(40, 5);
  const pacer = new TextFramePacer();
  const pending: { text: string }[] = [];
  const point = { col: 3, row: 0 };
  const link = () => findUrlAtCell(parser.getFullBuffer(), point)?.url;
  function frame(time: number, url?: string) {
    if (url) pending.push({ text: "\x1b[H\x1b[2K" + url });
    if (pacer.defer(time, pending.length > 0 && classifyTextChunks(pending, 0))) return;
    for (const chunk of pending) parser.write(chunk.text);
    pending.length = 0;
    parser.clearDirtyRows();
  }

  for (const time of [0, 16, 32, 48]) frame(time, "https://one.example/a");
  frame(64, "https://two.example/b");
  expect(link()).toBe("https://one.example/a");
  expect(pending).toHaveLength(1);
  frame(80);
  expect(link()).toBe("https://one.example/a");
  frame(128);
  expect(link()).toBe("https://two.example/b");
  expect(pending).toHaveLength(0);
});

test("high refresh streams cannot starve presentation", () => {
  const pacer = new TextFramePacer();
  let previous = 0;
  for (let i = 0; i <= 240; i++) {
    const now = i * 1000 / 120;
    if (pacer.defer(now, "text")) continue;
    expect(now - previous).toBeLessThan(55);
    previous = now;
  }
  expect(previous).toBeGreaterThan(1960);
});

test("complete synchronized TUI frames can share a paint, queries and open blocks cannot", () => {
  const start = { text: "\x1b[?2026h\x1b[?25l\x1b[1;2Hstatus" };
  const end = { text: "\x1b[?25h\x1b[?2026l" };
  expect(classifyTextChunks([start, end, start, end], 0)).toBe("redraw");
  expect(classifyTextChunks([start, end], 1)).toBe(false);
  expect(classifyTextChunks([start, end, start], 0)).toBe(false);
  expect(classifyTextChunks([start, start, end], 0)).toBe(false);
  for (const text of ["\x1b[6n", "\x1b[?2026$p", "\x1b[?1049h", "\x1b[?25", "\x1b]2;title\x07"]) {
    expect(classifyTextChunks([start, { text }, end], 0)).toBe(false);
  }
});

test("an unfocused stream has a bounded trailing paint and immediate protocol and input frames", () => {
  const pacer = new TextFramePacer();
  expect(pacer.defer(0, "text", true)).toBe(false);
  expect(pacer.defer(65, "text", true)).toBe(true);
  expect(pacer.delay(65)).toBe(95);
  expect(pacer.defer(160, "text", true)).toBe(false);
  expect(pacer.defer(180, "text", true)).toBe(true);
  expect(pacer.defer(181, false, true)).toBe(false);
  expect(pacer.defer(182, "text", true)).toBe(false);
  expect(pacer.defer(200, "text", true)).toBe(true);
  pacer.input(201);
  expect(pacer.defer(202, "text")).toBe(false);
  expect(pacer.defer(500, "text", true)).toBe(false);
});

test("active redraws combine bursts, including large frames, without holding input or replies", () => {
  const pacer = new TextFramePacer();
  const burst = [{ text: "\x1b[?2026h\x1b[H" + "a".repeat(4000) },
    { text: "b".repeat(3000) + "\x1b[?2026l" }];
  const kind = classifyTextChunks(burst, 0);
  expect(kind).toBe("redraw");
  expect(classifyTextChunks([{ text: "\x1b[31mordinary text" }], 0)).toBe("text");
  for (const t of [0, 16, 32, 48]) expect(pacer.defer(t, kind)).toBe(false);
  expect(pacer.defer(64, kind)).toBe(true);
  expect(pacer.delay(64)).toBe(64);
  expect(pacer.defer(112, kind)).toBe(true);
  expect(pacer.delay(112)).toBe(16);
  expect(pacer.defer(128, kind)).toBe(false);
  expect(pacer.defer(144, kind)).toBe(true);
  const query = classifyTextChunks([...burst, { text: "\x1b[6n" }], 0);
  expect(pacer.defer(145, query)).toBe(false);
  for (const t of [160, 176, 192, 208]) expect(pacer.defer(t, kind)).toBe(false);
  expect(pacer.defer(224, kind)).toBe(true);
  pacer.input(225);
  expect(pacer.defer(226, kind)).toBe(false);
  expect(pacer.defer(470, kind)).toBe(false);
  expect(pacer.defer(600, kind)).toBe(false);
});

test("scrolls retain their own cadence even in a batch of cursor updates", () => {
  const status = { text: "\rstatus\x1b[K" };
  for (const text of ["\r\n", "\n", "\x1b[2S", "\x1b[T"]) {
    expect(classifyTextChunks([status, { text }, status], 0)).toBe("scroll");
    expect(classifyTextChunks([{ text }, status], 1)).toBe("redraw");
  }
  const pacer = new TextFramePacer();
  for (let t = 0; t <= 480; t += 80) expect(pacer.defer(t, "redraw")).toBe(false);
  expect(pacer.defer(520, "redraw")).toBe(true);
  expect(pacer.delay(520)).toBe(120);
  expect(pacer.defer(530, "scroll")).toBe(true);
  expect(pacer.delay(530)).toBe(30);
  for (let t = 560; t <= 1280; t += 80) expect(pacer.defer(t, "scroll")).toBe(false);
});

test("sustained redraws coalesce at 13 Hz without starving the final output", () => {
  const pacer = new TextFramePacer();
  let deadline = Infinity;
  const frames: number[] = [];
  function schedule(now: number) {
    if (pacer.defer(now, "redraw")) {
      deadline = now + pacer.delay(now);
      return;
    }
    frames.push(now);
    deadline = Infinity;
  }
  for (let i = 0; i < 52; i++) {
    const now = i * 1000 / 13;
    if (deadline < now) schedule(deadline);
    schedule(now);
  }
  if (deadline !== Infinity) schedule(deadline);
  expect(frames.length).toBeLessThanOrEqual(31);
  expect(frames.length).toBeGreaterThanOrEqual(25);
  expect(frames.at(-1)!).toBeGreaterThanOrEqual(51 * 1000 / 13);
  expect(frames.at(-1)!).toBeLessThanOrEqual(51 * 1000 / 13 + 160);
  for (let i = 1; i < frames.length; i++) expect(frames[i] - frames[i - 1]).toBeLessThanOrEqual(161);
});

test("input, a query or a quiet gap ends sustained repaint pacing", () => {
  for (const reset of ["input", "query", "idle"]) {
    const pacer = new TextFramePacer();
    for (let t = 0; t <= 480; t += 80) pacer.defer(t, "redraw");
    expect(pacer.defer(560, "redraw")).toBe(true);
    if (reset === "input") pacer.input(561);
    if (reset === "query") expect(pacer.defer(561, false)).toBe(false);
    const next = reset === "idle" ? 900 : 562;
    expect(pacer.defer(next, "redraw")).toBe(false);
    expect(pacer.defer(next + 80, "redraw")).toBe(false);
  }
});

test("Herdr's OSC 8 reset keeps redraws eligible without dropping the link boundary", () => {
  const close = "\x1b]8;;\x1b\\";
  const frame = "\x1b[?2026h\x1b[?25l" + close + "\x1b[2;1H⠼ Working\x1b[?2026l";
  expect(classifyTextChunks([{ text: frame }], 0)).toBe("redraw");
  const parser = new AnsiParser(40, 5);
  parser.write("\x1b]8;;https://example.com\x1b\\link");
  parser.write(frame);
  expect(parser.getBuffer()[0][0].hyperlink?.uri).toBe("https://example.com");
  expect(parser.getBuffer()[1][0].hyperlink).toBeUndefined();
  expect(parser.isSynchronizedOutput()).toBe(false);
});

test("only complete, empty ST-terminated OSC 8 resets may wait", () => {
  const close = "\x1b]8;;\x1b\\";
  for (const text of [
    "\x1b]8;;https://example.com\x1b\\", "\x1b]8;id=tag;\x1b\\",
    "\x1b]8;;\x07", "\x1b]8;;", "\x1b]8;;\x1b", "\x1b]0;title\x07",
    "\x1b]52;c;?\x1b\\", "\x1b[6n", "\x1b_Ga=q;AAAA\x1b\\", "\x1b[?2026h",
    "\x1b[3;" + close + "5H",
  ]) {
    expect(classifyTextChunks([{ text: close + text + close }], 0)).toBe(false);
  }
  for (let i = 1; i < close.length; i++) {
    expect(classifyTextChunks([{ text: close.slice(0, i) }, { text: close.slice(i) }], 0)).toBe(false);
  }
});

test("scroll margins and their reset can share a paint, but a query must not wait", () => {
  const log = "\x1b[?2026h\x1b[1;52r\x1b[52;1H\r\nupdated\x1b[r\x1b[?2026l";
  expect(classifyTextChunks([{ text: log }], 0)).toBe("scroll");
  for (const text of ["\x1b[2;5", "\x1b[2;5;6r", "\x1b[?1;2r", "\x1b[6n", "\x1b[?2026$p"]) {
    expect(classifyTextChunks([{ text: log }, { text }], 0)).toBe(false);
  }
});

test("only sustained full-size GPU scrolls coalesce longer, and input takes priority", () => {
  const p = new TextFramePacer();
  for (let t = 0; t <= 480; t += 80) expect(p.defer(t, "scroll", false, true)).toBe(false);
  expect(p.defer(560, "scroll", false, true)).toBe(true);
  expect(p.delay(560)).toBe(32);
  expect(p.defer(592, "scroll", false, true)).toBe(false);
  // Switching to a small patch or Canvas shortens the deadline.
  expect(p.defer(672, "scroll")).toBe(false);
  expect(p.defer(752, "scroll", false, true)).toBe(false);
  for (let t = 832; t <= 1232; t += 80) p.defer(t, "scroll", false, true);
  expect(p.defer(1312, "scroll", false, true)).toBe(true);
  p.input(1313);
  expect(p.defer(1313, "scroll", false, true)).toBe(false);
  expect(p.defer(1314, false, false, true)).toBe(false);
});

test("switching from scrolling to status redraws starts a new sustained interval", () => {
  const p = new TextFramePacer();
  for (let t = 0; t <= 480; t += 80) p.defer(t, "scroll", false, true);
  expect(p.defer(560, "scroll", false, true)).toBe(true);
  expect(p.defer(561, "redraw", false, true)).toBe(false);
  expect(p.defer(610, "redraw", false, true)).toBe(true);
  expect(p.delay(610)).toBe(31);
  expect(p.defer(611, false, false, true)).toBe(false);
});

function frameClock() {
  let now = 0, id = 0;
  const tasks = new Map<number, { due: number; task: () => void }>();
  const queue = new TextFrameQueue({
    now: () => now,
    set(task, delay) {
      tasks.set(++id, { due: now + delay, task });
      return id;
    },
    clear(timer) { tasks.delete(timer); },
  });
  function advance(to: number) {
    while (tasks.size) {
      const [timer, next] = [...tasks].sort((a, b) => a[1].due - b[1].due)[0];
      if (next.due > to) break;
      tasks.delete(timer);
      now = next.due;
      next.task();
    }
    now = to;
  }
  function pane() {
    const pacer = new TextFramePacer();
    const paints: number[] = [];
    function paint() { paints.push(now); }
    function send(at: number, kind: "text" | "scroll" | "redraw" | false = "redraw") {
      advance(at);
      if (pacer.defer(now, kind)) queue.schedule(pacer, now, paint);
      else {
        queue.cancel(pacer);
        paint();
      }
    }
    return { pacer, paints, send };
  }
  return { queue, pane, advance, tasks };
}

test("staggered panes converge on the earlier paint without delaying either deadline", () => {
  const { pane, advance, tasks } = frameClock();
  const a = pane(), b = pane();
  for (let t = 0; t <= 80; t += 20) {
    a.send(t);
    b.send(t + 15);
  }
  expect(tasks.size).toBe(1);
  advance(140);
  expect(a.paints).toEqual([0, 20, 40, 60, 140]);
  expect(b.paints).toEqual([15, 35, 55, 75, 140]);
  expect(tasks.size).toBe(0);
  a.send(154);
  b.send(195);
  advance(220);
  expect(a.paints.at(-1)).toBe(220);
  expect(b.paints.at(-1)).toBe(220);
});

test("a shorter cadence, terminal query or closing a pane cannot drain a different queue entry", () => {
  const { pane, queue, advance, tasks } = frameClock();
  const a = pane(), b = pane(), c = pane();
  for (let t = 0; t <= 80; t += 20) {
    a.send(t);
    b.send(t, "text");
    c.send(t);
  }
  queue.cancel(c.pacer);
  advance(106);
  expect(b.paints.at(-1)).toBe(106);
  expect(a.paints.at(-1)).toBe(60);
  a.send(110, false);
  expect(a.paints.at(-1)).toBe(110);
  expect(tasks.size).toBe(0);
  advance(250);
  expect(c.paints).toHaveLength(4);
  expect(a.paints).toHaveLength(5);
});

test("a shorter deadline replaces the pending timer and does not double paint", () => {
  const { pane, advance, tasks } = frameClock();
  const a = pane();
  for (let t = 0; t <= 80; t += 20) a.send(t);
  expect([...tasks.values()].map(task => task.due)).toEqual([140]);
  a.send(90, "text");
  expect([...tasks.values()].map(task => task.due)).toEqual([106]);
  advance(200);
  expect(a.paints).toEqual([0, 20, 40, 60, 106]);
  expect(tasks.size).toBe(0);
});

test("typing into the first due pane leaves its neighbour on its own deadline", () => {
  const { pane, queue, advance, tasks } = frameClock();
  const a = pane(), b = pane();
  for (let t = 0; t <= 80; t += 20) {
    a.send(t);
    b.send(t + 15);
  }
  advance(110);
  a.pacer.input(110);
  a.send(110);
  expect(a.paints.at(-1)).toBe(110);
  expect(queue.has(a.pacer)).toBeFalse();
  advance(140);
  expect(b.paints.at(-1)).toBe(75);
  expect(queue.has(b.pacer)).toBeTrue();
  advance(155);
  expect(b.paints.at(-1)).toBe(155);
  expect(tasks.size).toBe(0);
});

test("deferred output remains a continuous burst when RAF absorbs intervening input", () => {
  const { pane, advance } = frameClock();
  const a = pane();
  for (let i = 0; i < 108; i++) {
    const t = i * 56;
    advance(t);
    if (t - a.paints.at(-1)! < 16) continue;
    a.send(t);
  }
  advance(6300);
  expect(a.paints.length).toBeGreaterThanOrEqual(39);
  expect(a.paints.length).toBeLessThanOrEqual(45);
  expect(a.paints.at(-1)!).toBeGreaterThanOrEqual(107 * 56 - 16);
});

test("an early join is bounded and cannot be repeated on consecutive intervals", () => {
  const p = new TextFramePacer();
  for (const t of [0, 20, 40, 60, 80]) p.defer(t, "redraw");
  expect(p.canJoin(99)).toBeFalse();
  expect(p.canJoin(100)).toBeTrue();
  p.presented(100);
  expect(p.defer(130, "redraw")).toBeTrue();
  expect(p.canJoin(140)).toBeFalse();
  expect(p.canJoin(179)).toBeTrue();
  p.input(141);
  expect(p.defer(142, "redraw")).toBeFalse();
});

test("Linux cursors share a tick and release the timer with the last pane", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  let id = 0;
  const tasks = new Map<number, () => void>();
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    setInterval(tick: () => void, period: number) {
      expect(period).toBe(530);
      tasks.set(++id, tick);
      return id;
    },
    clearInterval(key: number) { tasks.delete(key); },
  } });
  let a = 0, b = 0;
  const offA = subscribeCursorBlink(() => a++, true);
  const offB = subscribeCursorBlink(() => b++, true);
  const offC = subscribeCursorBlink(() => {}, false);
  try {
    expect(tasks.size).toBe(2);
    for (const tick of tasks.values()) tick();
    offA();
    offA();
    for (const tick of tasks.values()) tick();
    expect([a, b]).toEqual([1, 2]);
    offB();
    expect(tasks.size).toBe(1);
    offC();
    expect(tasks.size).toBe(0);
  } finally {
    offA(); offB(); offC();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
