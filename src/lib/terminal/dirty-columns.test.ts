// @ts-ignore Bun provides the test runner.
import { expect, test } from 'bun:test';
import { AnsiParser } from './ansi-parser';

function spans(parser: AnsiParser) {
  const dirty = parser.getDirtyRows();
  if (dirty === 'all') return dirty;
  return [...dirty].sort((a, b) => a - b).map(row => {
    const { start, end } = dirty.columns![row];
    return [row, start, end];
  });
}

test('column bounds merge across writes and reset after consuming a frame', () => {
  const p = new AnsiParser(12, 3);
  expect(spans(p)).toBe('all');
  p.clearDirtyRows();
  p.write('\x1b[2;8H한');
  p.write('\x1b[2;3Ha\x1b[1;12HZ');
  expect(spans(p)).toEqual([[0, 11, 12], [1, 2, 9]]);
  p.clearDirtyRows();
  p.write('\x1b[2;6HX');
  expect(spans(p)).toEqual([[1, 5, 6]]);
  p.markAllDirty();
  p.write('next');
  expect(spans(p)).toBe('all');
  p.clearDirtyRows();
  expect(spans(p)).toEqual([]);
});

test('erasure, insertion and deletion cover every shifted column, including a pending wrap', () => {
  const p = new AnsiParser(12, 3);
  for (const [op, start, end] of [
    ['3X', 4, 7], ['2@', 4, 12], ['2P', 4, 12], ['K', 4, 12], ['1K', 0, 5], ['2K', 0, 12],
  ] as const) {
    p.clearDirtyRows();
    p.write('\x1b[2;5H\x1b[' + op);
    expect(spans(p)).toEqual([[1, start, end]]);
  }
  p.clearDirtyRows();
  p.write('\x1b[1;12HX\x1b[1K');
  expect(spans(p)).toEqual([[0, 0, 12]]);
  expect(p.getBuffer()[0]).toHaveLength(12);
  p.clearDirtyRows();
  p.write('\x1b[2;4H\x1b[J');
  expect(spans(p)).toEqual([[1, 3, 12], [2, 0, 12]]);
});

test('an OSC 66 block also marks the other half of an overwritten wide character', () => {
  const p = new AnsiParser(12, 3);
  p.write('\x1b[1;4H한');
  p.clearDirtyRows();
  p.write('\x1b[1;5H\x1b]66;s=2;X\x07');
  expect(spans(p)).toEqual([[0, 3, 6], [1, 4, 6]]);
  p.clearDirtyRows();
  p.write('\x1b[2;6H\x1b[X');
  expect(spans(p)).toEqual([[0, 4, 6], [1, 4, 6]]);
});

test('scrolls and resizes invalidate column bounds and new ranges are screen relative', () => {
  const p = new AnsiParser(12, 3);
  p.clearDirtyRows();
  p.write('a\x1b[3;1H\n');
  expect(spans(p)).toBe('all');
  expect(p.getScrollbackLength()).toBe(1);
  p.clearDirtyRows();
  p.write('\x1b[1;8Hb');
  expect(spans(p)).toEqual([[0, 7, 8]]);
  p.resize(6, 3);
  expect(spans(p)).toBe('all');
  p.clearDirtyRows();
  p.write('\x1b[1;3Hc');
  expect(spans(p)).toEqual([[0, 2, 3]]);
});
