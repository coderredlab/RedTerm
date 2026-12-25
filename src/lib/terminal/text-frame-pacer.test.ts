// @ts-ignore Bun supplies this module at test time.
import { expect, test } from "bun:test";
import { canPaceTextChunks, TextFramePacer } from "./text-frame-pacer";
import { findUrlAtCell } from "./terminal-links";
import { AnsiParser } from "./ansi-parser";

test("short bursts, slow output and interactive echoes render immediately", () => {
  const pacer = new TextFramePacer();
  for (const t of [0, 16, 32, 48]) expect(pacer.defer(t, true)).toBe(false);
  expect(pacer.defer(64, true)).toBe(true);
  pacer.input(65);
  for (let t = 80; t < 310; t += 16) expect(pacer.defer(t, true)).toBe(false);
  for (let t = 400; t < 900; t += 50) expect(pacer.defer(t, true)).toBe(false);
});

test("only ordinary text, formatting and cursor moves can wait for another frame", () => {
  const ordinary = { text: "\x1b[2;1H\x1b[36m한글\x1b[0m\r\n" };
  for (const text of ["\x1b[6n", "\x1b[?2026h", "\x1b_G", "\x1b]66;", "\x07", "\x1b[3;"]) {
    expect(canPaceTextChunks([ordinary, { text }], 0)).toBe(false);
    expect(canPaceTextChunks([{ text }, ordinary], 1)).toBe(true);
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
    if (pacer.defer(time, pending.length > 0 && canPaceTextChunks(pending, 0))) return;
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
  frame(96);
  expect(link()).toBe("https://two.example/b");
  expect(pending).toHaveLength(0);
});

test("high refresh streams cannot starve presentation", () => {
  const pacer = new TextFramePacer();
  let previous = 0;
  for (let i = 0; i <= 240; i++) {
    const now = i * 1000 / 120;
    if (pacer.defer(now, true)) continue;
    expect(now - previous).toBeLessThan(55);
    previous = now;
  }
  expect(previous).toBeGreaterThan(1960);
});
