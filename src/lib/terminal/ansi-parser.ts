// ANSI Escape Sequence Parser
// Handles basic terminal control sequences
import { convertIndexedToRgb, decode as decodePngBytes, type DecodedPng } from 'fast-png';
import { Unzlib } from 'fflate';
import { decodeSixel } from './sixel-decoder';
import { OscNotifications, type TerminalNotification } from './osc-notifications';
import { kittyDiacriticIndex } from './kitty-placeholder';
import { isUrlListDelimiter, paneSchemeOwner, TERMINAL_URL_TOKEN_SEPARATOR, WEB_SCHEME } from "./terminal-url-syntax";
import { findTerminalCodeBlock, terminalCodeBlockRowEnd, type TerminalCodeBlock } from "./terminal-code-fence";
import {
  KITTY_KEYBOARD_STACK_LIMIT,
  KITTY_KEYBOARD_SUPPORTED_FLAGS,
} from './kitty-keyboard';

export interface TextStyle {
  fg: string | null;
  bg: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strikethrough: boolean;
  hidden: boolean;
  ansiFgIndex?: number;
  ansiBgIndex?: number;
  kittyForegroundId?: number;
  kittyUnderlineId?: number;
}
export interface TerminalHyperlink {
  uri: string;
  id?: string;
}

export interface TerminalOscColors {
  foreground: string;
  background: string;
  cursor: string;
}

export type TerminalShellIntegrationPhase = 'none' | 'prompt' | 'command' | 'output' | 'finished';

export interface TerminalShellIntegrationState {
  phase: TerminalShellIntegrationPhase;
  row: number;
  col: number;
  exitStatus: number | null;
}

export type TerminalOscEvent =
  | { type: 'notification'; notification: TerminalNotification }
  | { type: 'title'; value: string }
  | { type: 'current-directory'; uri: string }
  | { type: 'clipboard'; text: string }
  | { type: 'colors'; colors: TerminalOscColors };


export interface TerminalTextSizingCell {
  text?: string;
  scale: number;
  width: number;
  numerator: number;
  denominator: number;
  verticalAlign: 0 | 1 | 2;
  horizontalAlign: 0 | 1 | 2;
  row: number;
  col: number;
}

export interface Cell {
  char: string;
  hyperlink?: TerminalHyperlink;
  style: TextStyle;
  imagePlaceholder?: KittyPlaceholderCell;
  textSizing?: TerminalTextSizingCell;
}
// Row identity records exact soft-wrap/reflow ancestry across scrollback and
// viewport copies. Weak keys disappear with their rows; padding added by a
// wider viewport is not part of the original path text.
const reflowSuccessors = new WeakMap<Cell[], Cell[]>();
const reflowContentEnds = new WeakMap<Cell[], number>();
const reflowSourceCells = new WeakMap<Cell[], Cell[]>();
const reflowTails = new WeakMap<Cell[], Cell[]>();
const reflowOutgoingCells = new WeakMap<Cell[], Set<Cell>>();
const reflowIncomingCells = new WeakMap<Cell[], Map<Cell, number>>();
const reflowIncomingNextColumn = new WeakMap<Cell[], number>();
const unknownPredecessorRows = new WeakSet<Cell[]>();
// Bind relative text to its printed OSC 7 directory, never the click-time cwd.
// Shared empty cells cannot carry a directory and are ignored by the matcher.
const printedDirectoryUris = new WeakMap<Cell, string>();
export function printedDirectoryUri(cell: Cell): string | null {
  return printedDirectoryUris.get(cell) ?? null;
}
// A printable redraw claims the old cells of an inferred continuation before
// replacing any of them. Identical ink alone doesn't break the link; once a
// different cell is painted, only the surviving members are uncertain.
interface PathAncestry { broken: boolean }
const lostPathAncestry: PathAncestry = { broken: true };
const rowPathAncestry = new WeakMap<Cell[], WeakMap<Cell, PathAncestry>>();
const rowUrlAncestry = new WeakMap<Cell[], WeakMap<Cell, PathAncestry>>();
const renderedAncestryTables = [rowPathAncestry, rowUrlAncestry] as const;
// A run that replaces members of a cohort is a refresh of those cells.
// Ink added in a later run to a previously blank row does not share it.
const cellRepaintRuns = new WeakMap<Cell, WeakSet<PathAncestry>>();

// Real padding discarded by a non-reflowing resize was a token separator,
// not evidence for joining these two rows. Track the tokens on this specific
// edge (not the whole row) until both have been repainted.
interface BoundaryTokens { ends: WeakSet<Cell>; starts: WeakSet<Cell> }
interface HardPathBoundary extends BoundaryTokens { plainUrl?: BoundaryTokens }
const hardPathEnds = new WeakMap<Cell[], HardPathBoundary>();
const hardPathStarts = new WeakMap<Cell[], HardPathBoundary>();

export function isUnprovenSnapshotRow(row: Cell[]): boolean {
  const ancestry = rowPathAncestry.get(row);
  return unknownPredecessorRows.has(row) || !!ancestry && row.some(cell => ancestry.get(cell) === lostPathAncestry);
}
/** A damaged rendered edge belongs to its old token, not to neighboring words. */
export function hasUnprovenPathCells(row: Cell[], start: number, end: number, plainUrl = false, newOwner?: Cell): boolean {
  const ancestry = (plainUrl ? rowUrlAncestry : rowPathAncestry).get(row);
  if (!ancestry) return false;
  // A fresh, separately printed scheme may delimit the old token its own
  // redraw invalidated. The old cells still cannot be used as a destination.
  const replaced = newOwner && cellRepaintRuns.get(newOwner);
  for (let col = start; col < end; col++) {
    const guard = ancestry.get(row[col]);
    if (guard?.broken && !replaced?.has(guard)) return true;
  }
  return false;
}
function alreadyRedrawn(cell: Cell, claims: PathAncestry | PathAncestry[]) {
  const run = cellRepaintRuns.get(cell);
  if (!run) return false;
  if (!Array.isArray(claims)) return run.has(claims);
  for (const claim of claims) if (run.has(claim)) return true;
  return false;
}
function markUnprovenSnapshotRow(
  row: Cell[], start = 0, end = row.length, guard = lostPathAncestry,
  table = rowPathAncestry, refreshing?: PathAncestry | PathAncestry[], preserveBroken = false,
) {
  let ancestry = table.get(row);
  for (let col = start; col < end; col++) {
    const cell = row[col];
    if (!cell.char.trim() && cell.char !== "") continue;
    if (refreshing && alreadyRedrawn(cell, refreshing)) continue;
    if (!ancestry) table.set(row, ancestry = new WeakMap());
    const prior = ancestry.get(cell);
    if (preserveBroken && prior?.broken) continue;
    if (prior !== lostPathAncestry && (guard.broken || !prior?.broken)) ancestry.set(cell, guard);
  }
}
function copyHardPathBoundaries(source: Cell[], target: Cell[], cloneCells: boolean) {
  const outgoing = hardPathEnds.get(source), incoming = hardPathStarts.get(source);
  if (outgoing) hardPathEnds.set(target, outgoing);
  if (incoming) hardPathStarts.set(target, incoming);
  if (cloneCells && (outgoing || incoming)) {
    for (let col = 0; col < Math.min(source.length, target.length); col++) {
      if (outgoing?.ends.has(source[col])) outgoing.ends.add(target[col]);
      if (incoming?.starts.has(source[col])) incoming.starts.add(target[col]);
      if (outgoing?.plainUrl?.ends.has(source[col])) outgoing.plainUrl.ends.add(target[col]);
      if (incoming?.plainUrl?.starts.has(source[col])) incoming.plainUrl.starts.add(target[col]);
    }
  }
}
function retainHardPathBoundary(
  before: Cell[], after: Cell[], start: number, end: number, nextEnd: number, plainUrl = false,
) {
  let boundary = hardPathEnds.get(before);
  if (!boundary || hardPathStarts.get(after) !== boundary) {
    boundary = { ends: new WeakSet(), starts: new WeakSet() };
    hardPathEnds.set(before, boundary);
    hardPathStarts.set(after, boundary);
  }
  const tokens = plainUrl ? boundary.plainUrl ??= { ends: new WeakSet(), starts: new WeakSet() } : boundary;
  let col = end - 1;
  while (col >= start && before[col].char === " ") col--;
  for (; col >= start && before[col].char !== " "; col--) tokens.ends.add(before[col]);
  col = start;
  while (col < nextEnd && after[col].char === " ") col++;
  for (; col < nextEnd && after[col].char !== " "; col++) tokens.starts.add(after[col]);
}
function retainedHardPathBoundary(
  before: Cell[], after: Cell[], start: number, beforeEnd: number, afterEnd: number, leading: number, plainUrl = false,
) {
  const boundary = hardPathEnds.get(before);
  if (!boundary || hardPathStarts.get(after) !== boundary) return false;
  const tokens = plainUrl ? boundary.plainUrl : boundary;
  if (!tokens) return false;
  let col = beforeEnd - 1;
  while (col >= start && before[col].char === " ") col--;
  for (; col >= start && before[col].char !== " "; col--) {
    if (tokens.ends.has(before[col])) return true;
  }
  for (col = start + leading; col < afterEnd && after[col].char !== " "; col++) {
    if (tokens.starts.has(after[col])) return true;
  }
  return false;
}
/** Two compositor spaces can still join a file/label but separate a plain URL with a smaller leading margin. */
export function hasRetainedPlainUrlBreak(before: Cell[], after: Cell[]): boolean {
  if (!hardPathEnds.get(before)?.plainUrl) return false;
  let leading = 0;
  while (leading < after.length && after[leading].char === " ") leading++;
  return retainedHardPathBoundary(before, after, 0, before.length, after.length, leading, true);
}
function markUnprovenSnapshotRows(rows: Cell[][]) {
  for (const row of rows) markUnprovenSnapshotRow(row);
}
function transferUnprovenSnapshotRow(source: Cell[], target: Cell[]) {
  if (unknownPredecessorRows.has(source)) unknownPredecessorRows.add(target);
  const incoming = reflowIncomingCells.get(source);
  if (incoming) {
    let transferred: Map<Cell, number> | null = null;
    for (let col = 0; col < Math.min(source.length, target.length); col++) {
      const originalCol = incoming.get(source[col]);
      if (originalCol !== undefined) (transferred ??= new Map()).set(target[col], originalCol);
    }
    if (transferred) reflowIncomingCells.set(target, transferred);
  }
  const paths = rowPathAncestry.get(source), urls = rowUrlAncestry.get(source);
  if (!paths && !urls) return;
  for (let col = 0; col < Math.min(source.length, target.length); col++) {
    const old = source[col], copy = target[col];
    const path = paths?.get(old), url = urls?.get(old), run = cellRepaintRuns.get(old);
    if (path) paths!.set(copy, path);
    if (url) urls!.set(copy, url);
    if (run) cellRepaintRuns.set(copy, run);
  }
  if (paths) rowPathAncestry.set(target, paths);
  if (urls) rowUrlAncestry.set(target, urls);
}
function copyUnprovenSnapshotRow(source: Cell[], target: Cell[], start = 0, end = source.length) {
  if (reflowIncomingCells.has(source) && !hasCompleteReflowIncomingContent(source)) {
    markUnprovenSnapshotRow(source);
  }
  copyRenderedRowProvenance(source, target, start, end);
}
// Copying provenance for a frame comparison is read-only. In particular,
// don't mark the live row (or its shared ancestry) as a cropped display row.
function copyRenderedRowProvenance(source: Cell[], target: Cell[], start: number, end: number) {
  const ancestry = rowPathAncestry.get(source);
  if (ancestry) rowPathAncestry.set(target, ancestry);
  const urlAncestry = rowUrlAncestry.get(source);
  if (urlAncestry) rowUrlAncestry.set(target, urlAncestry);
  copyHardPathBoundaries(source, target, false);
  if (unknownPredecessorRows.has(source)) unknownPredecessorRows.add(target);
  const outgoing = reflowOutgoingCells.get(source);
  if (outgoing) {
    let retained: Set<Cell> | null = null;
    for (let col = start; col < end; col++) {
      const cell = source[col];
      if (outgoing.has(cell)) (retained ??= new Set()).add(cell);
    }
    if (retained) reflowOutgoingCells.set(target, retained);
  }
  const incoming = reflowIncomingCells.get(source);
  if (incoming) {
    let retained: Map<Cell, number> | null = null;
    for (let col = start; col < end; col++) {
      const cell = source[col];
      const originalCol = incoming.get(cell);
      if (originalCol !== undefined) (retained ??= new Map()).set(cell, originalCol - start);
    }
    if (retained) reflowIncomingCells.set(target, retained);
  }
}
/** Crop a display pane without dropping surviving path-ancestry guards. */
export function sliceTerminalPathRow(row: Cell[], start: number, end: number): Cell[] {
  const sliced = row.slice(start, end);
  copyUnprovenSnapshotRow(row, sliced, start, Math.min(end, row.length));
  return sliced;
}
/** Shared by path detection and mutation invalidation; -1 means no supported indentation. */
export function pathContinuationLeadingMargin(before: Cell[], after: Cell[]): number {
  return pathLeadingMarginInRange(before, after, 0, before.length, after.length);
}

function pathLeadingMarginInRange(
  before: Cell[], after: Cell[], start: number, beforeEnd: number, afterEnd: number,
): number {
  if (start >= beforeEnd || start >= afterEnd) return -1;
  let leading = 0;
  while (start + leading < afterEnd && after[start + leading].char === " ") leading++;
  if (start + leading >= afterEnd || !after[start + leading].char.trim()) return -1;
  if (retainedHardPathBoundary(before, after, start, beforeEnd, afterEnd, leading)) return -1;
  if (leading <= 1) return leading;
  let indentation = 0;
  while (start + indentation < beforeEnd && before[start + indentation].char === " ") indentation++;
  const marker = start + indentation;
  const listContinuation = leading === indentation + 2 && marker + 1 < beforeEnd &&
    /^[-+*]$/.test(before[marker].char) && before[marker + 1].char === " ";
  return leading === indentation || listContinuation ? leading : -1;
}

function mightSpanPathRange(
  before: Cell[], after: Cell[], start: number, beforeEnd: number, afterEnd: number,
  boundedPane: boolean,
): boolean {
  const leading = pathLeadingMarginInRange(before, after, start, beforeEnd, afterEnd);
  if (leading < 0) return false;
  const limit = isReflowTail(before) && leading > 0 ? beforeEnd - start : boundedPane || leading > 1 ? 2 : 1;
  let end = beforeEnd - 1, trailing = 0;
  while (end >= start && trailing < limit && before[end].char === " ") { end--; trailing++; }
  if (end >= start && before[end].char === "") end--;
  return end >= start && !!before[end].char.trim();
}

function visiblePathDivider(cell: Cell | undefined): boolean {
  return !!cell && cell.char.length === 1 && "│┃║▕".includes(cell.char) &&
    !cell.style.hidden && !cell.hyperlink;
}

// Herdr draws its scroll track as ▕ and the thumb as ▐ in the last column.
// A half block in the body of a pane can be literal content, not a wall.
function paneDividerAt(row: Cell[] | undefined, col: number): boolean {
  if (!row) return false;
  const cell = row[col];
  if (cell?.char !== "▐") return visiblePathDivider(cell);
  return col === row.length - 1 && col > 0 && literalPathSpace(row[col - 1]) &&
    !cell.style.hidden && !cell.hyperlink && !cell.textSizing && !cell.imagePlaceholder &&
    !hasReflowOutgoingContent(row) && !hasReflowIncomingContent(row);
}

// Block graphics can reach the right edge too. A thumb must connect to
// a thin track in that same column, without crossing other text or a wall.
function hasScrollTrack(rows: Cell[][], y: number, col: number): boolean {
  for (let step = -1; step <= 1; step += 2) {
    for (let i = y + step; Math.abs(i - y) <= PATH_EDGE_BUDGET && rows[i]?.length === col + 1 && paneDividerAt(rows[i], col); i += step) {
      const ch = rows[i][col].char;
      if (ch === "▕" && col > 0 && literalPathSpace(rows[i][col - 1])) return true;
      if (ch !== "▐") break;
    }
  }
  return false;
}

function paneDividerWitness(rows: Cell[][], y: number, col: number, allowThumb: boolean): boolean {
  return paneDividerAt(rows[y], col) && (rows[y][col].char !== "▐" || (allowThumb && hasScrollTrack(rows, y, col)));
}

const heightClippedDividers = new WeakSet<Cell>();
/** Use the same three-row pane boundary for matching and partial mutation guards. */
export function isTerminalPathDividerColumn(buffer: Cell[][], row: number, col: number): boolean {
  const cell = buffer[row]?.[col];
  if (!cell || cell.char.length !== 1) return false;
  // Pane scans visit mostly ordinary text. Keep the common rejection small
  // enough to inline. All dividers and the Herdr thumb fall within │ … ▕.
  const cp = cell.char.charCodeAt(0);
  return cp >= 0x2502 && cp <= 0x2595 && confirmPathDivider(buffer, row, col, cell);
}

function confirmPathDivider(buffer: Cell[][], row: number, col: number, cell: Cell): boolean {
  if (!paneDividerAt(buffer[row], col)) return false;
  // In a one/two-row viewport, shrinking may have removed the three-row
  // witness while retaining this exact, still-unrepainted divider.
  if (buffer.length < 3) return heightClippedDividers.has(cell);
  if (cell.char === "▐" && !hasScrollTrack(buffer, row, col)) return false;
  // A scrollbar may start below a title ending in a literal box glyph. Only a
  // separated rail cell can borrow a thumb as its additional wall witness.
  const rail = col === buffer[row].length - 1 && col > 0 && literalPathSpace(buffer[row][col - 1]);
  // A thumb immediately next to this proven track (or connected thumb)
  // reaches the same track. For long histories keep the per-row distance cap.
  if (rail && (cell.char === "▕" || cell.char === "▐") && buffer.length <= PATH_EDGE_BUDGET + 1 &&
      paneDividerAt(buffer[row - 1], col) && paneDividerAt(buffer[row + 1], col)) return true;
  const above = paneDividerWitness(buffer, row - 1, col, rail), below = paneDividerWitness(buffer, row + 1, col, rail);
  return (above && (below || paneDividerWitness(buffer, row - 2, col, rail))) ||
    (below && paneDividerWitness(buffer, row + 2, col, rail));
}

function mightSpanBoundary(before: Cell[] | undefined, after: Cell[] | undefined): boolean {
  if (!before || !after) return false;
  if (isReflowContinuation(before, after)) return true;
  if (mightSpanPathRange(before, after, 0, before.length, after.length, false)) return true;
  // A disappearing neighboring row must not turn sidebar differences into proof
  // that an otherwise identical pane continuation was a complete standalone path.
  let start = 0, bounded = false;
  for (let col = 0; col < Math.min(before.length, after.length); col++) {
    if (!paneDividerAt(before, col) || !paneDividerAt(after, col)) continue;
    if (mightSpanPathRange(before, after, start, col, col, true)) return true;
    start = col + 1;
    bounded = true;
  }
  return bounded && mightSpanPathRange(before, after, start, before.length, after.length, true);
}
function markIfLostPredecessor(before: Cell[] | undefined, after: Cell[] | undefined) {
  if (mightSpanBoundary(before, after)) markUnprovenSnapshotRow(after!);
}
function markChangedContinuation(before: Cell[] | undefined, after: Cell[] | undefined) {
  if (!mightSpanBoundary(before, after)) return;
  // Exact soft-wrap pairs already retain surviving source/suffix cells.
  // Generic taint here would suppress a fully redrawn standalone successor.
  if (isReflowContinuation(before!, after!)) return;
  markUnprovenSnapshotRow(before!);
  markUnprovenSnapshotRow(after!);
}
function markChangedPathRange(
  before: Cell[] | undefined, after: Cell[] | undefined, start: number, end: number,
) {
  if (!before || !after || isReflowContinuation(before, after)) return;
  const beforeEnd = Math.min(end, before.length), afterEnd = Math.min(end, after.length);
  if (!mightSpanPathRange(before, after, start, beforeEnd, afterEnd, true)) return;
  markUnprovenSnapshotRow(before, start, beforeEnd);
  markUnprovenSnapshotRow(after, start, afterEnd);
}

interface PathInk { y: number; start: number; end: number; left: number; right: number }
interface PathEdge { before: PathInk[]; after: PathInk[] }
const lostEdgeInk: PathAncestry = { broken: true };
const PATH_EDGE_BUDGET = 4096;

function literalPathSpace(cell: Cell) {
  return cell.char === " " && !cell.style.hidden && !cell.hyperlink;
}
function edgeTokenSeparator(cell: Cell, plainUrl: boolean) {
  return !cell.style.hidden && !cell.hyperlink &&
    (plainUrl ? TERMINAL_URL_TOKEN_SEPARATOR.test(cell.char) : cell.char === " ");
}

// Only the last token above and the first token below can cross an edge.
// At a split or merge the old wall may now contain real ink: project both
// rows' walls, but finish each affected token in its own actual pane.
function appendEdgeInk(
  result: PathInk[], rows: Cell[][], y: number, left: number, right: number,
  start: number, end: number, incoming: boolean, maxTrailing: number, plainUrl: boolean,
) {
  const row = rows[y];
  let at = incoming ? start : end - 1;
  if (incoming) {
    while (at < end && literalPathSpace(row[at])) at++;
  } else {
    while (at >= start && literalPathSpace(row[at])) at--;
    if (end - at - 1 > maxTrailing) return;
  }
  if (at < start || at >= end || edgeTokenSeparator(row[at], plainUrl)) return;
  const last = result.at(-1);
  if (last && at >= last.start && at < last.end) return;
  let from = at, to = at + 1;
  while (from > left && !edgeTokenSeparator(row[from - 1], plainUrl)) from--;
  while (to < right && !edgeTokenSeparator(row[to], plainUrl)) to++;
  result.push({ y, start: from, end: to, left, right });
}

function nextPathWall(rows: Cell[][], y: number, col: number, limit: number) {
  while (col < limit && !isTerminalPathDividerColumn(rows, y, col)) col++;
  return col;
}

// Box glyphs with a stroke through both sides, or an inward stroke at an endpoint.
const HORIZONTAL = /^[─━┄┅┈┉╌╍═┬-╋╤-╬]$/u;
const RULE_JUNCTION = /^[┬-╋╤-╬]$/u;
const RULE_START = /^[┌-┏└-┗├-┣╒-╔╘-╚╞-╠╭╰]$/u;
const RULE_END = /^[┐-┓┘-┛┤-┫╕-╗╛-╝╡-╣╮╯]$/u;
const RULE_STROKE = /^[─━┄┅┈┉╌╍═]$/u;
const NOT_RULE_TITLE_INK = /[\p{C}\p{Z}\u2500-\u259f]/u;
const BOX_ROOF_LEFT = /^[┌-┏╒-╔╭]$/u;
const BOX_ROOF_RIGHT = /^[┐-┓╕-╗╮]$/u;
const BOX_FLOOR_LEFT = /^[└-┗╘-╚╰]$/u;
const BOX_FLOOR_RIGHT = /^[┘-┛╛-╝╯]$/u;

function firstUnprovenFrameColumn(buffer: Cell[][], y: number, start: number, end: number, plainUrl = false): number {
  const row = buffer[y], before = buffer[y - 1], after = buffer[y + 1];
  if (unknownPredecessorRows.has(row) || hasReflowIncomingContent(row) || hasReflowOutgoingContent(row) ||
    (before && isReflowContinuation(before, row)) || (after && isReflowContinuation(row, after))) return start;
  const paths = rowPathAncestry.get(row), urls = rowUrlAncestry.get(row);
  for (let col = start; col < end; col++) {
    const cell = row[col];
    const path = paths?.get(cell);
    if (cell.style.hidden || cell.hyperlink || cell.textSizing || cell.imagePlaceholder ||
      (plainUrl ? path === lostPathAncestry : path?.broken) || urls?.get(cell)?.broken) return col;
  }
  return end;
}

function provenFrameSpan(buffer: Cell[][], y: number, start: number, end: number): boolean {
  return firstUnprovenFrameColumn(buffer, y, start, end) === end;
}

// A caption is not a terminator by itself. Its two caps must replace the
// walls of this exact pane, with an unbroken stroke on each side of the title.
function titledPaneRule(buffer: Cell[][], y: number, left: number, right: number): boolean | undefined {
  const row = buffer[y];
  if (left === 0 || right === row.length || !RULE_START.test(row[left - 1].char) ||
    !RULE_END.test(row[right].char)) return undefined;
  let head = left, tail = right;
  while (head < right && RULE_STROKE.test(row[head].char)) head++;
  while (tail > head && RULE_STROKE.test(row[tail - 1].char)) tail--;
  if (head === left || tail === right || tail - head < 3 ||
    row[head].char !== " " || row[tail - 1].char !== " ") return undefined;
  let ink = false;
  for (let col = head + 1; col < tail - 1; col++) {
    const char = row[col].char;
    if (char === "") {
      if (!row[col - 1].char.trim()) return undefined; // Orphaned wide-cell tail.
      continue;
    }
    if (char === " ") continue;
    if (NOT_RULE_TITLE_INK.test(char)) return undefined;
    if (!OSC_TEXT_ZERO_WIDTH_GRAPHEME.test(char)) ink = true;
  }
  if (!ink) return undefined;
  if (!(isTerminalPathDividerColumn(buffer, y - 1, left - 1) && isTerminalPathDividerColumn(buffer, y - 1, right)) &&
    !(isTerminalPathDividerColumn(buffer, y + 1, left - 1) && isTerminalPathDividerColumn(buffer, y + 1, right))) return undefined;
  return provenFrameSpan(buffer, y, left - 1, right + 1);
}

/** Undefined means ordinary content; a concealed/linked rule is not a trusted terminator. */
export function terminalPaneHorizontalRule(buffer: Cell[][], y: number, left: number, right: number): boolean | undefined {
  const row = buffer[y];
  if (right <= left || right > row.length || right - left > PATH_EDGE_BUDGET) return undefined;
  let visible = true;
  for (let col = left; col < right; col++) {
    const cell = row[col];
    if (!HORIZONTAL.test(cell.char) && !(col === left && RULE_START.test(cell.char)) &&
      !(col === right - 1 && RULE_END.test(cell.char))) return titledPaneRule(buffer, y, left, right);
    if (cell.style.hidden || cell.hyperlink) visible = false;
  }
  // The visible rule has to reach real endpoints on both sides, not be a
  // segment of a wider text row clipped to the current pane.
  let checked = right - left;
  for (let step = -1; step <= 1; step += 2) {
    const cap = step < 0 ? RULE_START : RULE_END;
    const inside = step < 0 ? left : right - 1;
    if (cap.test(row[inside].char)) continue;
    for (let x = inside + step; x >= 0 && x < row.length; x += step) {
      if (++checked > PATH_EDGE_BUDGET + 2) return undefined;
      const cell = row[x];
      if (cell.style.hidden || cell.hyperlink) visible = false;
      if (cap.test(cell.char) || RULE_JUNCTION.test(cell.char) || isTerminalPathDividerColumn(buffer, y, x)) break;
      if (!HORIZONTAL.test(cell.char)) return undefined;
    }
  }
  return visible;
}

// Do not manufacture shared ancestry for two independently displayed URLs.
// A partial row that could itself be nested is not a known outer prefix.
function separatePlainWebEdge(rows: Cell[][], y: number, left: number, right: number, end: number, leading: number) {
  const before = rows[y], after = rows[y + 1], head = left + leading;
  if (right - end + leading === 0 || head >= right || !/^[hH]$/.test(after[head].char)) return false;
  let scheme = "";
  for (let x = head; x < right && x < head + 8; x++) {
    const cell = after[x];
    if (cell.style.hidden || cell.hyperlink) return false;
    scheme += cell.char;
    if (WEB_SCHEME.test(scheme)) break;
  }
  if (!WEB_SCHEME.test(scheme) || end <= left || isUnprovenSnapshotRow(after) ||
    hasUnprovenPathCells(after, head, head + scheme.length, true) || isUnprovenSnapshotRow(before)) return false;
  const last = before[end - 1];
  if (last.style.hidden || last.hyperlink) return false;
  if (isUrlListDelimiter(last.char)) return !hasUnprovenPathCells(before, end - 1, end, true);
  let start = end;
  while (start > left && !edgeTokenSeparator(before[start - 1], true)) start--;
  if (start === end || !/^[hH]$/.test(before[start].char) || hasUnprovenPathCells(before, start, end, true)) return false;
  let inkBefore = start;
  while (inkBefore > left && literalPathSpace(before[inkBefore - 1])) inkBefore--;
  if (inkBefore === left && y > 0 && mightSpanPathRange(rows[y - 1], before, left,
    Math.min(right, rows[y - 1].length), right, true) && terminalPaneHorizontalRule(rows, y - 1, left, right) !== true) return false;
  let prefix = "";
  for (let x = start; x < end; x++) {
    const cell = before[x];
    if (cell.style.hidden || cell.hyperlink) return false;
    prefix += cell.char;
  }
  return WEB_SCHEME.test(prefix) && paneSchemeOwner(prefix, "") === "separate";
}

function pathEdge(
  rows: Cell[][], y: number, left: number, right: number, plainUrl: boolean, knownPaneRow?: number,
): PathEdge | null {
  if (right <= left) return null;
  const before = rows[y], after = rows[y + 1];
  let beforeLeft = left, afterLeft = left;
  let beforeRight = knownPaneRow === y ? right : nextPathWall(rows, y, left, right);
  let afterRight = knownPaneRow === y + 1 ? right : nextPathWall(rows, y + 1, left, right);
  const split = beforeRight < right || afterRight < right;
  if (!split) {
    const bounded = left > 0 || right < before.length || right < after.length;
    if (!mightSpanPathRange(before, after, left, right, right, bounded)) return null;
    if (plainUrl) {
      let leading = 0;
      while (left + leading < right && literalPathSpace(after[left + leading])) leading++;
      if (retainedHardPathBoundary(before, after, left, right, right, leading, true)) return null;
      if (bounded && after[left + leading].char !== " ") {
        let end = right;
        while (end > left && literalPathSpace(before[end - 1])) end--;
        if (right - end > Math.max(1, leading)) return null;
        if (separatePlainWebEdge(rows, y, left, right, end, leading)) return null;
      }
    }
  }
  const tails: PathInk[] = [], heads: PathInk[] = [];
  let beforeStart = left, afterStart = left;
  for (;;) {
    const cut = Math.min(beforeRight, afterRight);
    const beforeWall = cut === beforeRight, afterWall = cut === afterRight;
    appendEdgeInk(tails, rows, y, beforeLeft, beforeRight, beforeStart, cut + (beforeWall ? 0 : 1), false,
      split ? 2 : right - left, plainUrl);
    appendEdgeInk(heads, rows, y + 1, afterLeft, afterRight, afterStart, cut + (afterWall ? 0 : 1), true, 0, plainUrl);
    if (cut === right) break;
    if (beforeWall) { beforeLeft = cut + 1; beforeRight = nextPathWall(rows, y, beforeLeft, right); }
    if (afterWall) { afterLeft = cut + 1; afterRight = nextPathWall(rows, y + 1, afterLeft, right); }
    beforeStart = cut + (beforeWall ? 1 : 0);
    afterStart = cut + (afterWall ? 1 : 0);
  }
  return tails.length && heads.length ? { before: tails, after: heads } : null;
}

function adjacentPathEdge(
  rows: Cell[][], origin: number, step: number, left: number, right: number, budget: { left: number },
  plainUrl: boolean, pane?: PrintedPane,
): PathEdge | null {
  const neighbor = origin + step, y = Math.min(origin, neighbor);
  const before = rows[y], after = rows[y + 1];
  if (!before || !after || budget.left <= 0) return null;
  // Exact soft wraps already have their own source/suffix cell provenance.
  if (reflowSuccessors.get(before) === after &&
    (isReflowContinuation(before, after) || hasReflowOutgoingContent(before) || hasReflowIncomingContent(after))) return null;
  const limit = Math.min(before.length, after.length);
  right = Math.min(right, limit);
  if (left >= right || right - left > budget.left) { budget.left = 0; return null; }
  while (left > 0 && !isTerminalPathDividerColumn(rows, neighbor, left - 1)) {
    if (right - left >= budget.left) { budget.left = 0; return null; }
    left--;
  }
  while (right < limit && !isTerminalPathDividerColumn(rows, neighbor, right)) {
    if (right - left >= budget.left) { budget.left = 0; return null; }
    right++;
  }
  budget.left -= right - left;
  // The printable run has already scanned the current pane for dividers.
  // A wider neighbor can expose another wall, so only reuse contained bounds.
  const known = pane && left >= pane.start && right <= pane.end ? origin : undefined;
  return pathEdge(rows, y, left, right, plainUrl, known);
}

function extendEdgeInk(
  rows: Cell[][], ink: PathInk[], index: number, step: 1 | -1, stop: number, budget: { left: number }, plainUrl: boolean,
) {
  let previousY = -1, previousLeft = 0, previousRight = 0;
  for (; index < ink.length && budget.left > 0; index++) {
    const token = ink[index];
    if (token.y + step === stop || (token.y === previousY && token.left === previousLeft && token.right === previousRight)) continue;
    const edge = adjacentPathEdge(rows, token.y, step, token.left, token.right, budget, plainUrl);
    if (!edge) continue;
    const local = step > 0 ? edge.before : edge.after;
    if (!local.some(other => token.start < other.end && other.start < token.end)) continue;
    previousY = token.y; previousLeft = token.left; previousRight = token.right;
    for (const other of step > 0 ? edge.after : edge.before) ink.push(other);
  }
}

// Read both rows' original walls before the alternate viewport drops either.
// A changed wall joins the two layouts only up to their next shared wall.
function markLostAlternateEdge(rows: Cell[][], retained: number, step: 1 | -1, stop: number) {
  const y = step > 0 ? retained - 1 : retained, limit = Math.min(rows[y].length, rows[y + 1].length);
  markFencedRowDamage(rows, y, 0, limit, "cut");
  let left = 0;
  for (let right = 0; right <= limit; right++) {
    if (right < limit && !(isTerminalPathDividerColumn(rows, y, right) && isTerminalPathDividerColumn(rows, y + 1, right))) continue;
    for (const table of renderedAncestryTables) {
      const plainUrl = table === rowUrlAncestry;
      const edge = pathEdge(rows, y, left, right, plainUrl);
      if (!edge) continue;
      const ink = step > 0 ? edge.after : edge.before;
      const lost = step > 0 ? edge.before : edge.after;
      let kept = 0, i = 0;
      for (const token of ink) {
        while (i < lost.length && lost[i].right <= token.left) i++;
        if (i < lost.length && lost[i].left < token.right) ink[kept++] = token;
      }
      ink.length = kept;
      extendEdgeInk(rows, ink, 0, step, stop, { left: PATH_EDGE_BUDGET }, plainUrl);
      for (const token of ink) markUnprovenSnapshotRow(rows[token.y], token.start, token.end, lostEdgeInk, table);
    }
    left = right + 1;
  }
}

interface PendingBoxSpan {
  map: WeakMap<Cell, PathAncestry>; row: Cell[]; start: number; end: number;
}
interface BoxRepaint {
  left: number; right: number; top: number; end: number; nextCol: number; closing: boolean;
  guard: PathAncestry;
  pending?: PendingBoxSpan[];
}

// A forward redraw can expose a single pane behind a closed overlay. Between
// two row writes, edge detection sees *new* ink above *old* walls below. Keep
// those guards unless the complete viewport is presented and a whole fenced
// target crosses the removed walls. No per-cell frame history is needed.
interface CoveredPane {
  top: number; bottom: number; left: number; right: number; paneLeft: number; paneRight: number;
  blockedFrom: Uint32Array;
}

interface FencedPaint {
  first: number; last: number; left: number; right: number;
  prefix?: string; guard: PathAncestry;
}
interface SynchronizedPaint {
  next: number; full: boolean; box?: BoxRepaint; covered?: CoveredPane;
  newTicks?: WeakSet<Cell>; ink?: WeakSet<Cell>; fences?: FencedPaint[];
  // Snapshot a row before its first link-relevant change. Build the previous
  // viewport only if we actually need proof for a fenced link.
  before?: Map<number, Cell[]>; original?: Cell[][];
  moved?: Map<Cell, TerminalCodeBlock>;
}

function newOpening(paint: SynchronizedPaint, row: Cell[], left: number): boolean {
  const ticks = paint.newTicks;
  return !!ticks && (ticks.has(row[left + 1]) || ticks.has(row[left + 2]) || ticks.has(row[left + 3]));
}

// A forward compositor diff can move an existing answer up and leave equal
// glyphs unwritten. Read the old target below the new roof *before* touching
// those rows; a transient block assembled halfway through a frame is not proof.
function rememberMovingFence(rows: Cell[][], y: number, col: number, tick: Cell, paint: SynchronizedPaint) {
  const left = col - 1;
  if (left < 0 || !literalPathSpace(rows[y][left]) || (left > 0 && !isTerminalPathDividerColumn(rows, y, left - 1)) ||
    (paint.moved?.size ?? 0) >= 32) return;
  const right = nextPathWall(rows, y, left, rows[y].length);
  if (right - left < 12) return;
  const limit = Math.min(rows.length - 3, y + 32, y + Math.floor(PATH_EDGE_BUDGET / (right - left)));
  for (let roof = y + 1; roof <= limit; roof++) {
    if (rows[roof][left + 1]?.char !== "`" || !/^[hH]$/.test(rows[roof + 1][left]?.char ?? "")) continue;
    const previous = originalFenceRows(rows, paint);
    const source = findTerminalCodeBlock(previous, roof + 1, left, right, left > 0 && right === rows[y].length, true);
    if (!source || source.first !== roof + 1) continue;
    if (!trustedFencedBlock(previous, source, left, right) || !trustedFencedBlock(rows, source, left, right)) return;
    (paint.moved ??= new Map()).set(tick, source);
    return;
  }
}

// Only release this frame's guard, never one inherited from a crop or prior
// edit. A fresh fence does not own unwritten body cells from unrelated text.
function presentFencedPaint(rows: Cell[][], paint: SynchronizedPaint) {
  for (const prior of paint.fences!) {
    const { first, last, left, right, prefix, guard } = prior;
    const start = prefix === undefined ? first : Math.max(1, first - 32);
    const stop = prefix === undefined ? first : Math.min(rows.length - 2, last + 1);
    for (let y = start; y <= stop; y++) {
      if (!/^[hH]$/.test(rows[y][left]?.char ?? "") ||
        (y !== first && !newOpening(paint, rows[y - 1], left))) continue;
      const block = findTerminalCodeBlock(rows, y, left, right, left > 0 && right === rows[y].length);
      if (!block || block.first !== y || (prefix !== undefined && !block.uri.startsWith(prefix))) continue;
      const source = paint.moved?.get(rows[y - 1][left + 1]);
      const moved = source && block.uri.startsWith(source.uri) ? source : undefined;
      let whole = true, offset = 0;
      for (let line = y - 1; line <= block.last + 1 && whole; line++) {
        const row = rows[line];
        if (!isWholePane(rows, line, left, right)) { whole = false; break; }
        if (line < y || line > block.last) continue;
        const end = line === block.last ? block.lastEnd : block.end;
        for (let x = left; x < end; x++) {
          offset += row[x].char.length;
          if (paint.ink?.has(row[x]) || (prefix !== undefined && offset <= prefix.length)) continue;
          // The old answer moved within the pane. A reused glyph must still
          // belong to that answer, not to a neighboring message. Beyond its
          // known prefix only an unchanged glyph between two new ones is
          // evidence of a sparse diff, never an unwritten tail.
          if (!moved || line < moved.first || line > moved.last || x >= (line === moved.last ? moved.lastEnd : moved.end) ||
            (offset > moved.uri.length && !(x > left && x + 1 < end && paint.ink?.has(row[x - 1]) && paint.ink.has(row[x + 1])))) {
            whole = false; break;
          }
        }
      }
      if (!whole) continue;
      for (let line = y - 1; line <= block.last + 1; line++) {
        const row = rows[line], used = terminalCodeBlockRowEnd(row, line, left, right, block);
        for (const table of renderedAncestryTables) {
          const map = table.get(row);
          if (map) for (let x = left; x < used; x++) if (map.get(row[x]) === guard) map.delete(row[x]);
        }
      }
    }
  }
}

// East Asian W/F widths used for both painting and validating a wide tail.
function isWideChar(char: string): boolean {
  const code = char.codePointAt(0)!;
  return (code >= 0xac00 && code <= 0xd7af) || (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x3130 && code <= 0x318f) || (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2ceaf) || (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x309f) || (code >= 0x30a0 && code <= 0x30ff) ||
    (code >= 0xff00 && code <= 0xffef);
}

function sameLinkInk(a: Cell, b: Cell): boolean {
  return a.char === b.char && a.style.hidden === b.style.hidden && a.style.underline === b.style.underline &&
    a.hyperlink?.uri === b.hyperlink?.uri && a.hyperlink?.id === b.hyperlink?.id;
}

function isWholePane(rows: Cell[][], y: number, left: number, right: number): boolean {
  return (!left || isTerminalPathDividerColumn(rows, y, left - 1)) &&
    (right === rows[y].length || isTerminalPathDividerColumn(rows, y, right)) && nextPathWall(rows, y, left, right) === right;
}

// The compositor can print a wide exterior glyph across the left wall. Its
// genuine continuation cell is not a gap in both walls. Never use that row
// itself to certify a target; the intact rows above/below remain independent.
function wideTailAcrossWall(rows: Cell[][], y: number, x: number): boolean {
  const head = rows[y]?.[x - 1], tail = rows[y]?.[x];
  return !!head && tail?.char === "" && isWideChar(head.char) && head.style === tail.style &&
    visiblePathDivider(rows[y - 1]?.[x]) && visiblePathDivider(rows[y + 1]?.[x]) &&
    provenFrameSpan(rows, y, x - 1, x + 1);
}

function coveredPane(rows: Cell[][], top: number, left: number): CoveredPane | undefined {
  const roof = rows[top];
  let right = left + 1;
  while (right < roof.length && right - left < PATH_EDGE_BUDGET && RULE_STROKE.test(roof[right].char)) right++;
  if (right <= left + 1 || right >= roof.length || !BOX_ROOF_RIGHT.test(roof[right].char) ||
    !provenFrameSpan(rows, top, left, right + 1)) return;
  let bottom = top + 1;
  while (visiblePathDivider(rows[bottom]?.[right]) &&
    (visiblePathDivider(rows[bottom]?.[left]) || wideTailAcrossWall(rows, bottom, left))) {
    if ((bottom - top + 1) * (right - left + 1) > PATH_EDGE_BUDGET) return;
    bottom++;
  }
  const floor = rows[bottom];
  if (bottom - top < 5 || !floor || !BOX_FLOOR_LEFT.test(floor[left].char) || !BOX_FLOOR_RIGHT.test(floor[right].char) ||
    !provenFrameSpan(rows, bottom, left, right + 1)) return;
  for (let x = left + 1; x < right; x++) if (!RULE_STROKE.test(floor[x].char)) return;
  let paneLeft = left;
  while (paneLeft && !isTerminalPathDividerColumn(rows, top + 1, paneLeft - 1)) paneLeft--;
  const paneRight = nextPathWall(rows, top + 1, right + 1, roof.length);
  if (paneRight - paneLeft > PATH_EDGE_BUDGET / 2) return;
  const blockedFrom = new Uint32Array(bottom - top);
  for (let y = top + 1; y < bottom; y++) {
    if (!visiblePathDivider(rows[y][left]) ||
      nextPathWall(rows, y, paneLeft, left) !== left || nextPathWall(rows, y, right + 1, paneRight) !== paneRight ||
      (paneLeft && !isTerminalPathDividerColumn(rows, y, paneLeft - 1)) ||
      (paneRight < roof.length && !isTerminalPathDividerColumn(rows, y, paneRight))) blockedFrom[y - top] = paneLeft;
    else blockedFrom[y - top] = firstUnprovenFrameColumn(rows, y, paneLeft, paneRight);
  }
  return { top, bottom, left, right, paneLeft, paneRight, blockedFrom };
}

function presentUncoveredPane(rows: Cell[][], pane: CoveredPane) {
  const { top, bottom, left, right, paneLeft, paneRight, blockedFrom } = pane;
  for (let y = top + 2; y < bottom - 1; y++) {
    if (!/^[hH]$/.test(rows[y][paneLeft].char)) continue;
    const block = findTerminalCodeBlock(rows, y, paneLeft, paneRight, paneLeft > 0 && paneRight === rows[y].length);
    if (!block || block.first !== y || block.last + 1 >= bottom || block.end <= right) continue;
    let trusted = true, merged = true;
    for (let line = y - 1; line <= block.last + 1; line++) {
      const row = rows[line];
      if (blockedFrom[line - top] < terminalCodeBlockRowEnd(row, line, paneLeft, paneRight, block)) trusted = false;
      if (!isWholePane(rows, line, paneLeft, paneRight) || visiblePathDivider(row[left]) || visiblePathDivider(row[right])) {
        merged = false; break;
      }
    }
    if (!merged) continue;
    const denied = trusted ? undefined : { broken: true };
    for (let line = y - 1; line <= block.last + 1; line++) {
      const row = rows[line];
      const used = terminalCodeBlockRowEnd(row, line, paneLeft, paneRight, block);
      for (const table of renderedAncestryTables) {
        if (denied) { markUnprovenSnapshotRow(row, paneLeft, used, denied, table); continue; }
        const map = table.get(row);
        if (!map) continue;
        for (let x = paneLeft; x < used; x++) if (map.get(row[x])?.broken) map.delete(row[x]);
      }
    }
    y = block.last + 1;
  }
}

function originalFenceRows(rows: Cell[][], paint: SynchronizedPaint): Cell[][] {
  if (!paint.before) return rows;
  if (!paint.original) {
    paint.original = rows.slice();
    for (const [y, row] of paint.before) paint.original[y] = row;
  }
  return paint.original;
}

function trustedFencedBlock(rows: Cell[][], block: TerminalCodeBlock, left: number, right: number) {
  for (let y = block.first - 1; y <= block.last + 1; y++) {
    const row = rows[y], used = terminalCodeBlockRowEnd(row, y, left, right, block);
    if (!isWholePane(rows, y, left, right) || firstUnprovenFrameColumn(rows, y, left, used, true) !== used) return false;
    if (y > block.first && y <= block.last && (pathLeadingMarginInRange(rows[y - 1], row, left, right, right) < 0 ||
      retainedHardPathBoundary(rows[y - 1], row, left, right, right, 0, true))) return false;
  }
  return true;
}

// The Markdown gutter is a real separator everywhere except an intact,
// single-target code block. Claim that *old* block before the edit can remove
// its fence, a middle row, or a nested scheme's predecessor.
type FenceGeometryChange = "cut" | "resize" | "ink" | "append";
function markFencedUrlDamage(
  rows: Cell[][], y: number, left: number, right: number, from: number, to: number, geometry?: FenceGeometryChange, paint?: SynchronizedPaint,
) {
  const row = rows[y];
  if (!row || right - left < 12) return;
  const fence = row[left]?.char === " ";
  if (fence && (row[left + 1]?.char !== "`" || row[left + 2].char !== "`" || row[left + 3].char !== "`")) return;
  for (let body = fence ? y - 1 : y; body <= (fence ? y + 1 : y); body += 2) {
    if (!rows[body] || (geometry === "cut" && body < y)) continue;
    const block = findTerminalCodeBlock(rows, body, left, right, left > 0 && right === row.length);
    if (!block || y < block.first - 1 || y > block.last + (geometry === "cut" ? 0 : 1)) continue;
    const wall = (left > 0 && from <= left - 1 && to >= left) || (right < row.length && from <= right && to > right);
    if (!geometry && !wall && from >= terminalCodeBlockRowEnd(row, y, left, right, block)) continue;
    let line = block.first - 1;
    while (line <= block.last + 1 && isWholePane(rows, line, left, right)) line++;
    if (line <= block.last + 1) continue;
    let guard: PathAncestry | undefined;
    if (paint) {
      const fresh = newOpening(paint, rows[block.first - 1], left);
      const growth = geometry === "append" && ((y === block.last && from === block.lastEnd && from < block.end) ||
        (from === left && (y === block.first - 1 || y === block.last + 1)));
      if (fresh || growth) {
        const pending = paint.fences ??= [];
        guard = pending.find(item => item.first === block.first && item.left === left && item.right === right)?.guard;
        if (!guard && pending.length < 32) {
          guard = { broken: true };
          let prefix: string | undefined;
          if (!fresh) {
            const previous = originalFenceRows(rows, paint);
            const source = findTerminalCodeBlock(previous, block.first, left, right, left > 0 && right === row.length);
            if (source?.first === block.first && source.uri === block.uri && trustedFencedBlock(previous, source, left, right) &&
              trustedFencedBlock(rows, block, left, right)) prefix = source.uri;
          }
          pending.push({ first: block.first, last: block.last, left, right, prefix, guard });
          paint.ink ??= new WeakSet();
        }
      }
    }
    const pendingGuard = guard !== undefined;
    guard ??= { broken: true };
    for (line = block.first - 1; line <= block.last + 1; line++) {
      const cells = rows[line], used = terminalCodeBlockRowEnd(cells, line, left, right, block);
      for (const table of renderedAncestryTables) markUnprovenSnapshotRow(cells, left, used, guard, table, undefined, pendingGuard);
    }
  }
}

function markFencedRowDamage(rows: Cell[][], y: number, from: number, to: number, geometry?: FenceGeometryChange, paint?: SynchronizedPaint) {
  const width = rows[y].length;
  for (let left = 0; left < width;) {
    const right = nextPathWall(rows, y, left, width);
    if (to > left - 1 && from <= right) markFencedUrlDamage(rows, y, left, right, from, to, geometry, paint);
    left = right + 1;
    if (right >= to) return right;
  }
  return width;
}

// Claim an old token once, even if the redraw starts with identical ink.
// Return the next potentially affected token in this run, not the next cell.
// Shared by the path and URL checks for one cell replacement only.
interface PrintedPane { start: number; end: number; noHead?: boolean; noTail?: boolean }

function guardPrintedPathPane(
  rows: Cell[][], y: number, pane: PrintedPane, changed: boolean, runStart: number, col: number,
  table: typeof rowPathAncestry, refreshing?: PathAncestry, paint?: SynchronizedPaint,
) {
  const { start, end } = pane;
  if (end <= start || end - start > PATH_EDGE_BUDGET) return end;
  const plainUrl = table === rowUrlAncestry;
  const wall = col < start || col >= end;
  if (changed && plainUrl) markFencedUrlDamage(rows, y, start, end, col, col + 1, undefined, paint);
  const box = paint?.box;
  let ink: PathInk[] | undefined, next = end;
  for (let step = -1; step <= 1; step += 2) {
    // URLs have stricter separators and continuation rules. A missing
    // path edge also excludes a URL edge, but a hit needs its own tokens.
    if (step < 0 ? pane.noHead : pane.noTail) continue;
    const budget = { left: PATH_EDGE_BUDGET };
    const edge = adjacentPathEdge(rows, y, step, start, end, budget, plainUrl, pane);
    if (!edge) {
      if (!plainUrl) {
        if (step < 0) pane.noHead = true;
        else pane.noTail = true;
      }
      continue;
    }
    const local = step > 0 ? edge.before : edge.after;
    let hit = false;
    for (const token of local) {
      if (token.start >= end || token.end <= start) continue;
      if (!wall && token.start > col) { next = Math.min(next, token.start); continue; }
      if (!wall && token.end <= col) continue;
      (ink ??= []).push(token);
      hit = true;
    }
    if (!hit || !ink) continue;
    const index = ink.length;
    for (const token of step > 0 ? edge.after : edge.before) ink.push(token);
    extendEdgeInk(rows, ink, index, step > 0 ? 1 : -1, step > 0 ? rows.length : -1, budget, plainUrl);
  }
  if (!ink) return next;
  if (box && y >= box.end && col >= box.left && col <= box.right) {
    // The old text below cannot own these fully painted body rows, but the
    // repaint isn't proof until its new floor closes and the frame is presented.
    let kept = 0;
    for (const token of ink) {
      if (token.y >= box.top && token.y < box.end &&
        token.left === box.left + 1 && token.right === box.right) {
        const row = rows[token.y];
        let map = table.get(row);
        let priorClaim = false;
        if (map) {
          for (let x = token.start; x < token.end; x++) {
            const prior = map.get(row[x]);
            if (prior && prior !== box.guard) { priorClaim = true; break; }
          }
        }
        if (priorClaim) { ink[kept++] = token; continue; }
        if (!map) table.set(row, map = new WeakMap());
        let span: PendingBoxSpan | undefined;
        for (let x = token.start; x < token.end; x++) {
          const cell = row[x];
          if (map.has(cell)) { span = undefined; continue; }
          if (!span) (box.pending ??= []).push(span = { map, row, start: x, end: x });
          span.end++;
          map.set(cell, box.guard);
        }
        continue;
      }
      ink[kept++] = token;
    }
    ink.length = kept;
  }
  let claimed: PathAncestry | undefined;
  let joinedClaims: PathAncestry[] | undefined;
  for (const token of ink) {
    const row = rows[token.y], ancestry = table.get(row);
    const legacy = plainUrl ? rowPathAncestry.get(row) : undefined;
    if (!ancestry && !legacy) continue;
    for (let x = token.start; x < token.end; x++) {
      const cell = row[x];
      const prior = ancestry?.get(cell) ?? (legacy?.get(cell) === lostPathAncestry ? lostPathAncestry : undefined);
      if (!prior) continue;
      if (changed && !prior.broken) {
        if (!refreshing) refreshing = prior;
        else if (refreshing !== prior) (joinedClaims ??= [refreshing]).push(prior);
        prior.broken = true;
      }
      claimed ??= prior;
    }
  }
  const guard = refreshing ?? (claimed === lostPathAncestry ? lostEdgeInk : claimed ?? { broken: changed });
  const redraw = joinedClaims ?? refreshing;
  for (const token of ink) {
    if (token.y !== y) {
      // Neither end of a previously joined token is a standalone link just
      // because the other end changed. A fresh predecessor ending well
      // inside its own pane cannot depend on the projected edge, however.
      const endsInside = token.y < y && token.end + 2 < token.right && literalPathSpace(rows[token.y][token.end]);
      const lostEdge = changed && !endsInside;
      if (!claimed || refreshing || lostEdge) markUnprovenSnapshotRow(rows[token.y], token.start, token.end, guard, table,
        lostEdge ? undefined : redraw);
    } else {
      if (!claimed || refreshing) markUnprovenSnapshotRow(rows[y], token.start, Math.min(token.end, runStart), guard, table, redraw);
      markUnprovenSnapshotRow(rows[y], Math.max(token.start, col), token.end, guard, table, redraw);
    }
  }
  return next;
}

// A non-reflowing resize drops columns instead of wrapping them. Only the
// pane intersecting the cut can lose text; a divider or a whole pane to its
// right is not part of its target. Check joins at both widths before copying
// cells so neither a surviving prefix nor a detached suffix becomes a link.
function markClippedPathRows(rows: Cell[][], firstClipped: number, cols: number) {
  const paneStart = (y: number) => {
    let col = Math.min(cols, rows[y].length);
    while (col > 0 && !isTerminalPathDividerColumn(rows, y, col - 1)) col--;
    return col;
  };
  const paneEnd = (y: number) => {
    let col = Math.min(cols, rows[y].length);
    while (col < rows[y].length && !isTerminalPathDividerColumn(rows, y, col)) col++;
    return col;
  };
  const joins = (y: number, start: number) => {
    const before = rows[y], after = rows[y + 1];
    const end = paneEnd(y), nextEnd = paneEnd(y + 1);
    const bounded = start > 0 || end < before.length || nextEnd < after.length;
    const keptEnd = y < firstClipped ? end : Math.min(cols, end);
    const keptNextEnd = y + 1 < firstClipped ? nextEnd : Math.min(cols, nextEnd);
    return isReflowContinuation(before, after) ||
      mightSpanPathRange(before, after, start, end, nextEnd, bounded) ||
      ((keptEnd !== end || keptNextEnd !== nextEnd) &&
        mightSpanPathRange(before, after, start, keptEnd, keptNextEnd, bounded));
  };
  for (let y = firstClipped; y < rows.length; y++) {
    const end = paneEnd(y);
    let x = cols;
    while (x < end && rows[y][x].char === " " && !rows[y][x].hyperlink && !rows[y][x].style.hidden) x++;
    const start = paneStart(y);
    if (x >= end) {
      const after = rows[y + 1];
      if (!after || cols >= end || start >= cols || paneStart(y + 1) !== start ||
        isReflowContinuation(rows[y], after)) continue;
      const nextEnd = paneEnd(y + 1);
      const bounded = start > 0 || end < rows[y].length || nextEnd < after.length;
      const keptNextEnd = Math.min(cols, nextEnd);
      if (mightSpanPathRange(rows[y], after, start, cols, keptNextEnd, bounded)) {
        if (!mightSpanPathRange(rows[y], after, start, end, nextEnd, bounded)) {
          retainHardPathBoundary(rows[y], after, start, cols, keptNextEnd);
        } else if (bounded) {
          const leading = pathLeadingMarginInRange(rows[y], after, start, end, nextEnd);
          let inkEnd = end;
          while (inkEnd > start && rows[y][inkEnd - 1].char === " " &&
            !rows[y][inkEnd - 1].style.hidden && !rows[y][inkEnd - 1].hyperlink) inkEnd--;
          if (end - inkEnd > Math.max(1, leading) && cols - inkEnd <= Math.max(1, leading)) {
            retainHardPathBoundary(rows[y], after, start, cols, keptNextEnd, true);
          }
        }
      }
      continue;
    }
    if (start === cols) continue;
    let first = y, last = y;
    // Scrollback keeps its original width. Beyond the matcher's 4096-cell
    // search window a click there cannot observe the cropped boundary.
    let historyCells = 0;
    while (first > 0 && historyCells < 4096 && paneStart(first - 1) === start && joins(first - 1, start)) {
      if (--first < firstClipped) historyCells += paneEnd(first) - start;
    }
    while (last + 1 < rows.length && paneStart(last + 1) === start && joins(last, start)) last++;
    for (let line = first; line <= last; line++) {
      markUnprovenSnapshotRow(rows[line], start, line < firstClipped ? paneEnd(line) : cols);
    }
    y = last;
  }
}

function markReflowTail(row: Cell[]) {
  reflowTails.set(row, row.slice());
}
function recordReflowContinuation(before: Cell[], after: Cell[], end = before.length) {
  reflowSuccessors.set(before, after);
  reflowSourceCells.set(before, before.slice());
  let outgoing: Set<Cell> | null = null;
  for (const cell of before) {
    if (cell.char.trim() || cell.char === "") (outgoing ??= new Set()).add(cell);
  }
  if (outgoing) reflowOutgoingCells.set(before, outgoing);
  if (end < before.length) reflowContentEnds.set(before, end);
  else reflowContentEnds.delete(before);
  const incoming = new Map<Cell, number>();
  for (let col = 0; col < after.length; col++) {
    const cell = after[col];
    if (cell.char.trim() || cell.char === "") {
      incoming.set(cell, col);
    }
  }
  reflowIncomingCells.set(after, incoming);
  if (incoming.size === 0) reflowIncomingNextColumn.set(after, 0);
  else reflowIncomingNextColumn.delete(after);
}

export function reflowContinuationEnd(before: Cell[], after: Cell[]): number | null {
  if (reflowSuccessors.get(before) !== after) return null;
  const original = reflowSourceCells.get(before);
  if (!original || original.length !== before.length ||
    original.some((cell, col) => before[col] !== cell)) return null;
  return reflowContentEnds.get(before) ?? before.length;
}

export function isReflowContinuation(before: Cell[], after: Cell[]): boolean {
  return reflowContinuationEnd(before, after) !== null;
}

export function isReflowTail(row: Cell[]): boolean {
  const original = reflowTails.get(row);
  return !!original && original.length === row.length &&
    original.every((cell, col) => row[col] === cell);
}
export function hasReflowOutgoingContent(row: Cell[]): boolean {
  const original = reflowOutgoingCells.get(row);
  return original ? row.some(cell => original.has(cell)) : false;
}
export function hasReflowIncomingContent(row: Cell[]): boolean {
  const original = reflowIncomingCells.get(row);
  return original ? row.some(cell => original.has(cell)) : false;
}
/** Preserve printed soft-wrap whitespace only while every target cell stays in place. */
export function hasCompleteReflowIncomingContent(row: Cell[]): boolean {
  const original = reflowIncomingCells.get(row);
  if (!original) return false;
  let retained = 0;
  for (let col = 0; col < row.length; col++) {
    if (!original.has(row[col])) continue;
    if (original.get(row[col]) !== col) return false;
    retained++;
  }
  return retained === original.size;
}

function replaceRepaintedCell(row: Cell[], col: number, oldCell: Cell, updated: Cell) {
  if (heightClippedDividers.has(oldCell)) heightClippedDividers.add(updated);
  const ancestry = rowPathAncestry.get(row);
  const guard = ancestry?.get(oldCell);
  if (guard) ancestry!.set(updated, guard);
  const urls = rowUrlAncestry.get(row), url = urls?.get(oldCell), run = cellRepaintRuns.get(oldCell);
  if (url) urls!.set(updated, url);
  if (run) cellRepaintRuns.set(updated, run);
  const hardEnd = hardPathEnds.get(row), hardStart = hardPathStarts.get(row);
  if (hardEnd?.ends.has(oldCell)) hardEnd.ends.add(updated);
  if (hardStart?.starts.has(oldCell)) hardStart.starts.add(updated);
  if (hardEnd?.plainUrl?.ends.has(oldCell)) hardEnd.plainUrl.ends.add(updated);
  if (hardStart?.plainUrl?.starts.has(oldCell)) hardStart.plainUrl.starts.add(updated);
  const outgoing = reflowOutgoingCells.get(row);
  if (outgoing?.delete(oldCell)) outgoing.add(updated);
  const incoming = reflowIncomingCells.get(row);
  const incomingCol = incoming?.get(oldCell);
  if (incoming && incomingCol !== undefined) {
    incoming.delete(oldCell);
    incoming.set(updated, incomingCol);
  }
  const cwd = printedDirectoryUris.get(oldCell);
  if (cwd) printedDirectoryUris.set(updated, cwd);
  const source = reflowSourceCells.get(row);
  if (source?.[col] === oldCell) source[col] = updated;
  const tail = reflowTails.get(row);
  if (tail?.[col] === oldCell) tail[col] = updated;
}

interface KittyPlaceholderCell {
  renderId: number;
  imageId: number;
  imageIdLow: number;
  imageIdHigh: number;
  placementId?: number;
  row: number;
  col: number;
  diacriticCount: number;
}

interface TerminalImageBase {
  id: number;
  dataId?: number;
  protocol: 'kitty' | 'iterm2' | 'sixel';
  imageId?: number;
  imageNumber?: number;
  placementId?: number;
  row: number;
  col: number;
  widthCells: number;
  heightCells: number;
  pixelWidth: number;
  pixelHeight: number;
  destinationPixelWidth?: number;
  destinationPixelHeight?: number;
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
  offsetX: number;
  offsetY: number;
  zIndex: number;
}

export interface TerminalRgbaImage extends TerminalImageBase {
  kind: 'rgba';
  data: Uint8ClampedArray;
}

export interface TerminalPngImage extends TerminalImageBase {
  kind: 'png';
  mimeType: 'image/png';
  data: Uint8Array;
}

export type EncodedImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface TerminalEncodedImage extends TerminalImageBase {
  kind: 'encoded';
  mimeType: Exclude<EncodedImageMimeType, 'image/png'>;
  data: Uint8Array;
  animated: boolean;
  decodedFramePixels?: number;
}

export type TerminalImage = TerminalRgbaImage | TerminalPngImage | TerminalEncodedImage;

interface KittyImageDataBase {
  pixelWidth: number;
  pixelHeight: number;
  imageNumber?: number;
  animation?: KittyAnimationState;
}
interface KittyRgbaImageData extends KittyImageDataBase {
  kind: 'rgba';
  data: Uint8ClampedArray;
}

interface KittyPngImageData extends KittyImageDataBase {
  kind: 'png';
  mimeType: 'image/png';
  data: Uint8Array;
}

type KittyImageData = KittyRgbaImageData | KittyPngImageData;
interface KittyAnimationFrame {
  data: KittyImageData;
  gap: number;
}

interface KittyAnimationState {
  frames: KittyAnimationFrame[];
  currentFrame: number;
  running: boolean;
  waitForFrames: boolean;
  configuredLoops: number;
  remainingLoops: number;
  lastFrameAt: number;
}
interface KittyVirtualPlacement {
  imageId: number;
  imageNumber?: number;
  placementId?: number;
  columns: number;
  rows: number;
  zIndex: number;
  originRow?: number;
  originCol?: number;
}

interface KittyRelativePlacement {
  id: number;
  imageId: number;
  imageNumber?: number;
  placementId?: number;
  parentImageId: number;
  parentPlacementId?: number;
  horizontalOffset: number;
  verticalOffset: number;
  widthCells: number;
  heightCells: number;
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
  offsetX: number;
  offsetY: number;
  zIndex: number;
}

interface PendingKittyImage {
  params: Map<string, string>;
  chunks: string[];
  encodedLength: number;
}

interface PendingITerm2File {
  args: Map<string, string>;
  chunks: string[];
  encodedLength: number;
}
interface EncodedImageDimensions {
  width: number;
  height: number;
  animated: boolean;
  decodedFramePixels: number;
}


export type TerminalParseState =
  | 'normal'
  | 'escape'
  | 'csi'
  | 'csiDiscard'
  | 'osc'
  | 'oscEscape'
  | 'oscDiscard'
  | 'oscDiscardEscape'
  | 'ss3'
  | 'charset'
  | 'apc'
  | 'apcEscape'
  | 'apcDiscard'
  | 'apcDiscardEscape'
  | 'dcs'
  | 'dcsEscape'
  | 'dcsDiscard'
  | 'dcsDiscardEscape';

interface TerminalRuntimeImageState {
  images: TerminalImage[];
  mainScreenImages: TerminalImage[];
  kittyImageData: Array<[number, KittyImageData]>;
  kittyImageCacheIds: Array<[number, number]>;
  kittyVirtualPlacements: Array<[string, KittyVirtualPlacement]>;
  kittyRelativePlacements: Array<[string, KittyRelativePlacement]>;
  mainScreenKittyVirtualPlacements: Array<[string, KittyVirtualPlacement]>;
  mainScreenKittyRelativePlacements: Array<[string, KittyRelativePlacement]>;
  kittyImageNumbers: Array<[number, number]>;
  nextImageId: number;
  nextKittyImageId: number;
}

export interface TerminalSnapshot {
  bufferRows: Cell[][];
  scrollbackRows: Cell[][];
  cursorX: number;
  cursorY: number;
  applicationCursorKeys: boolean;
  autoWrapMode?: boolean;
  bracketedPasteMode?: boolean;
  mouseMode?: number;
  cursorVisible?: boolean;
  synchronizedOutput?: boolean;
  sgrMouseEncoding?: boolean;
  usingAlternateScreen: boolean;
  kittyKeyboard?: {
    mainFlags: number;
    alternateFlags: number;
    mainStack: number[];
    alternateStack: number[];
  };
  scrollTop: number;
  scrollBottom: number;
  outputOffset: number;
  oscTitle?: string;
  oscCurrentDirectoryUri?: string;
  oscPalette?: string[];
  oscColors?: TerminalOscColors;
  oscShellIntegration?: TerminalShellIntegrationState;
  oscActiveHyperlink?: TerminalHyperlink;
  mainScreenBufferRows?: Cell[][];
  mainScreenScrollbackRows?: Cell[][];
  mainScreenCursor?: { x: number; y: number };
  mainScreenScrollRegion?: { top: number; bottom: number };
  parserState?: TerminalParseState;
  parserEscapeBuffer?: string;
  parserStyle?: TextStyle;
  parserSavedCursor?: { x: number; y: number };
  parserLastPrintedChar?: string;
  pendingKittyImage?: {
    params: Array<[string, string]>;
    chunks: string[];
    encodedLength: number;
  };
  pendingITerm2File?: {
    args: Array<[string, string]>;
    chunks: string[];
    encodedLength: number;
  };
  utf8PendingBytes?: number[];
  runtimeImageState?: TerminalRuntimeImageState;
}

export const DEFAULT_STYLE: TextStyle = {
  fg: null,
  bg: 'transparent',
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
  strikethrough: false,
  hidden: false,
};

function getStyleKey(style: TextStyle): string {
  return `fg:${style.fg ?? 'default'}|bg:${style.bg}|fi:${style.ansiFgIndex ?? ''}|bi:${style.ansiBgIndex ?? ''}|b:${style.bold ? 1 : 0}|d:${style.dim ? 1 : 0}|i:${style.italic ? 1 : 0}|u:${style.underline ? 1 : 0}|v:${style.inverse ? 1 : 0}|s:${style.strikethrough ? 1 : 0}|h:${style.hidden ? 1 : 0}|ki:${style.kittyForegroundId ?? ''}|kp:${style.kittyUnderlineId ?? ''}`;
}

const DEFAULT_STYLE_KEY = getStyleKey(DEFAULT_STYLE);
const MAX_STYLE_POOL_SIZE = 4096;
const MAX_CSI_PARAMETER = 0x7fffffff;
const MAX_CSI_REP_COUNT = 256;
const MAX_CSI_SEQUENCE_CHARS = 1024;
const MAX_CONTROL_FIELDS = 32;
const MAX_IMAGE_METADATA_CHARS = 4096;
const MAX_IMAGE_PIXEL_DIMENSION = 4096;
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
const MAX_IMAGE_DECODED_BYTES = MAX_IMAGE_PIXELS * 4;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_DECODED_BYTES / 3) * 4;
const MAX_KITTY_CHUNK_BASE64_CHARS = 4096;
const MAX_KITTY_APC_SEQUENCE_CHARS =
  1 + MAX_IMAGE_METADATA_CHARS + 1 + MAX_KITTY_CHUNK_BASE64_CHARS;
const MAX_CONTROL_SEQUENCE_CHARS = Math.ceil((4 * 1024 * 1024) / 3) * 4 + 4096;
const MAX_OSC_TEXT_BYTES = 4096;
const OSC_TEXT_ENCODER = new TextEncoder();
const OSC_TEXT_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const OSC_TEXT_EMOJI_PRESENTATION = /\p{Emoji_Presentation}|\p{Regional_Indicator}/u;
const OSC_TEXT_ZERO_WIDTH_GRAPHEME = /^(?:\p{Mark}|\p{Cf})+$/u;
const MAX_OSC_TITLE_CHARS = 1024;
const MAX_OSC_URI_CHARS = 4096;
const MAX_OSC_CLIPBOARD_BYTES = 64 * 1024;
const MAX_OSC_CLIPBOARD_BASE64_CHARS = Math.ceil(MAX_OSC_CLIPBOARD_BYTES / 3) * 4;
const MAX_OSC_SEQUENCE_CHARS = MAX_OSC_TEXT_BYTES + 64;
const MAX_IMAGE_CHUNKS = Math.ceil(MAX_IMAGE_BASE64_CHARS / MAX_KITTY_CHUNK_BASE64_CHARS);
const MAX_TOTAL_IMAGE_DATA_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_IMAGE_PIXELS = 8 * 1024 * 1024;
const MAX_TERMINAL_IMAGES = 128;
const MAX_KITTY_IMAGE_DATA = 128;
const MAX_ANIMATED_IMAGE_FRAMES = 256;
const MAX_KITTY_DETACHED_PLACEMENTS = 128;
const MAX_IMAGE_CELL_DIMENSION = 4096;
const DEFAULT_ITERM2_CELL_PIXEL_WIDTH = 8;
const DEFAULT_ITERM2_CELL_PIXEL_HEIGHT = 16;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_ADAM7_PASSES = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;
const MAX_ZLIB_INPUT_CHUNK_BYTES = 512;
// PNG preflight retains no output; 2 KiB steps reduce history copying while
// bounding temporary DEFLATE expansion before the strict output-limit callback.
const MAX_PNG_ZLIB_INPUT_CHUNK_BYTES = 2048;
const ZLIB_OUTPUT_LIMIT_EXCEEDED = Symbol('zlib-output-limit-exceeded');

function pushUnzlibChunks(
  decoder: Unzlib, input: Uint8Array, final: boolean, chunkBytes = MAX_ZLIB_INPUT_CHUNK_BYTES,
): void {
  // Bound temporary expansion before ondata can enforce the output budget.
  for (let offset = 0; offset < input.length; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, input.length);
    decoder.push(input.subarray(offset, end), final && end === input.length);
  }
}

function unzlibBounded(
  input: Uint8Array,
): { ok: true; data: Uint8Array } | { ok: false; error: string } {
  const chunks: Uint8Array[] = [];
  let outputLength = 0;
  const decoder = new Unzlib((chunk) => {
    if (chunk.length === 0) return;
    outputLength += chunk.length;
    if (outputLength > MAX_IMAGE_DECODED_BYTES) throw ZLIB_OUTPUT_LIMIT_EXCEEDED;
    chunks.push(chunk);
  });

  try {
    pushUnzlibChunks(decoder, input, true);
  } catch (error) {
    return error === ZLIB_OUTPUT_LIMIT_EXCEEDED
      ? { ok: false, error: 'ENOSPC:decompressed image too large' }
      : { ok: false, error: 'EINVAL:invalid zlib data' };
  }

  const data = new Uint8Array(outputLength);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return { ok: true, data };
}

const UNSAFE_OSC_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const APC_BOUNDARY = /[\x07\x18\x1a\x1b]/g;
function normalizeOscColor(value: string): string | null {
  const rgbMatch = /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i.exec(value);
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{9}|[0-9a-f]{12})$/i.exec(value);
  const components = rgbMatch
    ? rgbMatch.slice(1)
    : hexMatch
      ? [
          hexMatch[1].slice(0, hexMatch[1].length / 3),
          hexMatch[1].slice(hexMatch[1].length / 3, (hexMatch[1].length / 3) * 2),
          hexMatch[1].slice((hexMatch[1].length / 3) * 2),
        ]
      : null;
  if (!components) return null;

  const normalized = components.map((component) => {
    const maximum = 16 ** component.length - 1;
    return Math.round((Number.parseInt(component, 16) / maximum) * 255)
      .toString(16)
      .padStart(2, '0');
  });
  return `#${normalized.join('')}`;
}

function formatOscColor(color: string): string {
  const normalized = normalizeOscColor(color) ?? '#000000';
  return `rgb:${normalized.slice(1, 3).repeat(2)}/${normalized.slice(3, 5).repeat(2)}/${normalized.slice(5, 7).repeat(2)}`;
}

function truncateWithoutSplittingSurrogate(value: string, maxCodeUnits: number): string {
  let end = Math.min(value.length, maxCodeUnits);
  if (end < value.length && end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  return value.slice(0, end);
}

function sanitizeOscTitle(value: string): string {
  return truncateWithoutSplittingSurrogate(value.replace(UNSAFE_OSC_TEXT, ''), MAX_OSC_TITLE_CHARS);
}

function safeOscUri(value: string): string | null {
  UNSAFE_OSC_TEXT.lastIndex = 0;
  const unsafe = UNSAFE_OSC_TEXT.test(value);
  UNSAFE_OSC_TEXT.lastIndex = 0;
  return !value || value.length > MAX_OSC_URI_CHARS || unsafe ? null : value;
}

// Standard ANSI colors
const COLORS_16 = [
  '#3d2020', '#ff6b6b', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#d4bebe', // normal
  '#5c3030', '#ff8585', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#e8d4d4', // bright
];
const DEFAULT_PALETTE = Array.from({ length: 256 }, (_, index) => {
  if (index < 16) return COLORS_16[index];
  if (index < 232) {
    const cube = index - 16;
    const blue = (cube % 6) * 51;
    const green = (Math.floor(cube / 6) % 6) * 51;
    const red = Math.floor(cube / 36) * 51;
    return `#${red.toString(16).padStart(2, '0')}${green.toString(16).padStart(2, '0')}${blue.toString(16).padStart(2, '0')}`;
  }
  const gray = (index - 232) * 10 + 8;
  return `#${gray.toString(16).padStart(2, '0').repeat(3)}`;
});
const DEFAULT_OSC_COLORS: TerminalOscColors = {
  foreground: '#e8d4d4',
  background: '#1a0f0f',
  cursor: '#ff6b6b',
};

// Spans are [start, end) in screen columns and valid only for rows in the
// set, until clearDirtyRows(). Plain sets still mean whole-row updates.
type ColumnSpan = { start: number; end: number };
export type DirtyRows = Set<number> & { readonly columns?: readonly ColumnSpan[] };

export class AnsiParser {
  private buffer: Cell[][];
  private inspectedPrintRow: Cell[] | null = null;
  private printRunStart = 0;
  private inspectedPrintNext = 0;
  private inspectedPathEnd = 0;
  private inspectedUrlEnd = 0;
  private sawBacktick = false;
  private inspectedBlankEnd = 0;
  private fenceWindow?: Cell[][];
  private changedPathEnd = 0;
  private changedUrlEnd = 0;
  private repaintRun: WeakSet<PathAncestry> | null = null;
  private synchronizedPaint?: SynchronizedPaint;
  private scrollback: Cell[][] = [];
  private fullBufferCache: Cell[][] = [];
  private fullBufferDirty = true;
  private textSizingByteLengths = new WeakMap<Cell, number>();
  private dirtyRows = Object.assign(new Set<number>(), { columns: [] as ColumnSpan[] });
  private allDirty = true; // 초기 상태 / resize 시 전체 다시 그리기
  private maxScrollback = 1000;
  private cursorX = 0;
  private cursorY = 0;
  private scrollTop = 0;
  private scrollBottom: number;
  private rows: number;
  private cols: number;
  private style: TextStyle = { ...DEFAULT_STYLE };
  private stylePool = new Map<string, TextStyle>([
    [DEFAULT_STYLE_KEY, Object.freeze({ ...DEFAULT_STYLE })],
  ]);
  // Internal default blanks are immutable and shared; row writes replace cells.
  private readonly emptyCell: Cell = Object.freeze({
    char: ' ',
    style: this.getInternedStyle(DEFAULT_STYLE),
  });
  private parseState: TerminalParseState = 'normal';
  private escapeBuffer = '';
  private images: TerminalImage[] = [];
  private mainScreenImages: TerminalImage[] = [];
  private nextImageId = 1;
  private kittyImageCacheIds = new WeakMap<KittyImageData, number>();
  private imageCachePrunePending = false;
  private kittyImageData = new Map<number, KittyImageData>();
  private kittyVirtualPlacements = new Map<string, KittyVirtualPlacement>();
  private kittyRelativePlacements = new Map<string, KittyRelativePlacement>();
  private mainScreenKittyVirtualPlacements = new Map<string, KittyVirtualPlacement>();
  private mainScreenKittyRelativePlacements = new Map<string, KittyRelativePlacement>();
  private kittyVirtualOriginsDirty = false;
  private kittyImageNumbers = new Map<number, number>();
  private nextKittyImageId = 1;
  private cellPixelWidth = DEFAULT_ITERM2_CELL_PIXEL_WIDTH;
  private cellPixelHeight = DEFAULT_ITERM2_CELL_PIXEL_HEIGHT;
  private pendingKittyImage: PendingKittyImage | null = null;
  private pendingITerm2File: PendingITerm2File | null = null;
  private savedCursor = { x: 0, y: 0 };
  private lastPrintedChar = ' '; // CSI b (REP) 용
  private applicationCursorKeys = false;
  private autoWrapMode = true;
  private kittyKeyboardMainFlags = 0;
  private kittyKeyboardAlternateFlags = 0;
  private kittyKeyboardMainStack: number[] = [];
  private kittyKeyboardAlternateStack: number[] = [];
  private bracketedPasteMode = false;
  private bellHandler: (() => void) | null = null;
  private cursorVisible = true;
  private usingAlternateScreen = false;
  private mainScreenBuffer: Cell[][] | null = null;
  private mainScreenScrollback: Cell[][] = [];
  private mainScreenCursor = { x: 0, y: 0 };
  private mainScreenScrollRegion = { top: 0, bottom: 0 };
  private synchronizedOutput = false; // mode 2026: true이면 렌더링 보류
  private mouseMode = 0; // 0=off, 9=X10 press-only, 1000=normal, 1002=button-event, 1003=any-event
  private sgrMouseEncoding = false; // mode 1006: SGR 마우스 인코딩

  // 터미널 → 원격 앱 응답 콜백 (DA, DSR 등)
  private paletteColors = [...DEFAULT_PALETTE];
  private oscColorDefaults = { ...DEFAULT_OSC_COLORS };
  private oscColors = { ...DEFAULT_OSC_COLORS };
  private oscTitle = '';
  private oscCurrentDirectoryUri: string | null = null;
  private activeHyperlink: TerminalHyperlink | null = null;
  private shellIntegration: TerminalShellIntegrationState = {
    phase: 'none',
    row: 0,
    col: 0,
    exitStatus: null,
  };
  private onResponse: ((data: string) => void) | null = null;
  setResponseHandler(handler: (data: string) => void) {
    this.onResponse = handler;
  }
  private onOscEvent: ((event: TerminalOscEvent) => void) | null = null;
  private notifications = new OscNotifications();
  private notificationSupport = false;
  private replayingNotifications = false;
  private notificationSequenceSuppressed = false;

  setNotificationSupport(enabled: boolean) {
    this.notificationSupport = enabled;
    if (!enabled) this.notifications.clear();
  }

  /** Replayed output must not reissue external notifications. Queries still respond. */
  writeReplay(data: string) {
    this.notifications.clear();
    this.replayingNotifications = true;
    this.notificationSequenceSuppressed = true;
    try {
      this.write(data);
    } finally {
      this.replayingNotifications = false;
      this.notifications.clear();
    }
  }
  setOscEventHandler(handler: (event: TerminalOscEvent) => void) {
    this.onOscEvent = handler;
  }
  setOscColorDefaults(colors: TerminalOscColors) {
    const foreground = normalizeOscColor(colors.foreground);
    const background = normalizeOscColor(colors.background);
    const cursor = normalizeOscColor(colors.cursor);
    if (!foreground || !background || !cursor) return;
    this.oscColorDefaults = { foreground, background, cursor };
    this.oscColors = { ...this.oscColorDefaults };
    this.emitOscColors();
  }
  getOscTitle(): string {
    return this.oscTitle;
  }
  getCurrentDirectoryUri(): string | null {
    return this.oscCurrentDirectoryUri;
  }
  getOscColors(): TerminalOscColors {
    return { ...this.oscColors };
  }
  getShellIntegrationState(): TerminalShellIntegrationState {
    return { ...this.shellIntegration };
  }
  setCellSize(width: number, height: number) {
    if (Number.isFinite(width) && width > 0) this.cellPixelWidth = width;
    if (Number.isFinite(height) && height > 0) this.cellPixelHeight = height;
  }

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.scrollBottom = rows - 1;
    this.mainScreenScrollRegion = { top: 0, bottom: this.scrollBottom };
    this.buffer = this.createBuffer();
    this.fullBufferDirty = true;
  }

  private markFullBufferDirty() {
    this.synchronizedPaint = undefined;
    this.fullBufferDirty = true;
    this.kittyVirtualOriginsDirty = true;
  }

  // Keep one reusable span per screen row. A row's first write after
  // clearing the set replaces its old bounds, even after a full redraw.
  private markRowDirty(bufferY: number, start = 0, end = this.cols) {
    if (this.allDirty || start >= end) return;
    const rows = this.dirtyRows;
    const span = rows.columns[bufferY] ??= { start, end };
    if (rows.has(bufferY)) {
      if (start < span.start) span.start = start;
      if (end > span.end) span.end = end;
    } else {
      rows.add(bufferY);
      span.start = start;
      span.end = end;
    }
  }

  private markAllRowsDirty() {
    this.allDirty = true;
    this.dirtyRows.clear();
  }

  private createBuffer(): Cell[][] {
    const buffer: Cell[][] = [];
    for (let y = 0; y < this.rows; y++) {
      buffer.push(this.createEmptyRow());
    }
    return buffer;
  }

  private createEmptyRow(): Cell[] {
    return new Array<Cell>(this.cols).fill(this.emptyCell);
  }

  private createEmptyCell(): Cell {
    return this.emptyCell;
  }

  private cloneRow(row: Cell[], shareEmptyCells = false): Cell[] {
    return row.map((cell) => {
      if (shareEmptyCells && cell === this.emptyCell) return cell;
      const cloned: Cell = {
        char: cell.char,
        style: cell.style,
        hyperlink: cell.hyperlink ? { ...cell.hyperlink } : undefined,
        imagePlaceholder: cell.imagePlaceholder ? { ...cell.imagePlaceholder } : undefined,
        textSizing: cell.textSizing ? { ...cell.textSizing } : undefined,
      };
      const cwd = printedDirectoryUris.get(cell);
      if (cwd) printedDirectoryUris.set(cloned, cwd);
      return cloned;
    });
  }

  private cloneBuffer(buffer: Cell[][], shareEmptyCells = false): Cell[][] {
    return buffer.map((row) => this.cloneRow(row, shareEmptyCells));
  }

  private isFullScreenRegion(scrollTop: number, scrollBottom: number, rowCount: number): boolean {
    return scrollTop === 0 && scrollBottom === Math.max(0, rowCount - 1);
  }

  private restoreViewportState(
    snapshotBufferRows: Cell[][] | undefined,
    snapshotScrollbackRows: Cell[][] | undefined,
    snapshotCursorY: number,
    preserveLatestLines: boolean,
  ): { buffer: Cell[][]; scrollback: Cell[][]; cursorY: number; removedTopRows: number } {
    const normalizedScrollback = this
      .tailScrollback(snapshotScrollbackRows ?? [])
      .map((row) => this.snapshotRowToBufferRow(row));
    let removedTopRows = Math.max(0, (snapshotScrollbackRows?.length ?? 0) - normalizedScrollback.length);
    let nextScrollback = normalizedScrollback;
    let visibleRows = (snapshotBufferRows ?? []).map((row) => this.snapshotRowToBufferRow(row));
    let nextCursorY = snapshotCursorY;

    if (preserveLatestLines) {
      if (visibleRows.length > this.rows) {
        const overflowCount = visibleRows.length - this.rows;
        const combinedScrollback = normalizedScrollback.concat(visibleRows.slice(0, overflowCount));
        removedTopRows += Math.max(0, combinedScrollback.length - this.maxScrollback);
        nextScrollback = this.tailScrollback(combinedScrollback);
        visibleRows = visibleRows.slice(overflowCount);
        nextCursorY = Math.max(0, snapshotCursorY - overflowCount);
      } else if (visibleRows.length < this.rows) {
        const pulledCount = Math.min(this.rows - visibleRows.length, normalizedScrollback.length);
        const restoredRows =
          pulledCount > 0 ? normalizedScrollback.slice(normalizedScrollback.length - pulledCount) : [];
        nextScrollback =
          pulledCount > 0
            ? normalizedScrollback.slice(0, normalizedScrollback.length - pulledCount)
            : normalizedScrollback;
        visibleRows = restoredRows.concat(visibleRows);
        nextCursorY = snapshotCursorY + pulledCount;
      }
    }

    const nextBuffer = this.createBuffer();
    const copyRows = Math.min(visibleRows.length, this.rows);
    for (let y = 0; y < copyRows; y++) {
      nextBuffer[y] = visibleRows[y];
    }

    return {
      buffer: nextBuffer,
      scrollback: nextScrollback,
      cursorY: Math.min(this.rows - 1, Math.max(0, nextCursorY)),
      removedTopRows,
    };
  }

  private rowContentLength(row: Cell[]): number {
    let last = 0;
    for (let i = 0; i < row.length; i++) {
      if (row[i].char !== ' ' || row[i].textSizing) last = i + 1;
    }
    return Math.max(1, last);
  }

  resize(cols: number, rows: number, trackedPosition?: { x: number; y: number }) {
    if (cols === this.cols && rows === this.rows) {
      return trackedPosition ? { ...trackedPosition } : undefined;
    }

    type RowOrigin = {
      oldRow: number;
      startCol: number;
      endCol: number;
      reflowed: boolean;
    };

    const oldBuffer = this.buffer;
    const oldScrollback = this.scrollback;
    const oldRows = this.rows;
    const oldCols = this.cols;
    const oldCursorY = this.cursorY;
    const oldCursorX = this.cursorX;
    const oldScrollTop = this.scrollTop;
    const oldScrollBottom = this.scrollBottom;
    const oldScrollbackLength = oldScrollback.length;
    if (cols !== oldCols && this.sawBacktick) {
      // Only a pane intersecting the cut (or the old right edge on growth)
      // changes content width. Inspect its fence before copying any cells.
      for (let y = 0; y < oldBuffer.length; y++) {
        if (oldBuffer[y].some(cell => cell.char === "`")) {
          this.damageFencedRow(y, Math.min(cols, oldCols), Math.max(cols, oldCols), "resize");
        }
      }
    }
    const priorRowCount = (this.usingAlternateScreen ? 0 : oldScrollbackLength) + oldBuffer.length;
    const priorRow = (index: number) => this.usingAlternateScreen ? oldBuffer[index]
      : index < oldScrollbackLength ? oldScrollback[index] : oldBuffer[index - oldScrollbackLength];
    for (let index = 0; index + 1 < priorRowCount; index++) {
      const before = priorRow(index);
      const after = priorRow(index + 1);
      if (isReflowContinuation(before, after)) {
        if (!hasCompleteReflowIncomingContent(after)) {
          markUnprovenSnapshotRow(before);
          markUnprovenSnapshotRow(after);
        }
      } else if (cols > oldCols && before.length === oldCols && mightSpanBoundary(before, after)) {
        markUnprovenSnapshotRow(before);
        markUnprovenSnapshotRow(after);
      }
    }
    const imageContentLengths = new Map<number, number>();
    for (const image of this.images) {
      imageContentLengths.set(
        image.row,
        Math.max(imageContentLengths.get(image.row) ?? 0, image.col + 1),
      );
    }
    const originForRow = (oldRow: number): RowOrigin => ({
      oldRow,
      startCol: 0,
      endCol: Math.max(oldCols, imageContentLengths.get(oldRow) ?? 0),
      reflowed: false,
    });
    const mainScreenUsesFullScrollRegion =
      this.mainScreenBuffer !== null &&
      this.isFullScreenRegion(
        this.mainScreenScrollRegion.top,
        this.mainScreenScrollRegion.bottom,
        this.mainScreenBuffer.length,
      );
    const canReflowMainScreen =
      !this.usingAlternateScreen &&
      oldScrollTop === 0 &&
      oldScrollBottom === oldRows - 1;

    // Keep row/column provenance beside every row so physical image anchors
    // follow the same trim, pull, wrap, and scrollback operations as text.
    let nextBufferRows = oldBuffer;
    let nextBufferOrigins: Array<RowOrigin | null> = oldBuffer.map((_, index) =>
      originForRow(oldScrollbackLength + index),
    );
    let nextScrollback = this.usingAlternateScreen ? [] : oldScrollback;
    let nextScrollbackOrigins: Array<RowOrigin | null> = this.usingAlternateScreen
      ? []
      : oldScrollback.map((_, index) => originForRow(index));
    let nextCursorY = oldCursorY;

    if (canReflowMainScreen) {
      if (rows < oldRows) {
        const trimmedCount = Math.max(0, oldCursorY - (rows - 1));
        const trimmedRows = oldBuffer.slice(0, trimmedCount);
        const trimmedOrigins = nextBufferOrigins.slice(0, trimmedCount);
        nextScrollback = this.tailScrollback(oldScrollback.concat(trimmedRows));
        nextScrollbackOrigins = this.tailScrollback(
          nextScrollbackOrigins.concat(trimmedOrigins),
        );
        nextBufferRows = oldBuffer.slice(trimmedCount);
        nextBufferOrigins = nextBufferOrigins.slice(trimmedCount);
        nextCursorY = Math.max(0, oldCursorY - trimmedCount);
      } else if (rows > oldRows) {
        const pulledCount = Math.min(rows - oldRows, nextScrollback.length);
        const restoredRows =
          pulledCount > 0 ? nextScrollback.slice(nextScrollback.length - pulledCount) : [];
        const restoredOrigins =
          pulledCount > 0
            ? nextScrollbackOrigins.slice(nextScrollbackOrigins.length - pulledCount)
            : [];
        nextScrollback =
          pulledCount > 0 ? nextScrollback.slice(0, nextScrollback.length - pulledCount) : nextScrollback;
        nextScrollbackOrigins =
          pulledCount > 0
            ? nextScrollbackOrigins.slice(0, nextScrollbackOrigins.length - pulledCount)
            : nextScrollbackOrigins;
        nextBufferRows = restoredRows.concat(oldBuffer);
        nextBufferOrigins = restoredOrigins.concat(nextBufferOrigins);
        nextCursorY = oldCursorY + pulledCount;
      }
    }

    // Narrowing splits rows into chunks instead of dropping content.
    let finalRows: Cell[][];
    let finalOrigins: Array<RowOrigin | null>;
    let finalCursorY = nextCursorY;
    let finalCursorX = Math.min(oldCursorX, cols - 1);

    if (canReflowMainScreen && cols < oldCols) {
      const allRows: Cell[][] = [];
      const allOrigins: Array<RowOrigin | null> = [];
      let cursorRowOffset = 0;
      for (let y = 0; y < nextBufferRows.length; y++) {
        const row = nextBufferRows[y];
        const origin = nextBufferOrigins[y];
        const contentLength = Math.max(
          this.rowContentLength(row),
          origin ? (imageContentLengths.get(origin.oldRow) ?? 0) : 0,
        );
        const predecessor = y > 0 ? nextBufferRows[y - 1] : nextScrollback.at(-1);
        const continuesPrevious = predecessor && isReflowContinuation(predecessor, row);
        let pushed = 0;
        let start = 0;
        while (start < contentLength) {
          let end = Math.min(start + cols, contentLength);
          // Keep a wide main cell and its placeholder in one chunk whenever
          // the target grid has enough columns.
          if (
            cols > 1 &&
            end - start === cols &&
            end < contentLength &&
            row[end].char === '' &&
            row[end - 1].char !== '' &&
            isWideChar(row[end - 1].char)
          ) {
            end -= 1;
          }
          const chunk = row.slice(start, end);
          copyUnprovenSnapshotRow(row, chunk, start, end);
          if (pushed === 0 && continuesPrevious) {
            const priorChunk = y > 0 ? allRows.at(-1) : predecessor;
            if (priorChunk) recordReflowContinuation(priorChunk, chunk,
              Math.min(priorChunk.length, reflowContinuationEnd(predecessor!, row) ?? priorChunk.length));
          } else if (pushed > 0) {
            recordReflowContinuation(allRows[allRows.length - 1], chunk);
          }
          allRows.push(chunk);
          allOrigins.push(
            origin
              ? {
                  oldRow: origin.oldRow,
                  startCol: origin.startCol + start,
                  endCol: origin.startCol + end,
                  reflowed: true,
                }
              : null,
          );
          start = end;
          pushed++;
        }
        if (pushed > 0) markReflowTail(allRows[allRows.length - 1]);
        if (pushed === 0) {
          allRows.push([]);
          allOrigins.push(origin);
          pushed = 1;
        }
        if (y < nextCursorY) cursorRowOffset += pushed;
      }

      const cursorRow = nextBufferRows[nextCursorY];
      if (cursorRow) {
        const within = Math.min(
          Math.floor(oldCursorX / cols),
          Math.max(1, Math.ceil(this.rowContentLength(cursorRow) / cols)) - 1,
        );
        finalCursorY = cursorRowOffset + within;
        finalCursorX = oldCursorX % cols;
      }

      finalRows = allRows;
      finalOrigins = allOrigins;
    } else {
      finalRows = nextBufferRows;
      finalOrigins = nextBufferOrigins;
      finalCursorY = nextCursorY;
      finalCursorX = Math.min(oldCursorX, cols - 1);
    }

    this.cols = cols;
    this.rows = rows;

    // Fit the reflowed screen into the viewport while keeping provenance in
    // lockstep. Rows above the cursor enter scrollback; rows below it drop.
    if (finalRows.length > rows) {
      const keptCount = Math.min(finalRows.length, finalCursorY + 1);
      const overflowCount = Math.max(0, keptCount - rows);
      if (this.usingAlternateScreen) {
        if (overflowCount > 0) markLostAlternateEdge(finalRows, overflowCount, 1, keptCount);
        if (keptCount < finalRows.length) markLostAlternateEdge(finalRows, keptCount - 1, -1, overflowCount - 1);
        if (rows < 3) {
          for (let y = overflowCount; y < keptCount; y++) {
            for (let x = 0; x < finalRows[y].length; x++) {
              if (isTerminalPathDividerColumn(finalRows, y, x)) heightClippedDividers.add(finalRows[y][x]);
            }
          }
        }
      } else if (finalRows[keptCount]?.some(cell => cell.char.trim() || cell.char === "")) {
        markUnprovenSnapshotRow(finalRows[keptCount - 1]);
      }
      finalRows = finalRows.slice(0, keptCount);
      finalOrigins = finalOrigins.slice(0, keptCount);
      if (overflowCount > 0) {
        if (!this.usingAlternateScreen) {
          const combined = nextScrollback.concat(finalRows.slice(0, overflowCount));
          const retainedStart = Math.max(0, combined.length - this.maxScrollback);
          if (retainedStart > 0) {
            markIfLostPredecessor(combined[retainedStart - 1],
              combined[retainedStart] ?? finalRows[overflowCount]);
          }
          nextScrollback = this.tailScrollback(combined);
          nextScrollbackOrigins = this.tailScrollback(
            nextScrollbackOrigins.concat(finalOrigins.slice(0, overflowCount)),
          );
        }
        finalRows = finalRows.slice(overflowCount);
        finalOrigins = finalOrigins.slice(overflowCount);
        finalCursorY -= overflowCount;
      }
    } else if (finalRows.length < rows) {
      while (finalRows.length < rows) {
        finalRows.push([]);
        finalOrigins.push(null);
      }
    }

    if (!canReflowMainScreen && cols < oldCols) {
      const retained = nextScrollback.length ? nextScrollback.concat(finalRows) : finalRows;
      markClippedPathRows(retained, nextScrollback.length, cols);
    }

    if (oldScrollback.length && nextScrollback.length && oldScrollback[0] !== nextScrollback[0]) {
      const index = oldScrollback.indexOf(nextScrollback[0]);
      if (index > 0) markIfLostPredecessor(oldScrollback[index - 1], nextScrollback[0]);
    }
    this.scrollback = nextScrollback;
    this.buffer = this.createBuffer();

    const copyRows = Math.min(finalRows.length, rows);
    for (let y = 0; y < copyRows; y++) {
      const source = finalRows[y];
      for (let x = 0; x < source.length && x < cols; x++) {
        this.buffer[y][x] = source[x];
      }
      copyUnprovenSnapshotRow(source, this.buffer[y], 0, Math.min(source.length, cols));
      if (isReflowTail(source)) markReflowTail(this.buffer[y]);
    }
    const scrollbackEnd = this.scrollback.at(-1);
    if (scrollbackEnd && copyRows > 0 &&
      isReflowContinuation(scrollbackEnd, finalRows[0])) {
      recordReflowContinuation(scrollbackEnd, this.buffer[0],
        reflowContinuationEnd(scrollbackEnd, finalRows[0]) ?? scrollbackEnd.length);
    }
    for (let y = 0; y + 1 < copyRows; y++) {
      const end = reflowContinuationEnd(finalRows[y], finalRows[y + 1]);
      if (end === null || end > cols) continue;
      recordReflowContinuation(this.buffer[y], this.buffer[y + 1], end);
    }

    const anchorDestinations = new Map<
      number,
      Array<{ startCol: number; endCol: number; row: number; reflowed: boolean }>
    >();
    const recordDestination = (origin: RowOrigin | null, row: number) => {
      if (!origin) return;
      const destinations = anchorDestinations.get(origin.oldRow) ?? [];
      destinations.push({
        startCol: origin.startCol,
        endCol: origin.endCol,
        row,
        reflowed: origin.reflowed,
      });
      anchorDestinations.set(origin.oldRow, destinations);
    };
    for (let y = 0; y < nextScrollbackOrigins.length; y++) {
      recordDestination(nextScrollbackOrigins[y], y);
    }
    for (let y = 0; y < finalOrigins.length; y++) {
      recordDestination(finalOrigins[y], nextScrollback.length + y);
    }

    let resizedTrackedPosition: { x: number; y: number } | null | undefined;
    if (trackedPosition) {
      const destinations = anchorDestinations.get(trackedPosition.y);
      const destination =
        destinations?.find((candidate) =>
          trackedPosition.x >= candidate.startCol && trackedPosition.x < candidate.endCol
        ) ?? destinations?.at(-1);
      const trackedRowWillReflow = cols < oldCols && destination?.reflowed === true;
      resizedTrackedPosition = destination
        ? {
            x: trackedRowWillReflow
              ? trackedPosition.x % cols
              : Math.min(cols - 1, Math.max(0, trackedPosition.x)),
            y: destination.row,
          }
        : null;
    }

    const previousImages = this.images;
    this.images = previousImages.flatMap((image) => {
      const destination = anchorDestinations
        .get(image.row)
        ?.find((candidate) => image.col >= candidate.startCol && image.col < candidate.endCol);
      if (!destination) return [];
      return [
        {
          ...image,
          row: destination.row,
          col: image.col - destination.startCol,
        },
      ];
    });
    this.deleteRelativeGroupsForRemovedPhysicalPlacements(previousImages, this.images);

    this.cursorX = Math.min(finalCursorX, cols - 1);
    this.cursorY = Math.min(finalCursorY, rows - 1);

    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;

    this.mainScreenScrollRegion = mainScreenUsesFullScrollRegion
      ? { top: 0, bottom: this.rows - 1 }
      : {
          top: Math.min(this.rows - 1, Math.max(0, this.mainScreenScrollRegion.top)),
          bottom: Math.min(this.rows - 1, Math.max(0, this.mainScreenScrollRegion.bottom)),
        };
    this.normalizeTextSizingRows(this.scrollback.concat(this.buffer));
    this.markFullBufferDirty();
    this.refreshKittyVirtualOrigins();
    this.markAllRowsDirty();
    return resizedTrackedPosition;
  }

  private oscSequenceLimit(): number {
    if (this.escapeBuffer.startsWith('99;')) return 4096 + 1024 + 4;
    if (this.escapeBuffer.startsWith('1337;File')) return MAX_CONTROL_SEQUENCE_CHARS;
    if (this.escapeBuffer.startsWith('52;')) return MAX_OSC_CLIPBOARD_BASE64_CHARS + 64;
    return MAX_OSC_SEQUENCE_CHARS;
  }

  write(data: string) {
    let offset = 0;
    while (offset < data.length) {
      if (data.charCodeAt(offset) < 0x20) {
        this.inspectedPrintRow = null;
        this.processChar(data[offset]);
        offset++;
        continue;
      }
      // Printable characters cannot change SGR or palette state. Look up the
      // frozen style once per run, stopping before any control or escape.
      if (this.parseState === 'normal') {
        const style = this.getInternedStyle(this.style);
        do {
          const width = data.codePointAt(offset)! > 0xffff ? 2 : 1;
          this.putChar(width === 1 ? data[offset] : data.slice(offset, offset + width), style);
          offset += width;
        } while (offset < data.length && data.charCodeAt(offset) >= 0x20);
        continue;
      }
      if (this.parseState === 'apc' || this.parseState === 'apcDiscard') {
        APC_BOUNDARY.lastIndex = offset;
        const boundary = APC_BOUNDARY.exec(data)?.index ?? data.length;
        if (this.parseState === 'apcDiscard') {
          offset = boundary;
        } else {
          let end = Math.min(boundary, offset + Math.max(0, MAX_KITTY_APC_SEQUENCE_CHARS - this.escapeBuffer.length));
          // Leave a code point crossing the size limit to the normal state transition.
          if (end > offset && end < data.length &&
              data.charCodeAt(end - 1) >= 0xd800 && data.charCodeAt(end - 1) <= 0xdbff &&
              data.charCodeAt(end) >= 0xdc00 && data.charCodeAt(end) <= 0xdfff) {
            end--;
          }
          this.escapeBuffer += data.slice(offset, end);
          offset = end;
        }
        if (offset === data.length) break;
      }
      const width = data.codePointAt(offset)! > 0xffff ? 2 : 1;
      this.processChar(width === 1 ? data[offset] : data.slice(offset, offset + width));
      offset += width;
    }
  }

  private processChar(char: string) {
    switch (this.parseState) {
      case 'normal':
        if (char === '\x1b') {
          this.parseState = 'escape';
          this.escapeBuffer = '';
        } else if (char === '\r') {
          this.cursorX = 0;
        } else if (char === '\n') {
          this.lineFeed();
        } else if (char === '\b') {
          if (this.cursorX > 0) this.cursorX--;
        } else if (char === '\t') {
          // Tab to next 8-column boundary
          this.cursorX = Math.min(this.cols - 1, (Math.floor(this.cursorX / 8) + 1) * 8);
        } else if (char === '\x07') {
          this.bellHandler?.();
        }
        break;

      case 'escape':
        if (char === '[') {
          this.parseState = 'csi';
        } else if (char === ']') {
          this.parseState = 'osc';
          this.notificationSequenceSuppressed = this.replayingNotifications;
        } else if (char === 'O') {
          this.parseState = 'ss3';
        } else if (char === '_') {
          this.parseState = 'apc';
        } else if (char === 'P') {
          this.parseState = 'dcs';
        } else if (char === '(' || char === ')' || char === '*' || char === '+' || char === '-' || char === '.' || char === '/') {
          this.parseState = 'charset';
        } else if (char === '7') {
          // Save cursor
          this.savedCursor = { x: this.cursorX, y: this.cursorY };
          this.parseState = 'normal';
        } else if (char === '8') {
          // Restore cursor
          this.cursorX = this.savedCursor.x;
          this.cursorY = this.savedCursor.y;
          this.parseState = 'normal';
        } else if (char === 'M') {
          // Reverse line feed
          if (this.cursorY === this.scrollTop) {
            this.scrollRegionDown(1);
          } else if (this.cursorY > 0) {
            this.cursorY--;
          }
          this.parseState = 'normal';
        } else if (char === 'D') {
          this.lineFeed();
          this.parseState = 'normal';
        } else {
          // Unknown escape, return to normal
          this.parseState = 'normal';
        }
        break;

      case 'ss3':
        if (char === 'A') {
          this.cursorY = Math.max(0, this.cursorY - 1);
        } else if (char === 'B') {
          this.cursorY = Math.min(this.rows - 1, this.cursorY + 1);
        } else if (char === 'C') {
          this.cursorX = Math.min(this.cols - 1, this.cursorX + 1);
        } else if (char === 'D') {
          this.cursorX = Math.max(0, this.cursorX - 1);
        }
        this.parseState = 'normal';
        break;

      case 'charset':
        this.parseState = 'normal';
        break;

      case 'csi':
        if (char >= '@' && char <= '~') {
          if (this.escapeBuffer.length >= MAX_CSI_SEQUENCE_CHARS) {
            this.escapeBuffer = '';
          } else {
            this.escapeBuffer += char;
            this.handleCSI(this.escapeBuffer);
          }
          this.parseState = 'normal';
        } else if (this.escapeBuffer.length >= MAX_CSI_SEQUENCE_CHARS) {
          this.escapeBuffer = '';
          this.parseState = 'csiDiscard';
        } else {
          this.escapeBuffer += char;
        }
        break;

      case 'csiDiscard':
        if (char >= '@' && char <= '~') {
          this.parseState = 'normal';
        }
        break;

      case 'osc':
        if (char === '\x07') {
          this.handleOSC(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'oscEscape';
        } else if (this.escapeBuffer.length >= this.oscSequenceLimit()) {
          if (this.escapeBuffer.startsWith('99;')) this.notifications.clear();
          this.escapeBuffer = '';
          this.pendingITerm2File = null;
          this.parseState = 'oscDiscard';
        } else {
          this.escapeBuffer += char;
        }
        break;

      case 'oscEscape':
        if (char === '\\') {
          this.handleOSC(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'oscEscape';
        } else if (this.escapeBuffer.length + 2 > this.oscSequenceLimit()) {
          if (this.escapeBuffer.startsWith('99;')) this.notifications.clear();
          this.escapeBuffer = '';
          this.pendingITerm2File = null;
          this.parseState = 'oscDiscard';
        } else {
          this.escapeBuffer += '\x1b' + char;
          this.parseState = 'osc';
        }
        break;

      case 'oscDiscard':
        if (char === '\x07') {
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'oscDiscardEscape';
        }
        break;

      case 'oscDiscardEscape':
        if (char === '\\') this.parseState = 'normal';
        else if (char !== '\x1b') this.parseState = 'oscDiscard';
        break;

      case 'apc':
        if (char === '\x18' || char === '\x1a') {
          this.escapeBuffer = '';
          this.pendingKittyImage = null;
          this.parseState = 'normal';
        } else if (char === '\x07') {
          this.handleAPC(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'apcEscape';
        } else if (this.escapeBuffer.length >= MAX_KITTY_APC_SEQUENCE_CHARS) {
          this.escapeBuffer = '';
          this.pendingKittyImage = null;
          this.parseState = 'apcDiscard';
        } else {
          this.escapeBuffer += char;
        }
        break;

      case 'dcs':
        if (char === '\x18' || char === '\x1a') {
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x07') {
          this.handleDCS(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'dcsEscape';
        } else if (this.escapeBuffer.length >= MAX_CONTROL_SEQUENCE_CHARS) {
          this.escapeBuffer = '';
          this.parseState = 'dcsDiscard';
        } else {
          this.escapeBuffer += char;
        }
        break;

      case 'apcEscape':
        if (char === '\x18' || char === '\x1a') {
          this.escapeBuffer = '';
          this.pendingKittyImage = null;
          this.parseState = 'normal';
        } else if (char === '\\') {
          this.handleAPC(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'apcEscape';
        } else if (this.escapeBuffer.length + 2 > MAX_KITTY_APC_SEQUENCE_CHARS) {
          this.escapeBuffer = '';
          this.pendingKittyImage = null;
          this.parseState = 'apcDiscard';
        } else {
          this.escapeBuffer += '\x1b' + char;
          this.parseState = 'apc';
        }
        break;

      case 'apcDiscard':
        if (char === '\x07' || char === '\x18' || char === '\x1a') {
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'apcDiscardEscape';
        }
        break;

      case 'apcDiscardEscape':
        if (char === '\\' || char === '\x18' || char === '\x1a') this.parseState = 'normal';
        else if (char !== '\x1b') this.parseState = 'apcDiscard';
        break;

      case 'dcsEscape':
        if (char === '\x18' || char === '\x1a') {
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\\') {
          this.handleDCS(this.escapeBuffer);
          this.escapeBuffer = '';
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'dcsEscape';
        } else if (this.escapeBuffer.length + 2 > MAX_CONTROL_SEQUENCE_CHARS) {
          this.escapeBuffer = '';
          this.parseState = 'dcsDiscard';
        } else {
          this.escapeBuffer += '\x1b' + char;
          this.parseState = 'dcs';
        }
        break;

      case 'dcsDiscard':
        if (char === '\x07' || char === '\x18' || char === '\x1a') {
          this.parseState = 'normal';
        } else if (char === '\x1b') {
          this.parseState = 'dcsDiscardEscape';
        }
        break;

      case 'dcsDiscardEscape':
        if (char === '\\' || char === '\x18' || char === '\x1a') this.parseState = 'normal';
        else if (char !== '\x1b') this.parseState = 'dcsDiscard';
        break;
    }
  }

  private handleAPC(seq: string) {
    if (!seq.startsWith('G')) return;
    this.handleKittyGraphics(seq.slice(1));
  }
  private handleDCS(seq: string) {
    const commandIndex = seq.indexOf('q');
    if (commandIndex < 0) return;
    const rawParams = seq.slice(0, commandIndex);
    if (!/^[0-9;?]*$/.test(rawParams)) return;
    const params = rawParams.replace(/^\?/, '').split(';').map((value) => Number.parseInt(value || '0', 10));
    const decoded = decodeSixel(seq.slice(commandIndex + 1), {
      maxWidth: MAX_IMAGE_PIXEL_DIMENSION,
      maxHeight: MAX_IMAGE_PIXEL_DIMENSION,
      maxPixels: MAX_IMAGE_PIXELS,
      transparentBackground: params[1] === 1,
    });
    if (!decoded || !this.canRetainImageData(decoded.data)) return;

    const placement = this.resolveImagePlacementCells(
      new Map(),
      decoded.width,
      decoded.height * decoded.pixelAspectRatio,
    );
    if (!placement) return;
    this.appendTerminalImage({
      kind: 'rgba',
      protocol: 'sixel',
      id: this.nextImageId++,
      row: this.scrollback.length + this.cursorY,
      col: this.cursorX,
      widthCells: placement.width,
      heightCells: placement.height,
      pixelWidth: decoded.width,
      pixelHeight: decoded.height,
      destinationPixelWidth: decoded.width,
      destinationPixelHeight: decoded.height * decoded.pixelAspectRatio,
      sourceX: 0,
      sourceY: 0,
      sourceWidth: decoded.width,
      sourceHeight: decoded.height,
      offsetX: 0,
      offsetY: 0,
      zIndex: 0,
      data: decoded.data,
    });
    this.advanceCursorRows(placement.height);
    this.markAllRowsDirty();
  }

  private handleOSC(seq: string) {
    const separatorIndex = seq.indexOf(';');
    const command = separatorIndex < 0 ? seq : seq.slice(0, separatorIndex);
    const payload = separatorIndex < 0 ? '' : seq.slice(separatorIndex + 1);
    switch (command) {
      case '0':
      case '2':
        this.handleOscTitle(payload);
        return;
      case '4':
        this.handleOscPalette(payload);
        return;
      case '7':
        this.handleOscCurrentDirectory(payload);
        return;
      case '8':
        this.handleOscHyperlink(payload);
        return;
      case '10':
      case '11':
      case '12':
        this.handleOscDynamicColor(command, payload);
        return;
      case '52':
        this.handleOscClipboard(payload);
        return;
      case '99': {
        if (!this.notificationSupport) return;
        const result = this.notifications.receive(payload);
        if (result.response) this.onResponse?.(result.response);
        if (this.notificationSequenceSuppressed) this.notifications.clear();
        else if (result.notification) this.onOscEvent?.({ type: 'notification', notification: result.notification });
        return;
      }
      case '66':
        this.handleOscTextSizing(payload);
        return;
      case '104':
        this.resetOscPalette(payload);
        return;
      case '110':
      case '111':
      case '112':
        this.resetOscDynamicColor(command);
        return;
      case '133':
        this.handleOscShellIntegration(payload);
        return;
    }

    if (seq.startsWith('1337;File=')) {
      this.handleITerm2File(seq.slice('1337;File='.length));
    } else if (seq.startsWith('1337;MultipartFile=')) {
      const args = this.parseITerm2Params(seq.slice('1337;MultipartFile='.length));
      if (!args) {
        this.pendingITerm2File = null;
        return;
      }
      this.pendingITerm2File = {
        args,
        chunks: [],
        encodedLength: 0,
      };
    } else if (seq.startsWith('1337;FilePart=')) {
      const pending = this.pendingITerm2File;
      if (!pending) return;

      const chunk = seq.slice('1337;FilePart='.length);
      if (
        pending.chunks.length >= MAX_IMAGE_CHUNKS ||
        pending.encodedLength + chunk.length > MAX_IMAGE_BASE64_CHARS
      ) {
        this.pendingITerm2File = null;
        return;
      }

      pending.chunks.push(chunk);
      pending.encodedLength += chunk.length;
    } else if (seq === '1337;FileEnd') {
      const pending = this.pendingITerm2File;
      this.pendingITerm2File = null;
      if (pending) this.completeITerm2File(pending.args, pending.chunks);
    }
  }

  private handleOscTextSizing(payload: string) {
    const separatorIndex = payload.indexOf(';');
    if (separatorIndex < 0) return;

    const rawMetadata = payload.slice(0, separatorIndex);
    const text = payload.slice(separatorIndex + 1);
    if (!text || OSC_TEXT_ENCODER.encode(text).length > MAX_OSC_TEXT_BYTES) return;

    let scale = 1;
    let width = 0;
    let numerator = 0;
    let denominator = 0;
    let verticalAlign: 0 | 1 | 2 = 0;
    let horizontalAlign: 0 | 1 | 2 = 0;
    for (const item of rawMetadata.split(':')) {
      if (!item) continue;
      const match = /^([a-z])=(\d+)$/.exec(item);
      if (!match) return;
      const value = Number.parseInt(match[2], 10);
      switch (match[1]) {
        case 's':
          if (value < 1 || value > 7) return;
          scale = value;
          break;
        case 'w':
          if (value < 0 || value > 7) return;
          width = value;
          break;
        case 'n':
          if (value < 0 || value > 15) return;
          numerator = value;
          break;
        case 'd':
          if (value < 0 || value > 15) return;
          denominator = value;
          break;
        case 'v':
          if (value < 0 || value > 2) return;
          verticalAlign = value as 0 | 1 | 2;
          break;
        case 'h':
          if (value < 0 || value > 2) return;
          horizontalAlign = value as 0 | 1 | 2;
          break;
      }
    }
    if ((numerator !== 0 || denominator !== 0) && denominator <= numerator) return;

    const options = {
      scale,
      numerator,
      denominator,
      verticalAlign,
      horizontalAlign,
    };
    if (width > 0) {
      this.putTextSizingBlock(text, width, options);
      return;
    }

    for (const { segment } of OSC_TEXT_SEGMENTER.segment(text)) {
      if (OSC_TEXT_ZERO_WIDTH_GRAPHEME.test(segment)) {
        this.combineTextSizingMarkAt(this.cursorY, this.cursorX, segment);
        continue;
      }
      const width = segment.includes('\ufe0e')
        ? 1
        : segment.includes('\ufe0f') ||
            isWideChar(segment) ||
            OSC_TEXT_EMOJI_PRESENTATION.test(segment)
          ? 2
          : 1;
      this.putTextSizingBlock(segment, width, options);
    }
  }

  private handleOscTitle(payload: string) {
    this.oscTitle = sanitizeOscTitle(payload);
    this.onOscEvent?.({ type: 'title', value: this.oscTitle });
  }

  private handleOscCurrentDirectory(payload: string) {
    const safe = safeOscUri(payload);
    if (!safe) return;
    try {
      const uri = new URL(safe);
      if (
        uri.protocol !== 'file:' ||
        uri.username ||
        uri.password ||
        uri.port ||
        uri.search ||
        uri.hash
      ) {
        return;
      }
      this.oscCurrentDirectoryUri = uri.href;
      this.onOscEvent?.({ type: 'current-directory', uri: uri.href });
    } catch {
      return;
    }
  }

  private handleOscHyperlink(payload: string) {
    const separatorIndex = payload.indexOf(';');
    if (separatorIndex < 0) return;
    const rawParams = payload.slice(0, separatorIndex);
    const rawUri = payload.slice(separatorIndex + 1);
    if (!rawUri) {
      this.activeHyperlink = null;
      return;
    }
    const uri = safeOscUri(rawUri);
    if (!uri || rawParams.length > 512) return;

    let id: string | undefined;
    for (const field of rawParams.split(':')) {
      const equals = field.indexOf('=');
      if (equals < 0 || field.slice(0, equals) !== 'id') continue;
      const candidate = field.slice(equals + 1);
      if (!candidate || candidate.length > 256 || !safeOscUri(candidate)) return;
      id = candidate;
    }
    this.activeHyperlink = Object.freeze({ uri, ...(id ? { id } : {}) });
  }

  private parseOscPaletteIndex(value: string): number | null {
    if (!/^\d{1,3}$/.test(value)) return null;
    const index = Number.parseInt(value, 10);
    return index <= 255 ? index : null;
  }

  private handleOscPalette(payload: string) {
    const fields = payload.split(';');
    if (fields.length < 2 || fields.length % 2 !== 0) return;
    const changed = new Set<number>();
    for (let index = 0; index < fields.length; index += 2) {
      const paletteIndex = this.parseOscPaletteIndex(fields[index]);
      if (paletteIndex === null) continue;
      const color = fields[index + 1];
      if (color === '?') {
        this.onResponse?.(`\x1b]4;${paletteIndex};${formatOscColor(this.paletteColors[paletteIndex])}\x1b\\`);
        continue;
      }
      const normalized = normalizeOscColor(color);
      if (normalized && normalized !== this.paletteColors[paletteIndex]) {
        this.paletteColors[paletteIndex] = normalized;
        changed.add(paletteIndex);
      }
    }
    this.refreshOscPaletteStyles(changed);
  }

  private refreshOscPaletteStyles(changed: Set<number>) {
    if (changed.size === 0) return;
    const refreshed = new Map<TextStyle, TextStyle>();
    const refresh = (style: TextStyle, intern: boolean): TextStyle => {
      if (intern) {
        const cached = refreshed.get(style);
        if (cached) return cached;
      }
      const updateForeground = style.ansiFgIndex !== undefined && changed.has(style.ansiFgIndex);
      const updateBackground = style.ansiBgIndex !== undefined && changed.has(style.ansiBgIndex);
      const next = updateForeground || updateBackground
        ? {
            ...style,
            ...(updateForeground ? { fg: this.paletteColors[style.ansiFgIndex!] } : {}),
            ...(updateBackground ? { bg: this.paletteColors[style.ansiBgIndex!] } : {}),
          }
        : style;
      const result = intern && next !== style ? this.getInternedStyle(next) : next;
      if (intern) refreshed.set(style, result);
      return result;
    };

    this.style = refresh(this.style, false);
    for (const rows of [this.scrollback, this.buffer, this.mainScreenScrollback, this.mainScreenBuffer ?? []]) {
      for (const row of rows) {
        for (let col = 0; col < row.length; col++) {
          const cell = row[col];
          const style = refresh(cell.style, true);
          if (style !== cell.style) {
            const updated = { ...cell, style };
            replaceRepaintedCell(row, col, cell, updated);
            row[col] = updated;
          }
        }
      }
    }
    this.markAllRowsDirty();
  }

  private handleOscDynamicColor(command: '10' | '11' | '12', payload: string) {
    const key = command === '10' ? 'foreground' : command === '11' ? 'background' : 'cursor';
    if (payload === '?') {
      this.onResponse?.(`\x1b]${command};${formatOscColor(this.oscColors[key])}\x1b\\`);
      return;
    }
    const color = normalizeOscColor(payload);
    if (!color) return;
    this.oscColors = { ...this.oscColors, [key]: color };
    this.emitOscColors();
  }

  private resetOscPalette(payload: string) {
    const changed = new Set<number>();
    const reset = (index: number) => {
      if (this.paletteColors[index] === DEFAULT_PALETTE[index]) return;
      this.paletteColors[index] = DEFAULT_PALETTE[index];
      changed.add(index);
    };
    if (!payload) {
      for (let index = 0; index < DEFAULT_PALETTE.length; index++) reset(index);
    } else {
      for (const field of payload.split(';')) {
        const index = this.parseOscPaletteIndex(field);
        if (index !== null) reset(index);
      }
    }
    this.refreshOscPaletteStyles(changed);
  }

  private resetOscDynamicColor(command: '110' | '111' | '112') {
    const key = command === '110' ? 'foreground' : command === '111' ? 'background' : 'cursor';
    this.oscColors = { ...this.oscColors, [key]: this.oscColorDefaults[key] };
    this.emitOscColors();
  }

  private emitOscColors() {
    this.onOscEvent?.({ type: 'colors', colors: { ...this.oscColors } });
    this.markAllRowsDirty();
  }

  private handleOscClipboard(payload: string) {
    const separatorIndex = payload.indexOf(';');
    if (separatorIndex < 0 || payload.slice(0, separatorIndex) !== 'c') return;
    const encoded = payload.slice(separatorIndex + 1);
    if (
      encoded === '?' ||
      encoded.length > MAX_OSC_CLIPBOARD_BASE64_CHARS ||
      encoded.length % 4 !== 0 ||
      !STRICT_BASE64.test(encoded)
    ) {
      return;
    }

    try {
      const bytes = this.decodeBase64Chunk(encoded);
      if (bytes.length > MAX_OSC_CLIPBOARD_BYTES) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) return;
      this.onOscEvent?.({ type: 'clipboard', text });
    } catch {
      return;
    }
  }

  private handleOscShellIntegration(payload: string) {
    const fields = payload.split(';');
    const marker = fields[0];
    const phase = marker === 'A'
      ? 'prompt'
      : marker === 'B'
        ? 'command'
        : marker === 'C'
          ? 'output'
          : marker === 'D'
            ? 'finished'
            : null;
    if (!phase) return;

    let exitStatus = this.shellIntegration.exitStatus;
    if (marker === 'D') {
      const rawStatus = fields[1];
      exitStatus = rawStatus !== undefined && /^\d{1,3}$/.test(rawStatus)
        ? Math.min(255, Number.parseInt(rawStatus, 10))
        : null;
    }
    this.shellIntegration = {
      phase,
      row: this.scrollback.length + this.cursorY,
      col: this.cursorX,
      exitStatus,
    };
  }

  private handleITerm2File(seq: string) {
    const separatorIndex = seq.indexOf(':');
    if (separatorIndex < 0) return;

    const args = this.parseITerm2Params(seq.slice(0, separatorIndex));
    if (!args) return;
    this.completeITerm2File(args, [seq.slice(separatorIndex + 1)]);
  }

  private completeITerm2File(args: Map<string, string>, chunks: string[]) {
    if (args.get('inline') !== '1' || chunks.length === 0) return;

    const bytes = this.decodeConcatenatedBase64Bytes(chunks);
    if (!bytes) return;

    const mimeType = this.detectEncodedImageMimeType(bytes);
    if (!mimeType) return;

    const dimensions = this.resolveEncodedImageDimensions(bytes, mimeType);
    if (!dimensions || !this.isImageDimensionsAllowed(dimensions.width, dimensions.height)) return;

    const placementCells = this.resolveITerm2Placement(
      args.get('width'),
      args.get('height'),
      dimensions,
      args.get('preserveAspectRatio') !== '0',
    );
    if (!placementCells || !this.canRetainImageData(bytes)) {
      return;
    }

    const row = this.scrollback.length + this.cursorY;
    const col = this.cursorX;
    const common = {
      id: this.nextImageId++,
      protocol: 'iterm2' as const,
      row,
      col,
      widthCells: placementCells.width,
      heightCells: placementCells.height,
      pixelWidth: dimensions.width,
      destinationPixelWidth: placementCells.destinationPixelWidth,
      destinationPixelHeight: placementCells.destinationPixelHeight,
      pixelHeight: dimensions.height,
      sourceX: 0,
      sourceY: 0,
      sourceWidth: dimensions.width,
      sourceHeight: dimensions.height,
      offsetX: 0,
      offsetY: 0,
      zIndex: 0,
    };
    const terminalImage: TerminalImage = mimeType === 'image/png'
      ? { ...common, kind: 'png', mimeType, data: bytes }
      : {
          ...common,
          kind: 'encoded',
          mimeType,
          data: bytes,
          animated: dimensions.animated,
          decodedFramePixels: dimensions.decodedFramePixels,
        };

    this.appendTerminalImage(terminalImage);
    if (args.get('doNotMoveCursor') !== '1') this.advanceCursorRows(placementCells.height);
    this.markAllRowsDirty();
  }

  private parseITerm2Params(rawParams: string): Map<string, string> | null {
    if (
      rawParams.length > MAX_IMAGE_METADATA_CHARS ||
      this.hasTooManyControlFields(rawParams, ';')
    ) {
      return null;
    }

    const params = new Map<string, string>();
    for (const part of rawParams.split(';')) {
      const separatorIndex = part.indexOf('=');
      if (separatorIndex <= 0) continue;
      params.set(part.slice(0, separatorIndex), part.slice(separatorIndex + 1));
    }
    return params;
  }

  private parseITerm2PixelSize(value: string | undefined, axis: 'width' | 'height'): number | null {
    if (!value || value.length === 0 || value === 'auto') return null;
    const pixelUnit = value.endsWith('px');
    const percentUnit = value.endsWith('%');
    const numberText = pixelUnit ? value.slice(0, -2) : percentUnit ? value.slice(0, -1) : value;
    const parsed = Number.parseFloat(numberText);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    if (!pixelUnit && !percentUnit) {
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x30 || code > 0x39) return null;
      }
    }
    const cellPixels = axis === 'width' ? this.cellPixelWidth : this.cellPixelHeight;
    if (pixelUnit) return parsed;
    if (percentUnit) {
      const baseCells = axis === 'width' ? this.cols : this.rows;
      return baseCells * cellPixels * parsed / 100;
    }
    return parsed * cellPixels;
  }

  private resolveITerm2Placement(
    widthValue: string | undefined,
    heightValue: string | undefined,
    dimensions: { width: number; height: number },
    preserveAspectRatio: boolean,
  ): {
    width: number;
    height: number;
    destinationPixelWidth: number;
    destinationPixelHeight: number;
  } | null {
    const requestedWidth = this.parseITerm2PixelSize(widthValue, 'width');
    const requestedHeight = this.parseITerm2PixelSize(heightValue, 'height');
    const availableWidth = Math.max(1, (this.cols - this.cursorX) * this.cellPixelWidth);
    const availableHeight = Math.max(1, this.rows * this.cellPixelHeight);
    let destinationPixelWidth: number;
    let destinationPixelHeight: number;

    if (preserveAspectRatio) {
      const boxWidth = Math.min(availableWidth, requestedWidth ?? availableWidth);
      const boxHeight = Math.min(availableHeight, requestedHeight ?? availableHeight);
      const maxScale = requestedWidth === null && requestedHeight === null
        ? 1
        : Number.POSITIVE_INFINITY;
      const scale = Math.min(
        maxScale,
        boxWidth / dimensions.width,
        boxHeight / dimensions.height,
      );
      destinationPixelWidth = dimensions.width * scale;
      destinationPixelHeight = dimensions.height * scale;
    } else {
      destinationPixelWidth = Math.min(availableWidth, requestedWidth ?? dimensions.width);
      destinationPixelHeight = Math.min(availableHeight, requestedHeight ?? dimensions.height);
    }

    if (
      !Number.isFinite(destinationPixelWidth) ||
      !Number.isFinite(destinationPixelHeight) ||
      destinationPixelWidth <= 0 ||
      destinationPixelHeight <= 0
    ) {
      return null;
    }
    return {
      width: Math.max(1, Math.ceil(destinationPixelWidth / this.cellPixelWidth)),
      height: Math.max(1, Math.ceil(destinationPixelHeight / this.cellPixelHeight)),
      destinationPixelWidth,
      destinationPixelHeight,
    };
  }


  private detectEncodedImageMimeType(data: Uint8Array): EncodedImageMimeType | null {
    if (data.length >= 8 && PNG_SIGNATURE.every((byte, index) => data[index] === byte)) return 'image/png';
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
    if (
      data.length >= 6 &&
      data[0] === 0x47 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x38 &&
      (data[4] === 0x37 || data[4] === 0x39) &&
      data[5] === 0x61
    ) {
      return 'image/gif';
    }
    if (
      data.length >= 12 &&
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50
    ) {
      return 'image/webp';
    }
    return null;
  }

  private resolveEncodedImageDimensions(
    data: Uint8Array,
    mimeType: EncodedImageMimeType,
  ): EncodedImageDimensions | null {
    if (mimeType === 'image/gif') return this.parseGifDimensions(data);
    if (mimeType === 'image/webp') return this.parseWebpDimensions(data);
    const dimensions = mimeType === 'image/png'
      ? this.parsePngDimensions(data)
      : this.parseJpegDimensions(data);
    return dimensions
      ? { ...dimensions, animated: false, decodedFramePixels: dimensions.width * dimensions.height }
      : null;
  }
  private parseJpegDimensions(data: Uint8Array): { width: number; height: number } | null {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;

    let offset = 2;
    while (offset + 3 < data.length) {
      if (data[offset] !== 0xff) {
        offset++;
        continue;
      }

      while (offset < data.length && data[offset] === 0xff) offset++;
      if (offset >= data.length) return null;

      const marker = data[offset++];
      if (marker === 0xd9 || marker === 0xda) return null;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 1 >= data.length) return null;

      const length = this.readUint16(data, offset);
      if (length < 2 || offset + length > data.length) return null;

      if (this.isJpegStartOfFrame(marker)) {
        if (length < 7) return null;
        const height = this.readUint16(data, offset + 3);
        const width = this.readUint16(data, offset + 5);
        if (width <= 0 || height <= 0) return null;
        return { width, height };
      }

      offset += length;
    }
    return null;
  }

  private isJpegStartOfFrame(marker: number): boolean {
    return (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    );
  }

  private parseGifDimensions(data: Uint8Array): EncodedImageDimensions | null {
    if (data.length < 14) return null;

    const width = this.readLittleEndianUint16(data, 6);
    const height = this.readLittleEndianUint16(data, 8);
    if (width <= 0 || height <= 0) return null;

    let offset = 13;
    if ((data[10] & 0x80) !== 0) {
      offset += 3 * (1 << ((data[10] & 0x07) + 1));
    }
    if (offset > data.length) return null;

    let frameCount = 0;
    let decodedFramePixels = 0;
    while (offset < data.length) {
      const blockType = data[offset++];
      if (blockType === 0x3b) {
        return frameCount > 0
          ? {
              width,
              height,
              animated: frameCount > 1,
              decodedFramePixels: Math.max(width * height, decodedFramePixels),
            }
          : null;
      }

      if (blockType === 0x21) {
        if (offset >= data.length) return null;
        offset++;
        const nextOffset = this.skipGifSubBlocks(data, offset);
        if (nextOffset === null) return null;
        offset = nextOffset;
        continue;
      }

      if (blockType !== 0x2c || offset + 9 > data.length) return null;
      const left = this.readLittleEndianUint16(data, offset);
      const top = this.readLittleEndianUint16(data, offset + 2);
      const frameWidth = this.readLittleEndianUint16(data, offset + 4);
      const frameHeight = this.readLittleEndianUint16(data, offset + 6);
      const packedFields = data[offset + 8];
      if (
        frameWidth <= 0 ||
        frameHeight <= 0 ||
        left + frameWidth > width ||
        top + frameHeight > height
      ) {
        return null;
      }
      frameCount++;
      decodedFramePixels += frameWidth * frameHeight;
      if (frameCount > MAX_ANIMATED_IMAGE_FRAMES || decodedFramePixels > MAX_TOTAL_IMAGE_PIXELS) return null;

      offset += 9;
      if ((packedFields & 0x80) !== 0) {
        offset += 3 * (1 << ((packedFields & 0x07) + 1));
      }
      if (offset >= data.length) return null;

      offset++;
      const nextOffset = this.skipGifSubBlocks(data, offset);
      if (nextOffset === null) return null;
      offset = nextOffset;
    }

    return null;
  }

  private skipGifSubBlocks(data: Uint8Array, startOffset: number): number | null {
    let offset = startOffset;
    while (offset < data.length) {
      const blockLength = data[offset++];
      if (blockLength === 0) return offset;
      if (offset + blockLength > data.length) return null;
      offset += blockLength;
    }
    return null;
  }

  private parseWebpDimensions(data: Uint8Array): EncodedImageDimensions | null {
    if (data.length < 25) return null;

    const chunkType = String.fromCharCode(data[12], data[13], data[14], data[15]);
    if (chunkType === 'VP8X') {
      if (data.length < 30) return null;
      const width = 1 + this.readLittleEndianUint24(data, 24);
      const height = 1 + this.readLittleEndianUint24(data, 27);
      const animated = (data[20] & 0x02) !== 0;
      if (!animated) {
        return { width, height, animated: false, decodedFramePixels: width * height };
      }

      let offset = 12;
      let frameCount = 0;
      let decodedFramePixels = 0;
      while (offset + 8 <= data.length) {
        const type = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
        const chunkLength = this.readLittleEndianUint32(data, offset + 4);
        const chunkStart = offset + 8;
        const chunkEnd = chunkStart + chunkLength;
        if (chunkEnd > data.length) return null;
        if (type === 'ANMF') {
          if (chunkLength < 16) return null;
          const frameX = this.readLittleEndianUint24(data, chunkStart) * 2;
          const frameY = this.readLittleEndianUint24(data, chunkStart + 3) * 2;
          const frameWidth = 1 + this.readLittleEndianUint24(data, chunkStart + 6);
          const frameHeight = 1 + this.readLittleEndianUint24(data, chunkStart + 9);
          if (frameX + frameWidth > width || frameY + frameHeight > height) return null;
          frameCount++;
          decodedFramePixels += frameWidth * frameHeight;
          if (frameCount > MAX_ANIMATED_IMAGE_FRAMES || decodedFramePixels > MAX_TOTAL_IMAGE_PIXELS) return null;
        }
        offset = chunkEnd + (chunkLength & 1);
      }
      return frameCount > 0
        ? {
            width,
            height,
            animated: true,
            decodedFramePixels: Math.max(width * height, decodedFramePixels),
          }
        : null;
    }

    if (chunkType === 'VP8L') {
      if (data[20] !== 0x2f) return null;
      const width = 1 + data[21] + ((data[22] & 0x3f) << 8);
      const height = 1 + ((data[22] & 0xc0) >> 6) + (data[23] << 2) + ((data[24] & 0x0f) << 10);
      return { width, height, animated: false, decodedFramePixels: width * height };
    }

    if (
      chunkType === 'VP8 ' &&
      data.length >= 30 &&
      data[23] === 0x9d &&
      data[24] === 0x01 &&
      data[25] === 0x2a
    ) {
      const width = (data[26] + (data[27] << 8)) & 0x3fff;
      const height = (data[28] + (data[29] << 8)) & 0x3fff;
      return { width, height, animated: false, decodedFramePixels: width * height };
    }

    return null;
  }

  private readLittleEndianUint16(data: Uint8Array, offset: number): number {
    return data[offset] + (data[offset + 1] << 8);
  }

  private readLittleEndianUint24(data: Uint8Array, offset: number): number {
    return data[offset] + (data[offset + 1] << 8) + (data[offset + 2] << 16);
  }

  private readLittleEndianUint32(data: Uint8Array, offset: number): number {
    return data[offset] +
      data[offset + 1] * 0x100 +
      data[offset + 2] * 0x10000 +
      data[offset + 3] * 0x1000000;
  }
  private readUint16(data: Uint8Array, offset: number): number {
    return (data[offset] << 8) + data[offset + 1];
  }

  private handleKittyGraphics(seq: string) {
    this.imageCachePrunePending = true;
    const separatorIndex = seq.indexOf(';');
    const rawParams = separatorIndex >= 0 ? seq.slice(0, separatorIndex) : seq;
    const payload = separatorIndex >= 0 ? seq.slice(separatorIndex + 1) : '';
    const params = this.parseKittyParams(rawParams);
    if (!params) {
      this.pendingKittyImage = null;
      return;
    }
    if (payload.length > MAX_KITTY_CHUNK_BASE64_CHARS) {
      this.pendingKittyImage = null;
      this.sendKittyResponse(params, false, 'ENOSPC:image chunk too large', null, true);
      return;
    }

    const action = params.get('a') ?? 't';
    if (action === 'd') {
      this.pendingKittyImage = null;
      this.handleKittyDelete(params);
      return;
    }
    if (action === 'p') {
      this.pendingKittyImage = null;
      this.placeStoredKittyImage(params);
      return;
    }
    if (action === 'a' || action === 'c') {
      this.pendingKittyImage = null;
      this.handleKittyAnimationControl(params);
      return;
    }
    if (!['t', 'T', 'q', 'f'].includes(action)) {
      this.pendingKittyImage = null;
      this.sendKittyResponse(params, false, 'EINVAL:unsupported action', null, true);
      return;
    }

    const continuesAnimation = action === 'f' && this.pendingKittyImage?.params.get('a') === 'f';
    const startsTransfer = (params.has('a') && !continuesAnimation) ||
      params.has('f') || params.has('s') || params.has('v') || params.has('t');
    if (startsTransfer) {
      this.pendingKittyImage = {
        params,
        chunks: [],
        encodedLength: 0,
      };
    } else if (this.pendingKittyImage) {
      for (const key of params.keys()) {
        if (key !== 'm' && key !== 'q' && !(key === 'a' && continuesAnimation)) {
          const rejected = this.pendingKittyImage;
          this.pendingKittyImage = null;
          this.sendKittyResponse(rejected.params, false, 'EINVAL:invalid continuation metadata', null, true);
          return;
        }
      }
      for (const [key, value] of params) {
        this.pendingKittyImage.params.set(key, value);
      }
    }

    const pending = this.pendingKittyImage;
    if (!pending) {
      this.sendKittyResponse(params, false, 'EINVAL:missing transfer', null, true);
      return;
    }
    if (payload.length > 0) {
      if (
        pending.chunks.length >= MAX_IMAGE_CHUNKS ||
        pending.encodedLength + payload.length > MAX_IMAGE_BASE64_CHARS
      ) {
        this.pendingKittyImage = null;
        this.sendKittyResponse(pending.params, false, 'ENOSPC:image payload too large', null, true);
        return;
      }
      pending.chunks.push(payload);
      pending.encodedLength += payload.length;
    }

    if (params.get('m') !== '1') this.completeKittyImage();
  }

  private parseKittyParams(rawParams: string): Map<string, string> | null {
    if (
      rawParams.length > MAX_IMAGE_METADATA_CHARS ||
      this.hasTooManyControlFields(rawParams, ',')
    ) {
      return null;
    }

    const params = new Map<string, string>();
    for (const part of rawParams.split(',')) {
      const separatorIndex = part.indexOf('=');
      if (separatorIndex <= 0) continue;
      params.set(part.slice(0, separatorIndex), part.slice(separatorIndex + 1));
    }
    return params;
  }

  private completeKittyImage() {
    const transfer = this.pendingKittyImage;
    this.pendingKittyImage = null;
    if (!transfer) return;

    const params = transfer.params;
    const action = params.get('a') ?? 't';
    const identity = this.resolveKittyImageIdentity(params, action === 't' || action === 'T' || action === 'q');
    if (!identity.ok) {
      this.sendKittyResponse(params, false, identity.error, null, true);
      return;
    }

    const medium = params.get('t') ?? 'd';
    if (medium !== 'd') {
      this.sendKittyResponse(params, false, 'ENOTSUP:transmission medium is not available over SSH', identity.imageId, true);
      return;
    }
    if (transfer.chunks.length === 0) {
      this.sendKittyResponse(params, false, 'EINVAL:missing image data', identity.imageId, true);
      return;
    }

    const decoded = this.decodeKittyImageData(params, transfer.chunks);
    if (!decoded.ok) {
      this.sendKittyResponse(params, false, decoded.error, identity.imageId, true);
      return;
    }
    const imageData = decoded.data;
    imageData.imageNumber = identity.imageNumber ?? undefined;

    if (action === 'q') {
      this.sendKittyResponse(params, true, 'OK', identity.imageId, true);
      return;
    }
    if (action === 'f') {
      this.addKittyAnimationFrame(params, identity.imageId, imageData);
      return;
    }
    if (!this.canRetainImageData(imageData.data, identity.imageId)) {
      this.sendKittyResponse(params, false, 'ENOSPC:image storage limit exceeded', identity.imageId, true);
      return;
    }

    const imageId = identity.imageId;
    if (imageId !== null) {
      this.removeAllKittyPlacementsForImage(imageId);
      this.kittyImageData.delete(imageId);
      this.storeKittyImageData(imageId, imageData);
      if (identity.imageNumber !== null) this.kittyImageNumbers.set(identity.imageNumber, imageId);
    }

    if (action === 'T') {
      // Kitty places a transfer at the cursor position when its final chunk arrives.
      const placed = this.addKittyPlacement(
        this.scrollback.length + this.cursorY, this.cursorX, params, imageData, imageId,
      );
      if (!placed.ok) {
        this.sendKittyResponse(params, false, placed.error, imageId, true);
        return;
      }
    }
    this.sendKittyResponse(params, true, 'OK', imageId);
  }

  private decodeKittyImageData(
    params: Map<string, string>,
    chunks: string[],
  ): { ok: true; data: KittyImageData } | { ok: false; error: string } {
    const decodedBytes = this.decodeIndependentBase64Bytes(chunks);
    if (!decodedBytes) return { ok: false, error: 'EINVAL:invalid base64 data' };
    let bytes: Uint8Array = decodedBytes;

    const compression = params.get('o');
    if (compression && compression !== 'z') {
      return { ok: false, error: 'ENOTSUP:unsupported compression' };
    }
    if (compression === 'z') {
      const decompressed = unzlibBounded(bytes);
      if (!decompressed.ok) return decompressed;
      bytes = decompressed.data;
    }

    const format = Number.parseInt(params.get('f') ?? '32', 10);
    if (format === 24 || format === 32) {
      const pixelWidth = this.parseKittyUint(params.get('s'));
      const pixelHeight = this.parseKittyUint(params.get('v'));
      if (pixelWidth === null || pixelHeight === null || !this.isImageDimensionsAllowed(pixelWidth, pixelHeight)) {
        return { ok: false, error: 'EINVAL:invalid image dimensions' };
      }
      const bytesPerPixel = format === 24 ? 3 : 4;
      const expectedLength = pixelWidth * pixelHeight * bytesPerPixel;
      if (bytes.length !== expectedLength) return { ok: false, error: 'EINVAL:unexpected pixel data size' };

      const data = format === 32
        ? new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8ClampedArray(pixelWidth * pixelHeight * 4);
      if (format === 24) {
        for (let src = 0, dst = 0; src < bytes.length; src += 3, dst += 4) {
          data[dst] = bytes[src];
          data[dst + 1] = bytes[src + 1];
          data[dst + 2] = bytes[src + 2];
          data[dst + 3] = 0xff;
        }
      }
      return { ok: true, data: { kind: 'rgba', pixelWidth, pixelHeight, data } };
    }

    if (format === 100) {
      const dimensions = this.parsePngDimensions(bytes);
      if (!dimensions || !this.isImageDimensionsAllowed(dimensions.width, dimensions.height)) {
        return { ok: false, error: 'EINVAL:invalid PNG data' };
      }
      return {
        ok: true,
        data: {
          kind: 'png',
          pixelWidth: dimensions.width,
          pixelHeight: dimensions.height,
          mimeType: 'image/png',
          data: bytes,
        },
      };
    }
    return { ok: false, error: 'ENOTSUP:unsupported image format' };
  }

  private resolveKittyImageIdentity(
    params: Map<string, string>,
    allocateImageNumber: boolean,
  ):
    | { ok: true; imageId: number | null; imageNumber: number | null }
    | { ok: false; error: string } {
    const imageId = this.parseKittyUint(params.get('i'));
    const imageNumber = this.parseKittyUint(params.get('I'));
    if (params.has('i') && imageId === null) return { ok: false, error: 'EINVAL:invalid image id' };
    if (params.has('I') && imageNumber === null) return { ok: false, error: 'EINVAL:invalid image number' };
    if (imageId !== null && imageNumber !== null) return { ok: false, error: 'EINVAL:i and I are mutually exclusive' };
    if (imageId !== null) return { ok: true, imageId, imageNumber: null };
    if (imageNumber === null) return { ok: true, imageId: null, imageNumber: null };

    if (!allocateImageNumber) {
      return { ok: true, imageId: this.kittyImageNumbers.get(imageNumber) ?? null, imageNumber };
    }
    let allocatedId = this.nextKittyImageId;
    while (this.kittyImageData.has(allocatedId)) {
      allocatedId = allocatedId === 0xffffffff ? 1 : allocatedId + 1;
      if (allocatedId === this.nextKittyImageId) return { ok: false, error: 'ENOSPC:no image ids available' };
    }
    this.nextKittyImageId = allocatedId === 0xffffffff ? 1 : allocatedId + 1;
    return { ok: true, imageId: allocatedId, imageNumber };
  }

  private placeStoredKittyImage(params: Map<string, string>) {
    const identity = this.resolveKittyImageIdentity(params, false);
    if (!identity.ok) {
      this.sendKittyResponse(params, false, identity.error, null, true);
      return;
    }
    if (identity.imageId === null) {
      this.sendKittyResponse(params, false, 'ENOENT:image not found', null, true);
      return;
    }
    const imageData = this.kittyImageData.get(identity.imageId);
    if (!imageData) {
      this.sendKittyResponse(params, false, 'ENOENT:image not found', identity.imageId, true);
      return;
    }
    const placed = this.addKittyPlacement(
      this.scrollback.length + this.cursorY,
      this.cursorX,
      params,
      imageData,
      identity.imageId,
    );
    this.sendKittyResponse(params, placed.ok, placed.ok ? 'OK' : placed.error, identity.imageId, true);
  }

  private storeKittyImageData(imageId: number, imageData: KittyImageData) {
    this.kittyImageData.delete(imageId);
    this.kittyImageData.set(imageId, imageData);
    while (this.kittyImageData.size > MAX_KITTY_IMAGE_DATA) {
      const oldestId = this.kittyImageData.keys().next().value as number | undefined;
      if (oldestId === undefined) return;
      this.freeKittyImageData(oldestId);
    }
  }

  private freeKittyImageData(imageId: number) {
    this.kittyImageData.delete(imageId);
    for (const [imageNumber, mappedId] of this.kittyImageNumbers) {
      if (mappedId === imageId) this.kittyImageNumbers.delete(imageNumber);
    }
  }
  private hasKittyImageReference(imageId: number): boolean {
    if (
      this.images.some((image) => image.protocol === 'kitty' && image.imageId === imageId) ||
      this.mainScreenImages.some((image) => image.protocol === 'kitty' && image.imageId === imageId)
    ) {
      return true;
    }
    for (const placement of this.kittyVirtualPlacements.values()) {
      if (placement.imageId === imageId) return true;
    }
    for (const placement of this.kittyRelativePlacements.values()) {
      if (placement.imageId === imageId) return true;
    }
    for (const placement of this.mainScreenKittyVirtualPlacements.values()) {
      if (placement.imageId === imageId) return true;
    }
    for (const placement of this.mainScreenKittyRelativePlacements.values()) {
      if (placement.imageId === imageId) return true;
    }
    return false;
  }

  private kittyImageCacheId(imageData: KittyImageData): number {
    const existing = this.kittyImageCacheIds.get(imageData);
    if (existing !== undefined) return existing;
    const cacheId = this.nextImageId++;
    this.kittyImageCacheIds.set(imageData, cacheId);
    return cacheId;
  }
  consumeImageCachePruneRequest(): ReadonlySet<number> | null {
    if (!this.imageCachePrunePending) return null;
    this.imageCachePrunePending = false;
    const retainedCacheIds = new Set<number>();
    const placedKittyImageIds = new Set<number>();
    const collectRenderedImage = (image: TerminalImage) => {
      retainedCacheIds.add(image.dataId ?? image.id);
      if (image.protocol === 'kitty' && image.imageId !== undefined) {
        placedKittyImageIds.add(image.imageId);
      }
    };
    for (const image of this.images) collectRenderedImage(image);
    for (const image of this.mainScreenImages) collectRenderedImage(image);
    const collectStoredPlacements = (placements: Iterable<{ imageId: number }>) => {
      for (const placement of placements) placedKittyImageIds.add(placement.imageId);
    };
    collectStoredPlacements(this.kittyVirtualPlacements.values());
    collectStoredPlacements(this.kittyRelativePlacements.values());
    collectStoredPlacements(this.mainScreenKittyVirtualPlacements.values());
    collectStoredPlacements(this.mainScreenKittyRelativePlacements.values());
    for (const imageId of placedKittyImageIds) {
      const imageData = this.kittyImageData.get(imageId);
      if (!imageData) continue;
      const rootCacheId = this.kittyImageCacheIds.get(imageData);
      if (rootCacheId !== undefined) retainedCacheIds.add(rootCacheId);
      for (const frame of imageData.animation?.frames ?? []) {
        const frameCacheId = this.kittyImageCacheIds.get(frame.data);
        if (frameCacheId !== undefined) retainedCacheIds.add(frameCacheId);
      }
    }
    return retainedCacheIds;
  }


  private addKittyPlacement(
    row: number,
    col: number,
    params: Map<string, string>,
    imageData: KittyImageData,
    imageId: number | null,
  ): { ok: true } | { ok: false; error: string } {
    const source = this.resolveKittySourceRect(params, imageData.pixelWidth, imageData.pixelHeight);
    if (!source) return { ok: false, error: 'EINVAL:invalid source rectangle' };

    const placementId = this.parseKittyUint(params.get('p'));
    const parentImageId = this.parseKittyUint(params.get('P'));
    const parentPlacementId = this.parseKittyUint(params.get('Q'));
    const placementCells = this.resolveImagePlacementCells(
      params,
      source.width,
      source.height,
      col,
      false,
    );
    if (!placementCells) return { ok: false, error: 'EINVAL:invalid placement size' };
    const offsetX = this.parseNonNegativeInteger(params.get('X')) ?? 0;
    const offsetY = this.parseNonNegativeInteger(params.get('Y')) ?? 0;
    const horizontalOffset = this.parseKittyInt32(params.get('H')) ?? 0;
    const verticalOffset = this.parseKittyInt32(params.get('V')) ?? 0;
    const zIndex = this.parseKittyInt32(params.get('z')) ?? 0;
    if (
      (params.has('p') && placementId === null) ||
      (params.has('P') && parentImageId === null) ||
      (params.has('Q') && parentPlacementId === null) ||
      (params.has('X') && this.parseNonNegativeInteger(params.get('X')) === null) ||
      (params.has('Y') && this.parseNonNegativeInteger(params.get('Y')) === null) ||
      (params.has('H') && this.parseKittyInt32(params.get('H')) === null) ||
      (params.has('V') && this.parseKittyInt32(params.get('V')) === null) ||
      (params.has('z') && this.parseKittyInt32(params.get('z')) === null)
    ) {
      return { ok: false, error: 'EINVAL:invalid placement parameters' };
    }
    if (offsetX >= this.cellPixelWidth || offsetY >= this.cellPixelHeight) {
      return { ok: false, error: 'EINVAL:cell offset exceeds cell size' };
    }

    const imageNumber = imageData.imageNumber;
    const virtual = params.get('U') === '1';
    if (virtual) {
      if (parentImageId !== null) return { ok: false, error: 'EINVAL:virtual placement cannot be relative' };
      if (imageId === null) return { ok: false, error: 'EINVAL:virtual placement requires an image id' };
      const key = this.kittyVirtualPlacementKey(imageId, placementId);
      const replacesDetachedPlacement =
        this.kittyVirtualPlacements.has(key) || this.kittyRelativePlacements.has(key);
      if (
        !replacesDetachedPlacement &&
        this.kittyVirtualPlacements.size + this.kittyRelativePlacements.size >= MAX_KITTY_DETACHED_PLACEMENTS
      ) {
        return { ok: false, error: 'ENOSPC:image placement limit exceeded' };
      }
      this.kittyRelativePlacements.delete(key);
      this.removeKittyPlacements((placement) =>
        placement.protocol === 'kitty' && placement.imageId === imageId && placement.placementId === (placementId ?? undefined));
      this.kittyVirtualPlacements.set(key, {
        imageId,
        imageNumber,
        placementId: placementId ?? undefined,
        columns: placementCells.width,
        rows: placementCells.height,
        zIndex,
      });
      return { ok: true };
    }

    if (parentImageId !== null) {
      if (imageId === null || placementId === null) {
        return { ok: false, error: 'EINVAL:relative placement requires image and placement ids' };
      }
      const childKey = this.kittyVirtualPlacementKey(imageId, placementId);
      let ancestorKey = this.kittyVirtualPlacementKey(parentImageId, parentPlacementId);
      if (!this.hasKittyPlacement(parentImageId, parentPlacementId)) {
        return { ok: false, error: 'ENOPARENT:parent placement not found' };
      }
      let depth = 1;
      while (true) {
        if (ancestorKey === childKey) return { ok: false, error: 'ECYCLE:relative placement cycle' };
        const ancestor = this.kittyRelativePlacements.get(ancestorKey);
        if (!ancestor) break;
        depth++;
        if (depth > 8) return { ok: false, error: 'ETOODEEP:relative placement chain too deep' };
        ancestorKey = this.kittyVirtualPlacementKey(ancestor.parentImageId, ancestor.parentPlacementId ?? null);
      }
      const replacesDetachedPlacement =
        this.kittyVirtualPlacements.has(childKey) || this.kittyRelativePlacements.has(childKey);
      if (
        !replacesDetachedPlacement &&
        this.kittyVirtualPlacements.size + this.kittyRelativePlacements.size >= MAX_KITTY_DETACHED_PLACEMENTS
      ) {
        return { ok: false, error: 'ENOSPC:image placement limit exceeded' };
      }
      this.removeKittyPlacements((placement) =>
        placement.protocol === 'kitty' && placement.imageId === imageId && placement.placementId === placementId);
      this.kittyVirtualPlacements.delete(childKey);
      this.kittyRelativePlacements.set(childKey, {
        id: this.nextImageId++,
        imageId,
        imageNumber,
        placementId,
        parentImageId,
        parentPlacementId: parentPlacementId ?? undefined,
        horizontalOffset,
        verticalOffset,
        widthCells: placementCells.width,
        heightCells: placementCells.height,
        sourceX: source.x,
        sourceY: source.y,
        sourceWidth: source.width,
        sourceHeight: source.height,
        offsetX,
        offsetY,
        zIndex,
      });
      this.markAllRowsDirty();
      return { ok: true };
    }

    if (imageId !== null && placementId !== null) {
      const key = this.kittyVirtualPlacementKey(imageId, placementId);
      this.kittyVirtualPlacements.delete(key);
      this.kittyRelativePlacements.delete(key);
      this.removeKittyPlacements(
        (placement) =>
          placement.protocol === 'kitty' &&
          placement.imageId === imageId &&
          placement.placementId === placementId,
      );
    }
    const common = {
      id: this.nextImageId++,
      protocol: 'kitty' as const,
      dataId: this.kittyImageCacheId(imageData),
      imageId: imageId ?? undefined,
      imageNumber,
      placementId: placementId ?? undefined,
      row,
      col,
      widthCells: placementCells.width,
      heightCells: placementCells.height,
      pixelWidth: imageData.pixelWidth,
      pixelHeight: imageData.pixelHeight,
      sourceX: source.x,
      sourceY: source.y,
      sourceWidth: source.width,
      sourceHeight: source.height,
      offsetX,
      offsetY,
      zIndex,
    };
    const terminalImage: TerminalImage = imageData.kind === 'png'
      ? { ...common, kind: 'png', mimeType: imageData.mimeType, data: imageData.data }
      : { ...common, kind: 'rgba', data: imageData.data };

    this.appendTerminalImage(terminalImage);
    if (params.get('C') !== '1') {
      this.advanceCursorAfterKittyPlacement(col, placementCells.width, placementCells.height);
    }
    this.markAllRowsDirty();
    return { ok: true };
  }

  private hasKittyPlacement(imageId: number, placementId: number | null): boolean {
    const key = this.kittyVirtualPlacementKey(imageId, placementId);
    if (this.kittyVirtualPlacements.has(key) || this.kittyRelativePlacements.has(key)) return true;
    return this.images.some((placement) =>
      placement.protocol === 'kitty' &&
      placement.imageId === imageId &&
      placement.placementId === (placementId ?? undefined));
  }

  private resolveKittySourceRect(
    params: Map<string, string>,
    pixelWidth: number,
    pixelHeight: number,
  ): { x: number; y: number; width: number; height: number } | null {
    const x = this.parseNonNegativeInteger(params.get('x')) ?? 0;
    const y = this.parseNonNegativeInteger(params.get('y')) ?? 0;
    if (x >= pixelWidth || y >= pixelHeight) return null;
    const requestedWidth = this.parseKittyUint(params.get('w')) ?? pixelWidth - x;
    const requestedHeight = this.parseKittyUint(params.get('h')) ?? pixelHeight - y;
    const width = Math.min(requestedWidth, pixelWidth - x);
    const height = Math.min(requestedHeight, pixelHeight - y);
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }

  private handleKittyDelete(params: Map<string, string>) {
    const selector = params.get('d') ?? 'a';
    const freeData = selector === selector.toUpperCase();
    const normalized = selector.toLowerCase();
    const placementId = this.parseKittyUint(params.get('p'));
    const identity = this.resolveKittyImageIdentity(params, false);
    if (!identity.ok) {
      this.sendKittyResponse(params, false, identity.error, null, true);
      return;
    }

    const cursorRow = this.scrollback.length + this.cursorY;
    const cursorCol = this.cursorX;
    const x = this.parseKittyUint(params.get('x'));
    const y = this.parseKittyUint(params.get('y'));
    const cellRow = y === null ? null : this.scrollback.length + y - 1;
    const cellCol = x === null ? null : x - 1;
    const zIndex = this.parseKittyInt32(params.get('z'));
    const affectedImageIds = new Set<number>();
    const matches = (image: TerminalImage) => {
      if (image.protocol !== 'kitty') return false;
      let matched = false;
      if (normalized === 'a') {
        const viewportTop = this.scrollback.length;
        matched = image.row < viewportTop + this.rows && image.row + image.heightCells > viewportTop;
      } else if (normalized === 'i') {
        matched = identity.imageId !== null && image.imageId === identity.imageId &&
          (placementId === null || image.placementId === placementId);
      } else if (normalized === 'n') {
        matched = identity.imageNumber !== null && image.imageNumber === identity.imageNumber &&
          (placementId === null || image.placementId === placementId);
      } else if (normalized === 'c') {
        matched = this.imageIntersectsCell(image, cursorRow, cursorCol);
      } else if (normalized === 'p') {
        matched = cellRow !== null && cellCol !== null && this.imageIntersectsCell(image, cellRow, cellCol);
      } else if (normalized === 'q') {
        matched = cellRow !== null && cellCol !== null && zIndex !== null && image.zIndex === zIndex &&
          this.imageIntersectsCell(image, cellRow, cellCol);
      } else if (normalized === 'r') {
        matched = x !== null && y !== null && image.imageId !== undefined && image.imageId >= x && image.imageId <= y;
      } else if (normalized === 'x') {
        matched = cellCol !== null && cellCol >= image.col && cellCol < image.col + image.widthCells;
      } else if (normalized === 'y') {
        matched = cellRow !== null && cellRow >= image.row && cellRow < image.row + image.heightCells;
      } else if (normalized === 'z') {
        matched = zIndex !== null && image.zIndex === zIndex;
      }
      if (matched && image.imageId !== undefined) affectedImageIds.add(image.imageId);
      return matched;
    };

    if (!['a', 'i', 'n', 'c', 'p', 'q', 'r', 'x', 'y', 'z', 'f'].includes(normalized)) {
      this.sendKittyResponse(params, false, 'EINVAL:unsupported delete selector', identity.imageId, true);
      return;
    }
    if (normalized === 'f') {
      this.deleteKittyAnimationFrames(identity.imageId, params);
      return;
    }
    const globalByIdentity = normalized === 'i' || normalized === 'n' || normalized === 'r';
    const matchesStoredPlacement = (placement: {
      imageId: number;
      imageNumber?: number;
      placementId?: number;
    }) => normalized === 'i'
      ? identity.imageId !== null && placement.imageId === identity.imageId &&
        (placementId === null || placement.placementId === placementId)
      : normalized === 'n'
        ? identity.imageNumber !== null && placement.imageNumber === identity.imageNumber &&
          (placementId === null || placement.placementId === placementId)
        : normalized === 'r' && x !== null && y !== null &&
          placement.imageId >= x && placement.imageId <= y;
    const removedParentKeys = this.images
      .filter(matches)
      .filter((image) => image.imageId !== undefined)
      .map((image) => this.kittyVirtualPlacementKey(image.imageId!, image.placementId ?? null));
    if (!globalByIdentity && this.kittyVirtualPlacements.size > 0) {
      const renderedPlacements = this.getImages();
      for (const [key, virtual] of this.kittyVirtualPlacements) {
        const matched = renderedPlacements.some((image) =>
          image.protocol === 'kitty' &&
          image.imageId === virtual.imageId &&
          (image.placementId === virtual.placementId || image.placementId === undefined) &&
          matches(image));
        if (!matched) continue;
        affectedImageIds.add(virtual.imageId);
        removedParentKeys.push(key);
        this.kittyVirtualPlacements.delete(key);
      }
    }
    const savedRemovedParentKeys = globalByIdentity
      ? this.mainScreenImages
        .filter(matches)
        .filter((image) => image.imageId !== undefined)
        .map((image) => this.kittyVirtualPlacementKey(image.imageId!, image.placementId ?? null))
      : [];
    this.removeKittyPlacements(matches, globalByIdentity);

    const relativeRenderIds = new Set(
      [...this.kittyRelativePlacements.values()].map((relative) => relative.id),
    );
    const relativeRenderImages = new Map(
      this.getImages()
        .filter((image) => relativeRenderIds.has(image.id))
        .map((image) => [image.id, image]),
    );
    for (const [key, relative] of this.kittyRelativePlacements) {
      const rendered = relativeRenderImages.get(relative.id);
      const matched = globalByIdentity
        ? matchesStoredPlacement(relative)
        : rendered ? matches(rendered) : false;
      if (matched) {
        affectedImageIds.add(relative.imageId);
        removedParentKeys.push(key);
      }
    }

    if (globalByIdentity) {
      for (const [key, virtual] of this.kittyVirtualPlacements) {
        if (!matchesStoredPlacement(virtual)) continue;
        affectedImageIds.add(virtual.imageId);
        removedParentKeys.push(key);
        this.kittyVirtualPlacements.delete(key);
      }
      for (const [key, relative] of this.mainScreenKittyRelativePlacements) {
        if (!matchesStoredPlacement(relative)) continue;
        affectedImageIds.add(relative.imageId);
        savedRemovedParentKeys.push(key);
      }
      for (const [key, virtual] of this.mainScreenKittyVirtualPlacements) {
        if (!matchesStoredPlacement(virtual)) continue;
        affectedImageIds.add(virtual.imageId);
        savedRemovedParentKeys.push(key);
        this.mainScreenKittyVirtualPlacements.delete(key);
      }
    }
    this.deleteKittyRelativePlacementGroups(removedParentKeys, affectedImageIds);
    this.deleteKittyRelativePlacementGroups(
      savedRemovedParentKeys,
      affectedImageIds,
      this.mainScreenKittyRelativePlacements,
    );
    if (freeData) {
      if (identity.imageId !== null) affectedImageIds.add(identity.imageId);
      for (const imageId of affectedImageIds) {
        if (!this.hasKittyImageReference(imageId)) this.freeKittyImageData(imageId);
      }
    }
    this.markAllRowsDirty();
    this.sendKittyResponse(params, true, 'OK', identity.imageId);
  }

  private deleteKittyRelativePlacementGroups(
    parentKeys: string[],
    affectedImageIds: Set<number>,
    placements: Map<string, KittyRelativePlacement> = this.kittyRelativePlacements,
  ) {
    const queue = [...new Set(parentKeys)];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const parentKey = queue.shift()!;
      if (visited.has(parentKey)) continue;
      visited.add(parentKey);
      const parentRelative = placements.get(parentKey);
      if (parentRelative) {
        affectedImageIds.add(parentRelative.imageId);
        placements.delete(parentKey);
      }
      for (const [key, relative] of placements) {
        const relativeParentKey = this.kittyVirtualPlacementKey(
          relative.parentImageId,
          relative.parentPlacementId ?? null,
        );
        if (relativeParentKey === parentKey) queue.push(key);
      }
    }
  }

  private removeAllKittyPlacementsForImage(imageId: number) {
    const currentParentKeys = this.images
      .filter((image) => image.protocol === 'kitty' && image.imageId === imageId)
      .map((image) => this.kittyVirtualPlacementKey(imageId, image.placementId ?? null));
    const savedParentKeys = this.mainScreenImages
      .filter((image) => image.protocol === 'kitty' && image.imageId === imageId)
      .map((image) => this.kittyVirtualPlacementKey(imageId, image.placementId ?? null));
    const collectStoredPlacements = (
      virtualPlacements: Map<string, KittyVirtualPlacement>,
      relativePlacements: Map<string, KittyRelativePlacement>,
      parentKeys: string[],
    ) => {
      for (const [key, placement] of virtualPlacements) {
        if (placement.imageId !== imageId) continue;
        parentKeys.push(key);
        virtualPlacements.delete(key);
      }
      for (const [key, placement] of relativePlacements) {
        if (placement.imageId === imageId) parentKeys.push(key);
      }
    };
    collectStoredPlacements(
      this.kittyVirtualPlacements,
      this.kittyRelativePlacements,
      currentParentKeys,
    );
    collectStoredPlacements(
      this.mainScreenKittyVirtualPlacements,
      this.mainScreenKittyRelativePlacements,
      savedParentKeys,
    );
    this.removeKittyPlacements(
      (image) => image.protocol === 'kitty' && image.imageId === imageId,
    );
    const affectedImageIds = new Set<number>();
    this.deleteKittyRelativePlacementGroups(currentParentKeys, affectedImageIds);
    this.deleteKittyRelativePlacementGroups(
      savedParentKeys,
      affectedImageIds,
      this.mainScreenKittyRelativePlacements,
    );
    this.kittyVirtualOriginsDirty = true;
  }

  private removeKittyPlacements(
    predicate: (image: TerminalImage) => boolean,
    includeSavedMainScreen = true,
  ) {
    const currentImageCount = this.images.length;
    const savedImageCount = this.mainScreenImages.length;
    this.images = this.images.filter((image) => !predicate(image));
    if (includeSavedMainScreen) {
      this.mainScreenImages = this.mainScreenImages.filter((image) => !predicate(image));
    }
    if (this.images.length !== currentImageCount || this.mainScreenImages.length !== savedImageCount) {
      this.imageCachePrunePending = true;
      this.markAllRowsDirty();
    }
  }

  private imageIntersectsCell(image: TerminalImage, row: number, col: number): boolean {
    return row >= image.row && row < image.row + image.heightCells &&
      col >= image.col && col < image.col + image.widthCells;
  }

  private resolveImagePlacementCells(
    params: Map<string, string>,
    pixelWidth: number,
    pixelHeight: number,
    col = this.cursorX,
    constrainToViewport = true,
  ): { width: number; height: number } | null {
    const widthCells = this.parseKittyUint(params.get('c'));
    const heightCells = this.parseKittyUint(params.get('r'));
    const maxWidth = constrainToViewport
      ? Math.max(1, this.cols - Math.max(0, col))
      : MAX_IMAGE_CELL_DIMENSION;
    const maxHeight = constrainToViewport ? Math.max(1, this.rows) : MAX_IMAGE_CELL_DIMENSION;
    if ((params.has('c') && widthCells === null) || (params.has('r') && heightCells === null)) return null;

    if (widthCells !== null && heightCells !== null) {
      return { width: Math.min(widthCells, maxWidth), height: Math.min(heightCells, maxHeight) };
    }
    if (widthCells !== null) {
      const width = Math.min(widthCells, maxWidth);
      const renderedHeightPixels = (width * this.cellPixelWidth * pixelHeight) / pixelWidth;
      return { width, height: Math.min(maxHeight, Math.max(1, Math.ceil(renderedHeightPixels / this.cellPixelHeight))) };
    }
    if (heightCells !== null) {
      const height = Math.min(heightCells, maxHeight);
      const renderedWidthPixels = (height * this.cellPixelHeight * pixelWidth) / pixelHeight;
      return { width: Math.min(maxWidth, Math.max(1, Math.ceil(renderedWidthPixels / this.cellPixelWidth))), height };
    }

    return {
      width: Math.min(maxWidth, Math.max(1, Math.ceil(pixelWidth / this.cellPixelWidth))),
      height: Math.min(maxHeight, Math.max(1, Math.ceil(pixelHeight / this.cellPixelHeight))),
    };
  }

  private kittyVirtualPlacementKey(imageId: number, placementId: number | null): string {
    return imageId + ':' + (placementId ?? 0);
  }
  private parseKittyUint(value: string | undefined): number | null {
    if (!value || !/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 0xffffffff ? parsed : null;
  }

  private parseNonNegativeInteger(value: string | undefined): number | null {
    if (value === undefined) return null;
    if (!/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed : null;
  }

  private parseKittyInt32(value: string | undefined): number | null {
    if (value === undefined || !/^-?\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= -0x80000000 && parsed <= 0x7fffffff ? parsed : null;
  }

  private sendKittyResponse(
    params: Map<string, string>,
    ok: boolean,
    message: string,
    resolvedImageId: number | null,
    force = false,
  ) {
    const quiet = Number.parseInt(params.get('q') ?? '0', 10);
    if (quiet === 2 || (ok && quiet === 1)) return;
    if (!force && resolvedImageId === null && !params.has('I') && !params.has('p')) return;

    const fields: string[] = [];
    if (resolvedImageId !== null) fields.push('i=' + resolvedImageId);
    const imageNumber = this.parseKittyUint(params.get('I'));
    if (imageNumber !== null) fields.push('I=' + imageNumber);
    const placementId = this.parseKittyUint(params.get('p'));
    if (placementId !== null) fields.push('p=' + placementId);
    const safeMessage = message.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 256);
    this.onResponse?.('\x1b_G' + fields.join(',') + ';' + safeMessage + '\x1b\\');
  }

  private handleKittyAnimationControl(params: Map<string, string>) {
    const identity = this.resolveKittyImageIdentity(params, false);
    if (!identity.ok || identity.imageId === null) {
      this.sendKittyResponse(params, false, identity.ok ? 'ENOENT:image not found' : identity.error, null, true);
      return;
    }
    const imageData = this.kittyImageData.get(identity.imageId);
    if (!imageData?.animation) {
      this.sendKittyResponse(params, false, 'ENOENT:animation not found', identity.imageId, true);
      return;
    }
    if (params.get('a') === 'c') {
      const composed = this.composeKittyAnimationFrames(identity.imageId, imageData.animation, params);
      this.sendKittyResponse(params, composed.ok, composed.ok ? 'OK' : composed.error, identity.imageId, true);
      if (composed.ok) this.applyCurrentKittyFrame(identity.imageId, imageData);
      return;
    }

    const animation = imageData.animation;
    const currentFrame = this.parseKittyUint(params.get('c'));
    if (params.has('c')) {
      if (currentFrame === null || currentFrame > animation.frames.length) {
        this.sendKittyResponse(params, false, 'EINVAL:invalid animation frame', identity.imageId, true);
        return;
      }
      animation.currentFrame = currentFrame - 1;
    }
    const gapFrame = this.parseKittyUint(params.get('r'));
    const gap = this.parseKittyInt32(params.get('z'));
    if (gap !== null) {
      const target = gapFrame ?? animation.currentFrame + 1;
      if (target < 1 || target > animation.frames.length) {
        this.sendKittyResponse(params, false, 'EINVAL:invalid animation frame', identity.imageId, true);
        return;
      }
      if (gap !== 0) animation.frames[target - 1].gap = gap;
    }

    const loops = this.parseKittyUint(params.get('v'));
    if (loops !== null) {
      animation.configuredLoops = loops === 1 ? Number.POSITIVE_INFINITY : loops - 1;
      animation.remainingLoops = animation.configuredLoops;
    }
    const state = this.parseKittyUint(params.get('s'));
    if (state !== null) {
      if (state < 1 || state > 3) {
        this.sendKittyResponse(params, false, 'EINVAL:invalid animation state', identity.imageId, true);
        return;
      }
      animation.running = state !== 1;
      animation.waitForFrames = state === 2;
      animation.lastFrameAt = Date.now();
      if (state === 1) animation.remainingLoops = animation.configuredLoops;
    }
    this.applyCurrentKittyFrame(identity.imageId, imageData);
    this.sendKittyResponse(params, true, 'OK', identity.imageId, true);
  }

  private addKittyAnimationFrame(params: Map<string, string>, imageId: number | null, frameData: KittyImageData) {
    if (imageId === null) {
      this.sendKittyResponse(params, false, 'EINVAL:animation frame requires an image id', null, true);
      return;
    }
    const imageData = this.kittyImageData.get(imageId);
    if (!imageData) {
      this.sendKittyResponse(params, false, 'ENOENT:image not found', imageId, true);
      return;
    }
    if (!imageData.animation) {
      imageData.animation = {
        frames: [{ data: this.kittyFrameData(imageData), gap: 0 }],
        currentFrame: 0,
        running: false,
        waitForFrames: false,
        configuredLoops: Number.POSITIVE_INFINITY,
        remainingLoops: Number.POSITIVE_INFINITY,
        lastFrameAt: Date.now(),
      };
    }

    const animation = imageData.animation;
    const targetFrame = this.parseKittyUint(params.get('r'));
    if (targetFrame !== null && targetFrame > animation.frames.length) {
      this.sendKittyResponse(params, false, 'EINVAL:frame to edit does not exist', imageId, true);
      return;
    }
    if (targetFrame === null && animation.frames.length >= MAX_ANIMATED_IMAGE_FRAMES) {
      this.sendKittyResponse(params, false, 'ENOSPC:animation frame limit exceeded', imageId, true);
      return;
    }
    const composed = this.createKittyAnimationFrame(animation, frameData, params, targetFrame);
    if (!composed.ok) {
      this.sendKittyResponse(params, false, composed.error, imageId, true);
      return;
    }
    if (
      !this.canRetainKittyAnimationFrameData(
        composed.data.data,
        imageId,
        animation,
        targetFrame === null ? null : targetFrame - 1,
      )
    ) {
      this.sendKittyResponse(params, false, 'ENOSPC:image storage limit exceeded', imageId, true);
      return;
    }

    const gapValue = this.parseKittyInt32(params.get('z'));
    const frame = { data: composed.data, gap: gapValue && gapValue !== 0 ? gapValue : 40 };
    if (targetFrame === null) {
      animation.frames.push(frame);
    } else {
      const oldGap = animation.frames[targetFrame - 1].gap;
      frame.gap = gapValue === null || gapValue === 0 ? oldGap : gapValue;
      animation.frames[targetFrame - 1] = frame;
    }
    if (animation.running && animation.waitForFrames && animation.currentFrame >= animation.frames.length - 2) {
      animation.lastFrameAt = Date.now();
    }
    if (targetFrame !== null && animation.currentFrame === targetFrame - 1) this.applyCurrentKittyFrame(imageId, imageData);
    this.sendKittyResponse(params, true, 'OK', imageId, true);
  }

  private decodeKittyRgbaFrame(imageData: KittyImageData): KittyRgbaImageData | null {
    if (imageData.kind === 'rgba') {
      return {
        kind: 'rgba',
        pixelWidth: imageData.pixelWidth,
        pixelHeight: imageData.pixelHeight,
        imageNumber: imageData.imageNumber,
        data: imageData.data,
      };
    }

    try {
      if (!this.isPngDecodeBounded(imageData.data, imageData.pixelWidth, imageData.pixelHeight)) return null;
      const decoded = decodePngBytes(imageData.data, { checkCrc: true });
      if (
        decoded.width !== imageData.pixelWidth ||
        decoded.height !== imageData.pixelHeight ||
        !this.isImageDimensionsAllowed(decoded.width, decoded.height)
      ) {
        return null;
      }
      const data = this.decodedPngToRgba(decoded);
      return data
        ? {
            kind: 'rgba',
            pixelWidth: decoded.width,
            pixelHeight: decoded.height,
            imageNumber: imageData.imageNumber,
            data,
          }
        : null;
    } catch {
      return null;
    }
  }

  private isPngDecodeBounded(data: Uint8Array, width: number, height: number): boolean {
    const dimensions = this.parsePngDimensions(data);
    if (
      data.length < 33 || data.length > MAX_IMAGE_DECODED_BYTES ||
      !dimensions || dimensions.width !== width || dimensions.height !== height ||
      !this.isImageDimensionsAllowed(width, height)
    ) return false;

    const depth = data[24];
    const colorType = data[25];
    const channels = colorType === 0 || colorType === 3 ? 1
      : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
    if (
      channels === 0 || (depth !== 1 && depth !== 2 && depth !== 4 && depth !== 8 && depth !== 16) ||
      (colorType === 3 ? depth === 16 : colorType !== 0 && depth < 8) ||
      data[26] !== 0 || data[27] !== 0 || data[28] > 1
    ) return false;

    const bitsPerPixel = channels * depth;
    let scanlineBytes = (Math.ceil(width * bitsPerPixel / 8) + 1) * height;
    if (data[28] === 1) {
      scanlineBytes = 0;
      // Adam7 passes contain independently padded rows and filter bytes.
      for (const [x, y, xStep, yStep] of PNG_ADAM7_PASSES) {
        const passWidth = Math.ceil((width - x) / xStep);
        const passHeight = Math.ceil((height - y) / yStep);
        if (passWidth > 0 && passHeight > 0) {
          scanlineBytes += (Math.ceil(passWidth * bitsPerPixel / 8) + 1) * passHeight;
        }
      }
    }

    // fast-png 8 has no inflate limits or injection hook. Preflight its compressed
    // streams without retaining output before allowing its allocating decoder.
    let imageBytes = 0;
    const imageDecoder = new Unzlib((chunk) => {
      imageBytes += chunk.length;
      if (imageBytes > scanlineBytes) throw ZLIB_OUTPUT_LIMIT_EXCEEDED;
    });
    let hasImageData = false;
    let imageDataEnded = false;
    let hasProfile = false;
    let paletteEntries = 0;
    let hasTransparency = false;
    for (let offset = 33; offset + 12 <= data.length;) {
      const length = this.readPngUint32(data, offset);
      const start = offset + 8;
      const end = start + length;
      if (end + 4 > data.length) return false;
      const type = this.readPngUint32(data, offset + 4);
      if (type !== 0x49444154 && hasImageData) imageDataEnded = true;
      switch (type) {
        case 0x49484452: // IHDR: a later header must not change the decode budget.
          return false;
        case 0x49444154: // IDAT: one zlib stream, even when split across chunks.
          if (imageDataEnded) return false;
          hasImageData = true;
          pushUnzlibChunks(imageDecoder, data.subarray(start, end), false, MAX_PNG_ZLIB_INPUT_CHUNK_BYTES);
          break;
        case 0x69434350: { // iCCP
          if (hasProfile || hasImageData) return false;
          hasProfile = true;
          let nameEnd = start;
          while (nameEnd < end && nameEnd - start <= 79 && data[nameEnd] !== 0) nameEnd++;
          if (nameEnd === start || nameEnd - start > 79 || nameEnd + 2 >= end || data[nameEnd + 1] !== 0) return false;
          let profileBytes = 0;
          const profileDecoder = new Unzlib((chunk) => {
            profileBytes += chunk.length;
            if (profileBytes > MAX_IMAGE_DECODED_BYTES) throw ZLIB_OUTPUT_LIMIT_EXCEEDED;
          });
          pushUnzlibChunks(profileDecoder, data.subarray(nameEnd + 2, end), true, MAX_PNG_ZLIB_INPUT_CHUNK_BYTES);
          break;
        }
        case 0x504c5445: // PLTE
          if (paletteEntries || hasTransparency || hasImageData || colorType === 0 || colorType === 4 ||
              length === 0 || length > 768 || length % 3 !== 0 ||
              (colorType === 3 && length / 3 > 2 ** depth)) return false;
          paletteEntries = length / 3;
          break;
        case 0x74524e53: // tRNS: one alpha value per palette entry, not extra channels.
          if (hasTransparency || hasImageData ||
              (colorType === 0 ? length !== 2 : colorType === 2 ? length !== 6 :
                colorType === 3 ? paletteEntries === 0 || length === 0 || length > paletteEntries : true)) return false;
          hasTransparency = true;
          break;
        case 0x70485973: // pHYs has a fixed-size upstream reader.
          if (length !== 9) return false;
          break;
        case 0x49454e44: // IEND
          if (length !== 0 || !hasImageData) return false;
          imageDecoder.push(new Uint8Array(0), true);
          return imageBytes === scanlineBytes;
      }
      offset = end + 4;
    }
    return false;
  }

  private decodedPngToRgba(decoded: DecodedPng): Uint8ClampedArray | null {
    const pixelCount = decoded.width * decoded.height;
    let source: Uint8Array | Uint8ClampedArray | Uint16Array = decoded.data;
    let channels = decoded.channels;
    let depth = decoded.depth;
    let transparentGray = decoded.transparency?.[0];

    if (decoded.palette) {
      source = convertIndexedToRgb(decoded);
      channels = decoded.palette[0]?.length ?? 0;
      depth = 8;
    } else if (depth < 8) {
      if (channels !== 1 || !(source instanceof Uint8Array || source instanceof Uint8ClampedArray)) return null;
      const unpacked = new Uint8Array(pixelCount);
      const rowBytes = Math.ceil((decoded.width * depth) / 8);
      const mask = (1 << depth) - 1;
      if (transparentGray !== undefined) {
        transparentGray = Math.round((transparentGray * 255) / mask);
      }
      for (let y = 0; y < decoded.height; y++) {
        for (let x = 0; x < decoded.width; x++) {
          const bitOffset = x * depth;
          const byte = source[y * rowBytes + Math.floor(bitOffset / 8)];
          const shift = 8 - depth - (bitOffset % 8);
          unpacked[y * decoded.width + x] = Math.round((((byte >> shift) & mask) * 255) / mask);
        }
      }
      source = unpacked;
      depth = 8;
    }

    if (channels < 1 || channels > 4 || source.length !== pixelCount * channels) return null;
    const rgba = new Uint8ClampedArray(pixelCount * 4);
    const transparent = decoded.transparency;
    const toByte = (value: number) => depth === 16 ? Math.round(value / 257) : value;
    for (let pixel = 0; pixel < pixelCount; pixel++) {
      const src = pixel * channels;
      const dst = pixel * 4;
      if (channels === 1 || channels === 2) {
        const grayValue = source[src];
        const gray = toByte(grayValue);
        rgba[dst] = gray;
        rgba[dst + 1] = gray;
        rgba[dst + 2] = gray;
        rgba[dst + 3] = channels === 2
          ? toByte(source[src + 1])
          : transparentGray === grayValue ? 0 : 255;
      } else {
        const redValue = source[src];
        const greenValue = source[src + 1];
        const blueValue = source[src + 2];
        rgba[dst] = toByte(redValue);
        rgba[dst + 1] = toByte(greenValue);
        rgba[dst + 2] = toByte(blueValue);
        rgba[dst + 3] = channels === 4
          ? toByte(source[src + 3])
          : transparent &&
              transparent[0] === redValue &&
              transparent[1] === greenValue &&
              transparent[2] === blueValue
            ? 0
            : 255;
      }
    }
    return rgba;
  }
  private createKittyAnimationFrame(
    animation: KittyAnimationState,
    frameData: KittyImageData,
    params: Map<string, string>,
    targetFrame: number | null,
  ): { ok: true; data: KittyImageData } | { ok: false; error: string } {
    const root = animation.frames[0].data;
    const destX = this.parseNonNegativeInteger(params.get('x')) ?? 0;
    const destY = this.parseNonNegativeInteger(params.get('y')) ?? 0;
    const fullFrame = destX === 0 && destY === 0 &&
      frameData.pixelWidth === root.pixelWidth && frameData.pixelHeight === root.pixelHeight;
    if (fullFrame && targetFrame === null) return { ok: true, data: this.kittyFrameData(frameData) };

    const frameRgba = this.decodeKittyRgbaFrame(frameData);
    if (!frameRgba) return { ok: false, error: 'EINVAL:invalid PNG animation frame' };

    let base: KittyRgbaImageData;
    if (targetFrame !== null) {
      const target = animation.frames[targetFrame - 1]?.data;
      const targetRgba = target ? this.decodeKittyRgbaFrame(target) : null;
      if (!targetRgba) return { ok: false, error: 'EINVAL:animation frame cannot be decoded' };
      base = { ...targetRgba, data: new Uint8ClampedArray(targetRgba.data), animation: undefined };
    } else {
      const baseFrame = this.parseKittyUint(params.get('c'));
      if (baseFrame !== null) {
        const source = animation.frames[baseFrame - 1]?.data;
        const sourceRgba = source ? this.decodeKittyRgbaFrame(source) : null;
        if (!sourceRgba) return { ok: false, error: 'EINVAL:base frame not found' };
        base = { ...sourceRgba, data: new Uint8ClampedArray(sourceRgba.data), animation: undefined };
      } else {
        base = {
          kind: 'rgba',
          pixelWidth: root.pixelWidth,
          pixelHeight: root.pixelHeight,
          imageNumber: root.imageNumber,
          data: new Uint8ClampedArray(root.pixelWidth * root.pixelHeight * 4),
        };
        const background = this.parseNonNegativeInteger(params.get('Y'));
        if (background !== null) {
          const red = (background >>> 24) & 0xff;
          const green = (background >>> 16) & 0xff;
          const blue = (background >>> 8) & 0xff;
          const alpha = background & 0xff;
          for (let offset = 0; offset < base.data.length; offset += 4) {
            base.data.set([red, green, blue, alpha], offset);
          }
        }
      }
    }
    this.compositeRgba(
      base.data,
      base.pixelWidth,
      base.pixelHeight,
      frameRgba.data,
      frameRgba.pixelWidth,
      frameRgba.pixelHeight,
      destX,
      destY,
      params.get('X') === '1',
    );
    return { ok: true, data: base };
  }

  private composeKittyAnimationFrames(
    imageId: number,
    animation: KittyAnimationState,
    params: Map<string, string>,
  ): { ok: true } | { ok: false; error: string } {
    const sourceFrame = this.parseKittyUint(params.get('r'));
    const destinationFrame = this.parseKittyUint(params.get('c'));
    if (sourceFrame === null || destinationFrame === null) return { ok: false, error: 'EINVAL:source and destination frames are required' };
    const sourceData = animation.frames[sourceFrame - 1]?.data;
    const destinationData = animation.frames[destinationFrame - 1]?.data;
    if (!sourceData || !destinationData) return { ok: false, error: 'ENOENT:animation frame not found' };
    const source = this.decodeKittyRgbaFrame(sourceData);
    const destination = this.decodeKittyRgbaFrame(destinationData);
    if (!source || !destination) return { ok: false, error: 'EINVAL:animation frame cannot be decoded' };

    const sourceXValue = params.get('x');
    const sourceYValue = params.get('y');
    const destinationXValue = params.get('X');
    const destinationYValue = params.get('Y');
    const widthValue = params.get('w');
    const heightValue = params.get('h');
    const parsedSourceX = this.parseNonNegativeInteger(sourceXValue);
    const parsedSourceY = this.parseNonNegativeInteger(sourceYValue);
    const parsedDestinationX = this.parseNonNegativeInteger(destinationXValue);
    const parsedDestinationY = this.parseNonNegativeInteger(destinationYValue);
    const sourceX = parsedSourceX ?? 0;
    const sourceY = parsedSourceY ?? 0;
    const destinationX = parsedDestinationX ?? 0;
    const destinationY = parsedDestinationY ?? 0;
    const width = widthValue === undefined ? source.pixelWidth : this.parseKittyUint(widthValue);
    const height = heightValue === undefined ? source.pixelHeight : this.parseKittyUint(heightValue);
    if (
      (sourceXValue !== undefined && parsedSourceX === null) ||
      (sourceYValue !== undefined && parsedSourceY === null) ||
      (destinationXValue !== undefined && parsedDestinationX === null) ||
      (destinationYValue !== undefined && parsedDestinationY === null) ||
      width === null ||
      height === null ||
      sourceX + width > source.pixelWidth ||
      sourceY + height > source.pixelHeight ||
      destinationX + width > destination.pixelWidth ||
      destinationY + height > destination.pixelHeight
    ) {
      return { ok: false, error: 'EINVAL:invalid composition rectangle' };
    }
    if (
      sourceFrame === destinationFrame &&
      Math.max(sourceX, destinationX) < Math.min(sourceX + width, destinationX + width) &&
      Math.max(sourceY, destinationY) < Math.min(sourceY + height, destinationY + height)
    ) {
      return { ok: false, error: 'EINVAL:overlapping composition rectangles' };
    }

    const cropped = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const start = ((sourceY + row) * source.pixelWidth + sourceX) * 4;
      cropped.set(source.data.subarray(start, start + width * 4), row * width * 4);
    }
    const nextDestination = new Uint8ClampedArray(destination.data);
    this.compositeRgba(
      nextDestination,
      destination.pixelWidth,
      destination.pixelHeight,
      cropped,
      width,
      height,
      destinationX,
      destinationY,
      params.get('C') === '1',
    );
    if (!this.canRetainKittyAnimationFrameData(nextDestination, imageId, animation, destinationFrame - 1)) {
      return { ok: false, error: 'ENOSPC:image storage limit exceeded' };
    }
    animation.frames[destinationFrame - 1] = {
      ...animation.frames[destinationFrame - 1],
      data: { ...destination, data: nextDestination, animation: undefined },
    };
    return { ok: true };
  }

  private compositeRgba(
    destination: Uint8ClampedArray,
    destinationWidth: number,
    destinationHeight: number,
    source: Uint8ClampedArray,
    sourceWidth: number,
    sourceHeight: number,
    destinationX: number,
    destinationY: number,
    overwrite: boolean,
  ) {
    const copyWidth = Math.max(0, Math.min(sourceWidth, destinationWidth - destinationX));
    const copyHeight = Math.max(0, Math.min(sourceHeight, destinationHeight - destinationY));
    for (let y = 0; y < copyHeight; y++) {
      for (let x = 0; x < copyWidth; x++) {
        const src = (y * sourceWidth + x) * 4;
        const dst = ((destinationY + y) * destinationWidth + destinationX + x) * 4;
        if (overwrite || source[src + 3] === 0xff) {
          destination.set(source.subarray(src, src + 4), dst);
          continue;
        }
        const sourceAlpha = source[src + 3] / 255;
        const destinationAlpha = destination[dst + 3] / 255;
        const outputAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
        if (outputAlpha === 0) {
          destination.fill(0, dst, dst + 4);
          continue;
        }
        for (let channel = 0; channel < 3; channel++) {
          destination[dst + channel] = Math.round(
            (source[src + channel] * sourceAlpha + destination[dst + channel] * destinationAlpha * (1 - sourceAlpha)) /
              outputAlpha,
          );
        }
        destination[dst + 3] = Math.round(outputAlpha * 255);
      }
    }
  }

  private kittyFrameData(data: KittyImageData): KittyImageData {
    return data.kind === 'png'
      ? { kind: 'png', pixelWidth: data.pixelWidth, pixelHeight: data.pixelHeight, imageNumber: data.imageNumber, mimeType: data.mimeType, data: data.data }
      : { kind: 'rgba', pixelWidth: data.pixelWidth, pixelHeight: data.pixelHeight, imageNumber: data.imageNumber, data: data.data };
  }

  private applyCurrentKittyFrame(imageId: number, imageData: KittyImageData) {
    const animation = imageData.animation;
    if (!animation) return;
    const animationFrame = animation.frames[animation.currentFrame];
    if (!animationFrame || animationFrame.gap < 0) return;
    const frame = animationFrame.data;
    const apply = (image: TerminalImage): TerminalImage => {
      if (image.protocol !== 'kitty' || image.imageId !== imageId) return image;
      const common = {
        id: image.id,
        protocol: image.protocol,
        dataId: this.kittyImageCacheId(frame),
        imageId: image.imageId,
        imageNumber: image.imageNumber,
        placementId: image.placementId,
        row: image.row,
        col: image.col,
        widthCells: image.widthCells,
        heightCells: image.heightCells,
        pixelWidth: frame.pixelWidth,
        pixelHeight: frame.pixelHeight,
        sourceX: image.sourceX,
        sourceY: image.sourceY,
        sourceWidth: image.sourceWidth,
        sourceHeight: image.sourceHeight,
        offsetX: image.offsetX,
        offsetY: image.offsetY,
        zIndex: image.zIndex,
      };
      return frame.kind === 'png'
        ? { ...common, kind: 'png', mimeType: frame.mimeType, data: frame.data }
        : { ...common, kind: 'rgba', data: frame.data };
    };
    this.images = this.images.map(apply);
    this.mainScreenImages = this.mainScreenImages.map(apply);
    this.markAllRowsDirty();
  }

  advanceKittyAnimations(visibleImageIds: ReadonlySet<number>, now = Date.now()): boolean {
    let changed = false;
    for (const [imageId, imageData] of this.kittyImageData) {
      if (!visibleImageIds.has(imageId)) continue;
      const animation = imageData.animation;
      if (!animation?.running || animation.frames.length < 2) continue;
      let imageChanged = false;
      let guard = animation.frames.length;
      while (guard-- > 0) {
        const frame = animation.frames[animation.currentFrame];
        const gap = Math.max(0, frame.gap);
        if (gap > 0 && now - animation.lastFrameAt < gap) break;
        if (animation.currentFrame + 1 < animation.frames.length) {
          animation.currentFrame++;
        } else if (animation.waitForFrames) {
          animation.lastFrameAt = now;
          break;
        } else {
          if (Number.isFinite(animation.remainingLoops)) {
            if (animation.remainingLoops <= 0) {
              animation.running = false;
              break;
            }
            animation.remainingLoops--;
          }
          animation.currentFrame = 0;
        }
        animation.lastFrameAt += gap;
        imageChanged = true;
      }
      const currentFrame = animation.frames[animation.currentFrame];
      if (guard < 0 && currentFrame?.gap < 0) animation.running = false;
      if (imageChanged && currentFrame?.gap >= 0) {
        changed = true;
        this.applyCurrentKittyFrame(imageId, imageData);
      }
    }
    return changed;
  }

  getKittyAnimationDelay(visibleImageIds: ReadonlySet<number>, now = Date.now()): number | null {
    let delay: number | null = null;
    for (const [imageId, imageData] of this.kittyImageData) {
      if (!visibleImageIds.has(imageId)) continue;
      const animation = imageData.animation;
      if (!animation?.running || animation.frames.length < 2) continue;
      if (animation.waitForFrames && animation.currentFrame === animation.frames.length - 1) continue;
      const frame = animation.frames[animation.currentFrame];
      const gap = Math.max(0, frame.gap);
      const remaining = gap === 0 ? 0 : Math.max(0, gap - (now - animation.lastFrameAt));
      delay = delay === null ? remaining : Math.min(delay, remaining);
    }
    return delay;
  }
  private deleteKittyAnimationFrames(imageId: number | null, params: Map<string, string>) {
    if (imageId === null) {
      this.sendKittyResponse(params, false, 'EINVAL:image id required', null, true);
      return;
    }
    const imageData = this.kittyImageData.get(imageId);
    if (!imageData?.animation) {
      this.sendKittyResponse(params, false, 'ENOENT:animation not found', imageId, true);
      return;
    }
    imageData.animation.currentFrame = 0;
    this.applyCurrentKittyFrame(imageId, imageData);
    imageData.animation = undefined;
    this.sendKittyResponse(params, true, 'OK', imageId, true);
  }

  private parsePositiveInteger(value: string | undefined): number | null {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  private parsePngDimensions(data: Uint8Array): { width: number; height: number } | null {
    if (data.length < 24) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
      if (data[i] !== PNG_SIGNATURE[i]) return null;
    }
    if (this.readPngUint32(data, 8) !== 13) return null;
    if (data[12] !== 0x49 || data[13] !== 0x48 || data[14] !== 0x44 || data[15] !== 0x52) return null;

    const width = this.readPngUint32(data, 16);
    const height = this.readPngUint32(data, 20);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  }

  private readPngUint32(data: Uint8Array, offset: number): number {
    return (
      data[offset] * 0x1000000 +
      (data[offset + 1] << 16) +
      (data[offset + 2] << 8) +
      data[offset + 3]
    );
  }

  private isImageDimensionsAllowed(width: number, height: number): boolean {
    return (
      Number.isSafeInteger(width) &&
      Number.isSafeInteger(height) &&
      width > 0 &&
      height > 0 &&
      width <= MAX_IMAGE_PIXEL_DIMENSION &&
      height <= MAX_IMAGE_PIXEL_DIMENSION &&
      width * height <= MAX_IMAGE_PIXELS
    );
  }

  private canRetainImageData(
    data: Uint8Array | Uint8ClampedArray,
    replacingImageId: number | null = null,
  ): boolean {
    const seen = new Set<Uint8Array | Uint8ClampedArray>();
    let totalBytes = 0;
    const track = (candidate: Uint8Array | Uint8ClampedArray) => {
      if (seen.has(candidate)) return;
      seen.add(candidate);
      totalBytes += candidate.byteLength;
    };

    for (const image of this.images) {
      if (replacingImageId === null || image.protocol !== 'kitty' || image.imageId !== replacingImageId) {
        track(image.data);
      }
    }
    for (const image of this.mainScreenImages) {
      if (replacingImageId === null || image.protocol !== 'kitty' || image.imageId !== replacingImageId) {
        track(image.data);
      }
    }
    for (const [imageId, imageData] of this.kittyImageData) {
      if (imageId === replacingImageId) continue;
      track(imageData.data);
      for (const frame of imageData.animation?.frames ?? []) track(frame.data.data);
    }
    return seen.has(data) || totalBytes + data.byteLength <= MAX_TOTAL_IMAGE_DATA_BYTES;
  }

  private canRetainKittyAnimationFrameData(
    data: Uint8Array | Uint8ClampedArray,
    imageId: number,
    animation: KittyAnimationState,
    replacingFrameIndex: number | null,
  ): boolean {
    if (replacingFrameIndex === null) return this.canRetainImageData(data);
    const replacingCurrentFrame = animation.currentFrame === replacingFrameIndex;
    const seen = new Set<Uint8Array | Uint8ClampedArray>();
    let totalBytes = 0;
    const track = (candidate: Uint8Array | Uint8ClampedArray) => {
      if (seen.has(candidate)) return;
      seen.add(candidate);
      totalBytes += candidate.byteLength;
    };

    for (const image of this.images) {
      if (!(replacingCurrentFrame && image.protocol === 'kitty' && image.imageId === imageId)) {
        track(image.data);
      }
    }
    for (const image of this.mainScreenImages) {
      if (!(replacingCurrentFrame && image.protocol === 'kitty' && image.imageId === imageId)) {
        track(image.data);
      }
    }
    for (const [candidateImageId, imageData] of this.kittyImageData) {
      track(imageData.data);
      imageData.animation?.frames.forEach((frame, frameIndex) => {
        if (candidateImageId !== imageId || frameIndex !== replacingFrameIndex) track(frame.data.data);
      });
    }
    return seen.has(data) || totalBytes + data.byteLength <= MAX_TOTAL_IMAGE_DATA_BYTES;
  }

  private encodedImageLength(chunks: string[]): number | null {
    if (chunks.length === 0 || chunks.length > MAX_IMAGE_CHUNKS) return null;

    let totalLength = 0;
    for (const chunk of chunks) {
      totalLength += chunk.length;
      if (totalLength > MAX_IMAGE_BASE64_CHARS) return null;
    }
    return totalLength;
  }

  private decodeConcatenatedBase64Bytes(chunks: string[]): Uint8Array | null {
    if (this.encodedImageLength(chunks) === null) return null;

    try {
      const bytes = this.decodeBase64Chunk(chunks.length === 1 ? chunks[0] : chunks.join(''));
      return bytes.length <= MAX_IMAGE_DECODED_BYTES ? bytes : null;
    } catch {
      return null;
    }
  }

  private decodeIndependentBase64Bytes(chunks: string[]): Uint8Array | null {
    const encodedLength = this.encodedImageLength(chunks);
    if (encodedLength === null) return null;

    const finalChunk = chunks.at(-1)!;
    const padding = finalChunk.endsWith('==') ? 2 : finalChunk.endsWith('=') ? 1 : 0;
    const decodedLength = Math.floor(encodedLength / 4) * 3 - padding;
    if (decodedLength > MAX_IMAGE_DECODED_BYTES) return null;

    try {
      const bytes = new Uint8Array(decodedLength);
      let offset = 0;
      for (const chunk of chunks) {
        const binary = atob(chunk);
        if (offset + binary.length > bytes.length) return null;
        for (let index = 0; index < binary.length; index += 1) {
          bytes[offset + index] = binary.charCodeAt(index);
        }
        offset += binary.length;
      }
      return offset === bytes.length ? bytes : null;
    } catch {
      return null;
    }
  }

  private decodeBase64Chunk(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  private advanceCursorRows(count: number) {
    this.cursorX = 0;
    const rowsToAdvance = Math.min(count, this.rows);
    for (let i = 0; i < rowsToAdvance; i++) this.lineFeed();
  }

  private advanceCursorAfterKittyPlacement(originCol: number, widthCells: number, heightCells: number) {
    const targetCol = Math.min(this.cols - 1, Math.max(0, originCol + widthCells));
    this.advanceCursorRows(heightCells);
    this.cursorX = targetCol;
  }

  private boundedCsiCount(value: number | undefined, limit: number): number {
    if (limit <= 0) return 0;
    return Math.min(value || 1, limit);
  }

  private hasTooManyControlFields(value: string, separator: string): boolean {
    let fieldCount = 1;
    for (let index = 0; index < value.length; index++) {
      if (value[index] !== separator) continue;
      fieldCount++;
      if (fieldCount > MAX_CONTROL_FIELDS) return true;
    }
    return false;
  }

  private parseSgrParameters(rawParams: string): number[] | null {
    const fields = (rawParams.length > 0 ? rawParams : '0').split(';');
    const params: number[] = [];
    const parse = (value: string | undefined) => {
      const parsed = Number.parseInt(value ?? '', 10);
      if (!Number.isFinite(parsed) || parsed < 0) return 0;
      return Math.min(parsed, MAX_CSI_PARAMETER);
    };

    for (const field of fields) {
      if (!field.includes(':')) {
        params.push(parse(field));
      } else {
        const components = field.split(':');
        const primary = parse(components[0]);
        params.push(primary);
        if (primary === 38 || primary === 48 || primary === 58) {
          const mode = parse(components[1]);
          if (mode === 5 && components[2] !== undefined) {
            params.push(5, parse(components[2]));
          } else if (mode === 2) {
            const colorOffset = components.length >= 6 ? 3 : 2;
            if (components[colorOffset + 2] !== undefined) {
              params.push(
                2,
                parse(components[colorOffset]),
                parse(components[colorOffset + 1]),
                parse(components[colorOffset + 2]),
              );
            }
          }
        }
      }
      if (params.length > MAX_CONTROL_FIELDS) return null;
    }
    return params;
  }
  private handleCSI(seq: string) {
    const command = seq[seq.length - 1];
    const rawParams = seq.slice(0, -1);
    if (command === 'u' && this.handleKittyKeyboardProtocol(rawParams)) return;
    const isPrivateMode = rawParams.startsWith('?');
    const isSecondaryDeviceAttributes = rawParams.startsWith('>');
    const normalizedParams = isPrivateMode || isSecondaryDeviceAttributes ? rawParams.slice(1) : rawParams;
    if (command === 'm') {
      const sgrParams = this.parseSgrParameters(normalizedParams);
      if (sgrParams) this.handleSGR(sgrParams);
      return;
    }
    const parameterFields = (normalizedParams.length > 0 ? normalizedParams : '0').split(';');
    if (parameterFields.length > MAX_CONTROL_FIELDS) return;
    const params = parameterFields.map((p) => {
      const parsed = Number.parseInt(p, 10);
      if (!Number.isFinite(parsed) || parsed < 0) return 0;
      return Math.min(parsed, MAX_CSI_PARAMETER);
    });

    switch (command) {
      case 'A': // Cursor up
        this.cursorY = Math.max(0, this.cursorY - (params[0] || 1));
        break;
      case 'B': // Cursor down
        this.cursorY = Math.min(this.rows - 1, this.cursorY + (params[0] || 1));
        break;
      case 'C': // Cursor forward
        this.cursorX = Math.min(this.cols - 1, this.cursorX + (params[0] || 1));
        break;
      case 'D': // Cursor back
        this.cursorX = Math.max(0, this.cursorX - (params[0] || 1));
        break;
      case 'E': // Cursor Next Line (CNL) — n행 아래 + 행 처음으로
        this.cursorY = Math.min(this.rows - 1, this.cursorY + (params[0] || 1));
        this.cursorX = 0;
        break;
      case 'F': // Cursor Previous Line (CPL) — n행 위 + 행 처음으로
        this.cursorY = Math.max(0, this.cursorY - (params[0] || 1));
        this.cursorX = 0;
        break;
      case 'G':
        this.cursorX = Math.min(this.cols - 1, Math.max(0, (params[0] || 1) - 1));
        break;
      case 'a': // HPR — 커서 오른쪽 상대이동 (CSI C와 동일)
        this.cursorX = Math.min(this.cols - 1, this.cursorX + (params[0] || 1));
        break;
      case 'e': // VPR — 커서 아래 상대이동 (CSI B와 동일)
        this.cursorY = Math.min(this.rows - 1, this.cursorY + (params[0] || 1));
        break;
      case 'I': { // CHT — 탭 앞으로 n번
        const count = this.boundedCsiCount(params[0], Math.ceil(this.cols / 8));
        this.cursorX = Math.min(this.cols - 1, (Math.floor(this.cursorX / 8) + count) * 8);
        break;
      }
      case 'Z': { // CBT — 탭 뒤로 n번
        const count = this.boundedCsiCount(params[0], Math.ceil(this.cols / 8));
        this.cursorX = Math.max(0, (Math.ceil(this.cursorX / 8) - count) * 8);
        break;
      }
      case 'd':
        this.cursorY = Math.min(this.rows - 1, Math.max(0, (params[0] || 1) - 1));
        break;
      case 'H': // Cursor position
      case 'f':
        this.cursorY = Math.min(this.rows - 1, Math.max(0, (params[0] || 1) - 1));
        this.cursorX = Math.min(this.cols - 1, Math.max(0, (params[1] || 1) - 1));
        break;
      case 'J': // Erase in display
        this.eraseInDisplay(params[0] || 0);
        break;
      case 'K': // Erase in line
        this.eraseInLine(params[0] || 0);
        break;
      case 'r':
        this.setScrollRegion(params[0], params[1]);
        break;
      case '@':
        this.insertChars(params[0] || 1);
        break;
      case 'P':
        this.deleteChars(params[0] || 1);
        break;
      case 'X':
        this.eraseChars(params[0] || 1);
        break;
      case 'L':
        this.insertLines(params[0] || 1);
        break;
      case 'M':
        this.deleteLines(params[0] || 1);
        break;
      case 'S':
        if (isPrivateMode) {
          // XTSMGRAPHICS. RedTerm does not expose Sixel geometry, so report
          // failure instead of treating the query as a scroll command.
          if (params[0] === 2 && params[1] === 1) {
            this.onResponse?.('\x1b[?2;3;0S');
          }
        } else {
          this.scrollRegionUp(params[0] || 1);
        }
        break;
      case 'T':
        this.scrollRegionDown(params[0] || 1);
        break;
      case 's': // Save cursor
        this.savedCursor = { x: this.cursorX, y: this.cursorY };
        break;
      case 'u': // Restore cursor
        this.cursorX = this.savedCursor.x;
        this.cursorY = this.savedCursor.y;
        break;
      case 'b': { // REP — 직전 출력 문자를 n번 반복
        const count = this.boundedCsiCount(params[0], MAX_CSI_REP_COUNT);
        const style = this.getInternedStyle(this.style);
        for (let i = 0; i < count; i++) {
          this.putChar(this.lastPrintedChar, style);
        }
        break;
      }
      case 'c':
        if (!isPrivateMode && !isSecondaryDeviceAttributes && (params[0] ?? 0) === 0) {
          this.onResponse?.('\x1b[?64;4c');
        }
        break;
      case 'n': // DSR (Device Status Report)
        if (params[0] === 6) {
          // CPR (Cursor Position Report): row;col (1-based)
          this.onResponse?.(`\x1b[${this.cursorY + 1};${this.cursorX + 1}R`);
        } else if (params[0] === 5) {
          // Status report: "OK"
          this.onResponse?.('\x1b[0n');
        }
        break;
      case 'h':
      case 'l':
        if (isPrivateMode) {
          this.handlePrivateMode(params, command === 'h');
        }
        break;
    }
  }
  private normalizeKittyKeyboardFlags(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value & KITTY_KEYBOARD_SUPPORTED_FLAGS
      : 0;
  }

  private currentKittyKeyboardStack(): number[] {
    return this.usingAlternateScreen
      ? this.kittyKeyboardAlternateStack
      : this.kittyKeyboardMainStack;
  }

  private setKittyKeyboardFlags(flags: number) {
    if (this.usingAlternateScreen) this.kittyKeyboardAlternateFlags = flags;
    else this.kittyKeyboardMainFlags = flags;
  }

  private parseKittyKeyboardParameter(value: string, fallback: number): number | null {
    if (value === '') return fallback;
    if (!/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? Math.min(parsed, MAX_CSI_PARAMETER) : null;
  }

  private handleKittyKeyboardProtocol(rawParams: string): boolean {
    const prefix = rawParams[0];
    if (prefix !== '?' && prefix !== '=' && prefix !== '>' && prefix !== '<') return false;

    const body = rawParams.slice(1);
    if (prefix === '?') {
      if (body === '') this.onResponse?.(`\x1b[?${this.getKittyKeyboardFlags()}u`);
      return true;
    }

    const fields = body.split(';');
    if (prefix === '=') {
      if (fields.length > 2) return true;
      const requested = this.parseKittyKeyboardParameter(fields[0], 0);
      const mode = this.parseKittyKeyboardParameter(fields[1] ?? '', 1);
      if (requested === null || mode === null || mode < 1 || mode > 3) return true;

      const flags = requested & KITTY_KEYBOARD_SUPPORTED_FLAGS;
      const current = this.getKittyKeyboardFlags();
      this.setKittyKeyboardFlags(
        mode === 1 ? flags : mode === 2 ? current | flags : current & ~flags,
      );
      return true;
    }

    if (fields.length > 1) return true;
    if (prefix === '>') {
      const requested = this.parseKittyKeyboardParameter(fields[0], 0);
      if (requested === null) return true;
      const stack = this.currentKittyKeyboardStack();
      if (stack.length === KITTY_KEYBOARD_STACK_LIMIT) stack.shift();
      stack.push(this.getKittyKeyboardFlags());
      this.setKittyKeyboardFlags(requested & KITTY_KEYBOARD_SUPPORTED_FLAGS);
      return true;
    }

    const count = this.parseKittyKeyboardParameter(fields[0], 1);
    if (count === null) return true;
    const stack = this.currentKittyKeyboardStack();
    if (count > 0 && count >= stack.length) {
      stack.length = 0;
      this.setKittyKeyboardFlags(0);
      return true;
    }


    let flags = this.getKittyKeyboardFlags();
    for (let index = 0; index < count; index++) flags = stack.pop()!;
    this.setKittyKeyboardFlags(flags);
    return true;
  }
  private handlePrivateMode(params: number[], enabled: boolean) {
    for (const mode of params) {
      if (mode === 1) {
        this.applicationCursorKeys = enabled;
      } else if (mode === 25) {
        this.cursorVisible = enabled;
      } else if (mode === 47 || mode === 1047 || mode === 1049) {
        if (enabled) {
          this.enterAlternateScreen();
        } else {
          this.exitAlternateScreen();
        }
      } else if (mode === 2004) {
        this.bracketedPasteMode = enabled;
      } else if (mode === 7) {
        this.autoWrapMode = enabled;
      } else if (mode === 2026) {
        const paint = this.synchronizedPaint;
        if (!enabled && paint?.full && paint.covered && paint.next === this.rows * this.cols) {
          presentUncoveredPane(this.buffer, paint.covered);
        }
        if (!enabled && paint?.fences && !paint.covered) presentFencedPaint(this.buffer, paint);
        const box = paint?.box;
        if (!enabled && box?.closing && box.nextCol === -1 && box.pending) {
          for (const { map, row, start, end } of box.pending) {
            for (let col = start; col < end; col++) {
              const cell = row[col];
              if (map.get(cell) === box.guard) map.delete(cell);
            }
          }
        }
        this.synchronizedPaint = enabled && !this.synchronizedOutput && this.usingAlternateScreen ? { next: 0, full: true } : undefined;
        this.synchronizedOutput = enabled;
      } else if (mode === 9 || mode === 1000 || mode === 1002 || mode === 1003) {
        if (enabled) {
          this.mouseMode = mode;
        } else if (this.mouseMode === mode) {
          this.mouseMode = 0;
        }
      } else if (mode === 1006) {
        this.sgrMouseEncoding = enabled;
      }
    }
  }

  private enterAlternateScreen() {
    if (this.usingAlternateScreen) return;

    this.mainScreenBuffer = this.cloneBuffer(this.buffer, true);
    this.mainScreenScrollback = this.cloneBuffer(this.scrollback, true);
    const originalRows = this.scrollback.concat(this.buffer);
    const savedRows = this.mainScreenScrollback.concat(this.mainScreenBuffer);
    for (let index = 0; index < originalRows.length; index++) {
      copyHardPathBoundaries(originalRows[index], savedRows[index], true);
      if (rowPathAncestry.has(originalRows[index]) || rowUrlAncestry.has(originalRows[index]) ||
        unknownPredecessorRows.has(originalRows[index])) {
        transferUnprovenSnapshotRow(originalRows[index], savedRows[index]);
      }
      if (isReflowTail(originalRows[index]) ||
        hasReflowOutgoingContent(originalRows[index]) ||
        hasReflowIncomingContent(originalRows[index]) ||
        (index > 0 && isReflowContinuation(originalRows[index - 1], originalRows[index])) ||
        (index + 1 < originalRows.length &&
          isReflowContinuation(originalRows[index], originalRows[index + 1]))) {
        markUnprovenSnapshotRow(savedRows[index]);
      }
    }
    this.mainScreenCursor = { x: this.cursorX, y: this.cursorY };
    this.mainScreenScrollRegion = { top: this.scrollTop, bottom: this.scrollBottom };
    this.mainScreenImages = this.images;
    this.mainScreenKittyVirtualPlacements = this.kittyVirtualPlacements;
    this.mainScreenKittyRelativePlacements = this.kittyRelativePlacements;

    this.buffer = this.createBuffer();
    this.scrollback = [];
    this.images = [];
    this.kittyVirtualPlacements = new Map();
    this.kittyRelativePlacements = new Map();
    this.pendingKittyImage = null;
    this.pendingITerm2File = null;
    this.cursorX = 0;
    this.cursorY = 0;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.usingAlternateScreen = true;
    this.markFullBufferDirty();
    this.markAllRowsDirty();
  }

  private exitAlternateScreen() {
    if (!this.usingAlternateScreen) return;

    const preserveMainScreenLatestLines = this.isFullScreenRegion(
      this.mainScreenScrollRegion.top,
      this.mainScreenScrollRegion.bottom,
      this.rows,
    );
    const mainScreenBuffer =
      preserveMainScreenLatestLines &&
      this.mainScreenBuffer &&
      this.mainScreenBuffer.length > this.rows
        ? this.mainScreenBuffer.slice(0, this.mainScreenCursor.y + 1)
        : this.mainScreenBuffer;
    const savedRows = this.mainScreenScrollback.concat(mainScreenBuffer ?? []);
    const droppedSavedBottom = (this.mainScreenBuffer?.length ?? 0) -
      (mainScreenBuffer?.length ?? 0);
    const restoredMainScreen = this.restoreViewportState(
      mainScreenBuffer ?? undefined,
      this.mainScreenScrollback,
      this.mainScreenCursor.y,
      preserveMainScreenLatestLines,
    );
    this.buffer = this.mainScreenBuffer ? restoredMainScreen.buffer : this.createBuffer();
    this.scrollback = restoredMainScreen.scrollback;
    // Only cloned rows with lost ancestry, changed width, or a dropped
    // neighboring row are uncertain. Ordinary live one-line links survive.
    const visibleRows = this.scrollback.concat(this.buffer);
    for (let index = 0; index < visibleRows.length; index++) {
      const saved = savedRows[index + restoredMainScreen.removedTopRows];
      if (!saved) continue;
      copyHardPathBoundaries(saved, visibleRows[index], true);
      if (saved.length !== visibleRows[index].length) {
        markUnprovenSnapshotRow(visibleRows[index]);
      } else if (rowPathAncestry.has(saved) || rowUrlAncestry.has(saved) || unknownPredecessorRows.has(saved)) {
        transferUnprovenSnapshotRow(saved, visibleRows[index]);
      }
    }
    if (restoredMainScreen.removedTopRows > 0 && visibleRows.length) {
      markUnprovenSnapshotRow(visibleRows[0]);
    }
    const lastRetained = Math.min(visibleRows.length - 1,
      savedRows.length - 1 - restoredMainScreen.removedTopRows);
    if ((droppedSavedBottom > 0 ||
      savedRows.length > visibleRows.length + restoredMainScreen.removedTopRows) &&
      lastRetained >= 0) {
      markUnprovenSnapshotRow(visibleRows[lastRetained]);
    }
    this.cursorX = Math.min(this.cols - 1, Math.max(0, this.mainScreenCursor.x));
    this.cursorY = restoredMainScreen.cursorY;

    const restoredTop = Math.min(this.rows - 1, Math.max(0, this.mainScreenScrollRegion.top));
    const restoredBottom = Math.min(this.rows - 1, Math.max(0, this.mainScreenScrollRegion.bottom));
    if (restoredTop < restoredBottom) {
      this.scrollTop = restoredTop;
      this.scrollBottom = restoredBottom;
    } else {
      this.scrollTop = 0;
      this.scrollBottom = this.rows - 1;
    }

    this.normalizeTextSizingRows(this.scrollback.concat(this.buffer));
    this.imageCachePrunePending = true;
    this.mainScreenBuffer = null;
    this.mainScreenScrollback = [];
    this.images = this.mainScreenImages;
    this.kittyVirtualPlacements = this.mainScreenKittyVirtualPlacements;
    this.kittyRelativePlacements = this.mainScreenKittyRelativePlacements;
    // A shrunken scrollback limit may have dropped saved main-screen rows;
    // rebase only after the main-screen maps are back in place.
    if (restoredMainScreen.removedTopRows > 0) {
      this.rebaseImageRows(restoredMainScreen.removedTopRows);
    }
    this.mainScreenImages = [];
    this.mainScreenKittyVirtualPlacements = new Map();
    this.mainScreenKittyRelativePlacements = new Map();
    this.pendingKittyImage = null;
    this.pendingITerm2File = null;
    this.usingAlternateScreen = false;
    this.markFullBufferDirty();
    this.markAllRowsDirty();
  }

  // Only a forward synchronized sweep proves the old contents at untouched
  // positions. Start at an intact bottom edge; count a new body row only when
  // every column from its new left wall to its new right wall was printed.
  private trackBoxRepaint(row: Cell[], col: number, replacement: Cell) {
    const paint = this.synchronizedPaint!;
    const y = this.cursorY, position = y * this.cols + col;
    if (position < paint.next) { this.synchronizedPaint = undefined; return; }
    if (position !== paint.next) paint.full = false;
    if (paint.full) {
      const old = row[col];
      if (!paint.covered && old.char !== replacement.char && BOX_ROOF_LEFT.test(old.char) && !BOX_ROOF_LEFT.test(replacement.char)) {
        paint.covered = coveredPane(this.buffer, y, col);
      }
      const pane = paint.covered;
      if (pane && y > pane.top && y < pane.bottom && col >= pane.paneLeft && col < pane.paneRight &&
        (col < pane.left || col > pane.right) && !sameLinkInk(old, replacement)) {
        pane.blockedFrom[y - pane.top] = Math.min(pane.blockedFrom[y - pane.top], col);
      }
    }
    paint.next = position + 1;
    let box = paint.box;
    if (!box) {
      if (!BOX_FLOOR_LEFT.test(row[col].char) || !visiblePathDivider(replacement)) return;
      let right = col + 1;
      while (right < row.length && right - col <= PATH_EDGE_BUDGET && RULE_STROKE.test(row[right].char)) right++;
      if (right === col + 1 || right >= row.length || right - col >= PATH_EDGE_BUDGET ||
        !BOX_FLOOR_RIGHT.test(row[right].char) || !visiblePathDivider(this.buffer[y - 1]?.[col]) ||
        !visiblePathDivider(this.buffer[y - 1]?.[right]) || !provenFrameSpan(this.buffer, y, col, right + 1)) return;
      paint.box = box = { left: col, right, top: y, end: y, nextCol: col, closing: false, guard: { broken: true } };
    }
    if (box.nextCol === -1 || y < box.end || (y === box.end && col < box.left)) return;
    if (y !== box.end || col !== box.nextCol || replacement.style.hidden || replacement.hyperlink ||
      replacement.textSizing || replacement.imagePlaceholder) {
      this.synchronizedPaint = undefined;
      return;
    }
    const atWall = col === box.left || col === box.right;
    if (col === box.left && y !== box.top) {
      if (!literalPathSpace(row[col]) || !literalPathSpace(row[box.right]) ||
        !provenFrameSpan(this.buffer, y, col, box.right + 1)) { this.synchronizedPaint = undefined; return; }
      box.closing = BOX_FLOOR_LEFT.test(replacement.char);
      if (!box.closing && (y - box.top + 1) * (box.right - col + 1) > PATH_EDGE_BUDGET) {
        this.synchronizedPaint = undefined;
        return;
      }
    }
    const fits = box.closing
      ? (col === box.left ? BOX_FLOOR_LEFT : col === box.right ? BOX_FLOOR_RIGHT : RULE_STROKE).test(replacement.char)
      : visiblePathDivider(replacement) === atWall;
    if (!fits) { this.synchronizedPaint = undefined; return; }
    if (col === box.right && box.closing) box.nextCol = -1;
    else if (col === box.right) { box.end++; box.nextCol = box.left; }
    else box.nextCol++;
  }

  private guardPrintableReplacement(row: Cell[], col: number, replacement: Cell) {
    const old = row[col];
    if (this.synchronizedPaint) this.trackBoxRepaint(row, col, replacement);
    const paint = this.synchronizedPaint;
    if (paint && replacement.char === "`" && old.char !== "`") {
      (paint.newTicks ??= new WeakSet()).add(replacement);
      paint.ink ??= new WeakSet();
      rememberMovingFence(this.buffer, this.cursorY, col, replacement, paint);
    }
    if (replacement.char === "`") this.sawBacktick = true;
    if (this.inspectedPrintRow !== row || this.inspectedPrintNext !== col) {
      this.inspectedPrintRow = row;
      this.printRunStart = this.inspectedPathEnd = this.inspectedUrlEnd = col;
      this.inspectedBlankEnd = col;
      this.changedPathEnd = this.changedUrlEnd = col;
      this.repaintRun = null;
    }
    this.inspectedPrintNext = col + 1;
    if (this.sawBacktick && col >= this.inspectedBlankEnd && old.char === " " && !literalPathSpace(replacement)) {
      // New ink anywhere in the required blank tail invalidates the fence
      // layout. A linked space beyond a real delimiter leaves it intact.
      const addsInk = replacement.char !== " ";
      let next = row.length;
      // The bottom row could only be the closing fence. A fresh shell line
      // cannot be one; do not materialize scrollback for append-only logs.
      if (this.cursorY < this.rows - 1 || row.some(cell => cell.char === "`")) {
        const appendable = addsInk && literalPathSpace(old) && !replacement.style.hidden && !replacement.hyperlink &&
          !replacement.imagePlaceholder && !replacement.textSizing && !TERMINAL_URL_TOKEN_SEPARATOR.test(replacement.char);
        next = this.damageFencedRow(this.cursorY, col, col + 1, appendable ? "append" : addsInk ? "ink" : undefined);
      }
      this.inspectedBlankEnd = addsInk ? next : col + 1;
    }
    if (!literalPathSpace(old)) {
      // Moving the thumb along an intact track changes paint, not pane geometry.
      const sameRail = col === row.length - 1 && ((old.char === "▕" && replacement.char === "▐") ||
        (old.char === "▐" && replacement.char === "▕")) && !old.style.hidden && !replacement.style.hidden &&
        !old.hyperlink && !replacement.hyperlink && !old.textSizing && !replacement.textSizing &&
        !old.imagePlaceholder && !replacement.imagePlaceholder && hasScrollTrack(this.buffer, this.cursorY, col) &&
        isTerminalPathDividerColumn(this.buffer, this.cursorY, col);
      const changed = !sameRail && !sameLinkInk(old, replacement);
      const path = rowPathAncestry.get(row)?.get(old);
      const url = rowUrlAncestry.get(row)?.get(old) ?? (path === lostPathAncestry ? path : undefined);
      // A new run can erase an already-broken owner after its successor has
      // been repainted. Reinspect that edge once; a broken flag is not proof
      // that the current neighbours were members of the old claim.
      const inspectPath = col >= this.inspectedPathEnd || (changed && col >= this.changedPathEnd);
      const inspectUrl = col >= this.inspectedUrlEnd || (changed && col >= this.changedUrlEnd);
      if (inspectPath || inspectUrl) {
        const rows = this.scrollback.length ? this.getFullBuffer() : this.buffer;
        const y = this.scrollback.length + this.cursorY;
        const wall = isTerminalPathDividerColumn(rows, y, col);
        if (!wall || changed) {
          let start = col, end = col + 1;
          while (start > 0 && col - start <= PATH_EDGE_BUDGET && !isTerminalPathDividerColumn(rows, y, start - 1)) start--;
          while (end < row.length && end - col <= PATH_EDGE_BUDGET && !isTerminalPathDividerColumn(rows, y, end)) end++;
          const leftPane = wall ? { start, end: col } : null;
          const pane = { start: wall ? col + 1 : start, end };
          for (const table of renderedAncestryTables) {
            const plainUrl = table === rowUrlAncestry;
            if (!(plainUrl ? inspectUrl : inspectPath)) continue;
            const refreshing = plainUrl ? url : path;
            if (leftPane) guardPrintedPathPane(rows, y, leftPane, changed, this.printRunStart, col, table, refreshing, paint);
            const next = guardPrintedPathPane(rows, y, pane, changed, this.printRunStart, col, table, refreshing, paint);
            if (plainUrl) {
              this.inspectedUrlEnd = next;
              if (changed) this.changedUrlEnd = next;
            } else {
              this.inspectedPathEnd = next;
              if (changed) this.changedPathEnd = next;
            }
            if (refreshing && changed) refreshing.broken = true;
          }
        }
      }
      const fileGuard = path ?? rowPathAncestry.get(row)?.get(old);
      const urlGuard = url ?? rowUrlAncestry.get(row)?.get(old);
      if (fileGuard || urlGuard) {
        // A run of identical ink is still the old target. Give the run a
        // recovery exemption only if this run actually refreshes a broken edge.
        const run = this.repaintRun ??= new WeakSet();
        if (fileGuard?.broken) run.add(fileGuard);
        if (urlGuard?.broken) run.add(urlGuard);
      }
    }
    if (paint && this.sawBacktick && !sameLinkInk(old, replacement)) {
      const originals = paint.before ??= new Map();
      if (!originals.has(this.cursorY)) {
        const previous = row.slice();
        copyRenderedRowProvenance(row, previous, 0, row.length);
        if (reflowIncomingCells.has(row) && !hasCompleteReflowIncomingContent(row)) unknownPredecessorRows.add(previous);
        originals.set(this.cursorY, previous);
        if (paint.original) paint.original[this.cursorY] = previous;
      }
    }
    if (paint?.ink && replacement !== this.emptyCell) paint.ink.add(replacement);
    if (this.repaintRun && replacement !== this.emptyCell) cellRepaintRuns.set(replacement, this.repaintRun);
  }

  // A code block has at most 32 body rows, its fences, and two extra rows
  // witnessing a pane wall. Do not rebuild up to 50,000 history rows to
  // inspect an erase or a cursor-positioned write at the top of the screen.
  private damageFencedRow(y: number, from: number, to: number, geometry?: FenceGeometryChange) {
    if (!this.sawBacktick) return this.cols;
    const history = this.scrollback.length, reach = 35;
    if (!history || y >= reach) return markFencedRowDamage(this.buffer, y, from, to, geometry, this.synchronizedPaint);
    if (!this.fullBufferDirty) return markFencedRowDamage(this.fullBufferCache, history + y, from, to, geometry);
    const start = Math.max(-history, y - reach), end = Math.min(this.buffer.length, y + reach + 1);
    const window = this.fenceWindow ??= [];
    for (let i = start; i < end; i++) window.push(i < 0 ? this.scrollback[history + i] : this.buffer[i]);
    const next = markFencedRowDamage(window, y - start, from, to, geometry);
    window.length = 0;
    return next;
  }

  private preservePathRowBoundaries(rowIndex: number, from = 0, to = this.cols) {
    this.synchronizedPaint = undefined;
    const row = this.buffer[rowIndex];
    if (row[from]?.char === "") from = Math.max(0, from - 1);
    if (row[to]?.char === "") to = Math.min(this.cols, to + 1);
    this.damageFencedRow(rowIndex, from, to);
    let partial = from > 0 || to < this.cols;
    if (partial) {
      for (let col = from; col < to; col++) {
        if (row[col]?.textSizing) { partial = false; break; }
      }
    }
    if (partial) {
      let start = 0, bounded = false;
      for (let col = 0; col < this.cols; col++) {
        if (!isTerminalPathDividerColumn(this.buffer, rowIndex, col)) continue;
        this.preservePathPaneBoundary(rowIndex, start, col, from, to);
        start = col + 1;
        bounded = true;
      }
      if (bounded) {
        this.preservePathPaneBoundary(rowIndex, start, this.cols, from, to);
        return;
      }
    }
    markChangedContinuation(this.buffer[rowIndex - 1] ?? this.scrollback.at(-1), row);
    markChangedContinuation(row, this.buffer[rowIndex + 1]);
  }

  private preserveVerticalBoundary(below: number) {
    const before = this.buffer[below - 1] ?? this.scrollback.at(-1), after = this.buffer[below];
    if (!before || !after) return;
    markChangedContinuation(before, after);
    this.damageFencedRow(below - 1, 0, before.length, "cut");
  }

  private preservePathPaneBoundary(rowIndex: number, start: number, end: number, from: number, to: number) {
    if (to <= Math.max(0, start - 1) || from >= Math.min(this.cols, end + 1)) return;
    markChangedPathRange(this.buffer[rowIndex - 1] ?? this.scrollback.at(-1),
      this.buffer[rowIndex], start, end);
    markChangedPathRange(this.buffer[rowIndex], this.buffer[rowIndex + 1], start, end);
  }

  private insertChars(count: number) {
    const row = this.buffer[this.cursorY];
    const amount = this.boundedCsiCount(count, this.cols - this.cursorX);
    if (amount === 0) return;
    this.preservePathRowBoundaries(this.cursorY, this.cursorX);
    const targets = new Map<string, number>();
    for (let col = this.cursorX; col < this.cols; col++) {
      const sizing = row[col].textSizing;
      if (!sizing) continue;
      const originCol = col - sizing.col;
      const rightCol = originCol + sizing.scale * sizing.width - 1;
      if (sizing.scale > 1 || originCol < this.cursorX || rightCol >= this.cols - amount) {
        targets.set(String(originCol), col);
      }
    }
    for (const col of targets.values()) this.eraseTextSizingAt(this.cursorY, col);
    row.splice(this.cursorX, 0, ...Array.from({ length: amount }, () => this.createEmptyCell()));
    row.splice(this.cols);
    this.markRowDirty(this.cursorY, this.cursorX);
    this.kittyVirtualOriginsDirty = true;
  }

  private deleteChars(count: number) {
    const row = this.buffer[this.cursorY];
    const amount = this.boundedCsiCount(count, this.cols - this.cursorX);
    if (amount === 0) return;
    this.preservePathRowBoundaries(this.cursorY, this.cursorX);
    const targets = new Map<string, number>();
    for (let col = this.cursorX; col < this.cols; col++) {
      const sizing = row[col].textSizing;
      if (!sizing) continue;
      const originCol = col - sizing.col;
      if (sizing.scale > 1 || originCol < this.cursorX + amount) {
        targets.set(String(originCol), col);
      }
    }
    for (const col of targets.values()) this.eraseTextSizingAt(this.cursorY, col);
    row.splice(this.cursorX, amount);
    while (row.length < this.cols) row.push(this.createEmptyCell());
    this.markRowDirty(this.cursorY, this.cursorX);
    this.kittyVirtualOriginsDirty = true;
  }

  private eraseChars(count: number) {
    const row = this.buffer[this.cursorY];
    const amount = this.boundedCsiCount(count, this.cols - this.cursorX);
    this.preservePathRowBoundaries(this.cursorY, this.cursorX, this.cursorX + amount);
    this.eraseTextSizingIntersecting(
      this.cursorY,
      this.cursorY,
      this.cursorX,
      this.cursorX + amount - 1,
    );
    for (let x = this.cursorX; x < this.cursorX + amount; x++) row[x] = this.createEmptyCell();
    this.markRowDirty(this.cursorY, this.cursorX, this.cursorX + amount);
    this.kittyVirtualOriginsDirty = true;
  }

  private insertLines(count: number) {
    if (this.cursorY < this.scrollTop || this.cursorY > this.scrollBottom) return;

    const amount = Math.min(Math.max(1, count), this.scrollBottom - this.cursorY + 1);
    this.preserveVerticalBoundary(this.cursorY);
    this.preserveVerticalBoundary(this.scrollBottom + 1);
    this.preserveVerticalBoundary(this.scrollBottom - amount + 1);
    const splitTargets: number[] = [];
    for (let col = 0; col < this.cols; col++) {
      const sizing = this.buffer[this.cursorY][col].textSizing;
      if (sizing?.row && !splitTargets.includes(col - sizing.col)) splitTargets.push(col - sizing.col);
    }
    for (const col of splitTargets) this.eraseTextSizingAt(this.cursorY, col);
    this.eraseTextSizingIntersecting(
      this.scrollBottom - amount + 1,
      this.scrollBottom,
      0,
      this.cols - 1,
    );
    this.markFullBufferDirty();
    this.scrollImagesInRegion(this.cursorY, this.scrollBottom, amount);
    for (let i = 0; i < amount; i++) {
      this.buffer.splice(this.cursorY, 0, this.createEmptyRow());
      this.buffer.splice(this.scrollBottom + 1, 1);
    }
    this.markAllRowsDirty();
  }

  private deleteLines(count: number) {
    if (this.cursorY < this.scrollTop || this.cursorY > this.scrollBottom) return;

    const amount = Math.min(Math.max(1, count), this.scrollBottom - this.cursorY + 1);
    this.preserveVerticalBoundary(this.cursorY);
    this.preserveVerticalBoundary(this.cursorY + amount);
    this.preserveVerticalBoundary(this.scrollBottom + 1);
    this.eraseTextSizingCrossingRowBoundary(this.scrollBottom + 1);
    this.eraseTextSizingIntersecting(
      this.cursorY,
      this.cursorY + amount - 1,
      0,
      this.cols - 1,
    );
    this.markFullBufferDirty();
    this.scrollImagesInRegion(this.cursorY, this.scrollBottom, -amount);
    for (let i = 0; i < amount; i++) {
      this.buffer.splice(this.cursorY, 1);
      this.buffer.splice(this.scrollBottom, 0, this.createEmptyRow());
    }
    this.markAllRowsDirty();
  }

  private setScrollRegion(topParam?: number, bottomParam?: number) {
    const top = topParam && topParam > 0 ? topParam - 1 : 0;
    const bottom = bottomParam && bottomParam > 0 ? bottomParam - 1 : this.rows - 1;

    if (top < 0 || bottom >= this.rows || top >= bottom) {
      return;
    }

    this.scrollTop = top;
    this.scrollBottom = bottom;
    this.cursorX = 0;
    this.cursorY = 0;
  }

  private scrollRegionUp(count: number, trackScrollback = false) {
    const amount = this.boundedCsiCount(count, this.scrollBottom - this.scrollTop + 1);
    if (!trackScrollback) {
      this.preserveVerticalBoundary(this.scrollTop);
      this.preserveVerticalBoundary(this.scrollTop + amount);
      this.preserveVerticalBoundary(this.scrollBottom + 1);
    }
    if (!trackScrollback) {
      this.eraseTextSizingCrossingRowBoundary(this.scrollBottom + 1);
      this.eraseTextSizingIntersecting(
        this.scrollTop,
        this.scrollTop + amount - 1,
        0,
        this.cols - 1,
      );
    }

    this.markFullBufferDirty();
    if (!trackScrollback) this.scrollImagesInRegion(this.scrollTop, this.scrollBottom, -amount);
    let droppedScrollbackRows = 0;
    for (let i = 0; i < amount; i++) {
      const removedLine = this.buffer.splice(this.scrollTop, 1)[0];
      this.buffer.splice(this.scrollBottom, 0, this.createEmptyRow());

      if (trackScrollback && removedLine && !this.usingAlternateScreen) {
        this.scrollback.push(removedLine);
        if (this.scrollback.length > this.maxScrollback) {
          this.eraseTextSizingInAbsoluteRow(0);
          markIfLostPredecessor(this.scrollback[0], this.scrollback[1] ?? this.buffer[0]);
          if (this.maxScrollback === 0) unknownPredecessorRows.add(this.buffer[this.scrollBottom]);
          this.scrollback.shift();
          droppedScrollbackRows++;
        }
      }
    }
    if (droppedScrollbackRows > 0) {
      this.rebaseImageRows(droppedScrollbackRows);
    }
    this.markAllRowsDirty(); // scrollback 변경으로 전체 인덱스 무효화
  }

  private scrollImagesInRegion(top: number, bottom: number, delta: number) {
    if (delta === 0 || this.images.length === 0) return;
    const regionStart = this.scrollback.length + top;
    const regionEnd = this.scrollback.length + bottom + 1;
    const amount = Math.abs(delta);
    const sourceStart = delta < 0 ? regionStart + amount : regionStart;
    const sourceEnd = delta < 0 ? regionEnd : regionEnd - amount;
    const transformed: TerminalImage[] = [];

    for (const image of this.images) {
      const imageStart = image.row;
      const imageEnd = image.row + image.heightCells;
      if (imageStart < regionStart || imageEnd > regionEnd) {
        transformed.push(image);
        continue;
      }

      const survivingStart = Math.max(imageStart, sourceStart);
      const survivingEnd = Math.min(imageEnd, sourceEnd);
      if (survivingStart < survivingEnd) {
        transformed.push(this.sliceImageRows(image, survivingStart, survivingEnd, survivingStart + delta));
      }
    }
    const previousImages = this.images;
    this.images = transformed;
    if (transformed.length !== previousImages.length) this.imageCachePrunePending = true;
    this.deleteRelativeGroupsForRemovedPhysicalPlacements(previousImages, transformed);
  }

  private appendTerminalImage(image: TerminalImage) {
    const previousImages = this.images;
    const overflowCount = Math.max(0, previousImages.length + 1 - MAX_TERMINAL_IMAGES);
    this.images = previousImages.slice(overflowCount).concat(image);
    if (overflowCount > 0) {
      this.imageCachePrunePending = true;
      this.deleteRelativeGroupsForRemovedPhysicalPlacements(previousImages, this.images);
    }
  }
  private deleteRelativeGroupsForRemovedPhysicalPlacements(
    previousImages: TerminalImage[],
    nextImages: TerminalImage[],
  ) {
    const remainingKeys = new Set(nextImages
      .filter((image) => image.protocol === 'kitty' && image.imageId !== undefined)
      .map((image) => this.kittyVirtualPlacementKey(image.imageId!, image.placementId ?? null)));
    const removedKeys = previousImages
      .filter((image) => image.protocol === 'kitty' && image.imageId !== undefined)
      .map((image) => this.kittyVirtualPlacementKey(image.imageId!, image.placementId ?? null))
      .filter((key) => !remainingKeys.has(key));
    if (removedKeys.length === 0) return;

    const affectedImageIds = new Set<number>();
    this.deleteKittyRelativePlacementGroups(removedKeys, affectedImageIds);
    this.imageCachePrunePending = true;
    for (const imageId of affectedImageIds) {
      if (!this.hasKittyImageReference(imageId)) this.freeKittyImageData(imageId);
    }
  }

  private sliceImageRows(image: TerminalImage, start: number, end: number, destinationRow: number): TerminalImage {
    const destinationHeight = image.destinationPixelHeight ?? image.heightCells * this.cellPixelHeight;
    const startPixel = (start - image.row) * this.cellPixelHeight;
    const endPixel = (end - image.row) * this.cellPixelHeight;
    const clippedStart = Math.max(image.offsetY, startPixel);
    const clippedEnd = Math.min(image.offsetY + destinationHeight, endPixel);
    const clippedHeight = clippedEnd - clippedStart;
    const topFraction = (clippedStart - image.offsetY) / destinationHeight;
    const heightFraction = clippedHeight / destinationHeight;
    const offsetY = clippedStart - startPixel;
    return {
      ...image,
      id: this.nextImageId++,
      row: destinationRow,
      heightCells: Math.max(1, Math.ceil((offsetY + clippedHeight) / this.cellPixelHeight)),
      destinationPixelHeight: clippedHeight,
      sourceY: image.sourceY + image.sourceHeight * topFraction,
      sourceHeight: image.sourceHeight * heightFraction,
      offsetY,
    };
  }
  private recordKittyVirtualOrigin(
    placeholder: NonNullable<Cell['imagePlaceholder']>,
    row: number,
    col: number,
    placements = this.kittyVirtualPlacements,
  ) {
    const directKey = this.kittyVirtualPlacementKey(
      placeholder.imageId,
      placeholder.placementId ?? null,
    );
    let placement = placements.get(directKey);
    if (!placement && placeholder.placementId === undefined) {
      for (const candidate of placements.values()) {
        if (candidate.imageId !== placeholder.imageId) continue;
        placement = candidate;
        break;
      }
    }
    if (
      !placement ||
      placeholder.col >= placement.columns ||
      placeholder.row >= placement.rows
    ) return;
    placement.originRow =
      placement.originRow === undefined ? row : Math.min(placement.originRow, row);
    placement.originCol =
      placement.originCol === undefined ? col : Math.min(placement.originCol, col);
  }

  private refreshKittyVirtualOrigins() {
    const refresh = (placements: Map<string, KittyVirtualPlacement>, rows: Cell[][]) => {
      for (const placement of placements.values()) {
        placement.originRow = undefined;
        placement.originCol = undefined;
      }
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const row = rows[rowIndex];
        for (let col = 0; col < row.length; col++) {
          const placeholder = row[col].imagePlaceholder;
          if (!placeholder) continue;
          this.recordKittyVirtualOrigin(placeholder, rowIndex, col, placements);
        }
      }
    };

    if (this.kittyVirtualPlacements.size > 0) {
      refresh(this.kittyVirtualPlacements, this.scrollback.concat(this.buffer));
    }
    if (this.mainScreenBuffer && this.mainScreenKittyVirtualPlacements.size > 0) {
      refresh(
        this.mainScreenKittyVirtualPlacements,
        this.mainScreenScrollback.concat(this.mainScreenBuffer),
      );
    }
    this.kittyVirtualOriginsDirty = false;
  }

  private rebaseImageRows(droppedRows: number) {
    const previousImages = this.images;
    this.images = previousImages
      .map((image) => ({ ...image, row: image.row - droppedRows }))
      .filter((image) => image.row + image.heightCells > 0);
    if (this.images.length !== previousImages.length) this.imageCachePrunePending = true;
    for (const placement of this.kittyVirtualPlacements.values()) {
      if (placement.originRow !== undefined) placement.originRow -= droppedRows;
    }
    this.deleteRelativeGroupsForRemovedPhysicalPlacements(previousImages, this.images);
  }

  private scrollRegionDown(count: number) {
    const amount = this.boundedCsiCount(count, this.scrollBottom - this.scrollTop + 1);
    this.preserveVerticalBoundary(this.scrollTop);
    this.preserveVerticalBoundary(this.scrollBottom + 1);
    this.preserveVerticalBoundary(this.scrollBottom - amount + 1);
    this.eraseTextSizingCrossingRowBoundary(this.scrollTop);
    this.eraseTextSizingIntersecting(
      this.scrollBottom - amount + 1,
      this.scrollBottom,
      0,
      this.cols - 1,
    );

    this.markFullBufferDirty();
    this.scrollImagesInRegion(this.scrollTop, this.scrollBottom, amount);
    for (let i = 0; i < amount; i++) {
      this.buffer.splice(this.scrollBottom, 1);
      this.buffer.splice(this.scrollTop, 0, this.createEmptyRow());
    }
    this.markAllRowsDirty(); // 행 이동으로 전체 인덱스 무효화
  }

  private handleSGR(params: number[]) {
    if (params.length === 0) params = [0];

    let i = 0;
    while (i < params.length) {
      const p = params[i];

      if (p === 0) {
        this.style = { ...DEFAULT_STYLE };
      } else if (p === 1) {
        this.style.bold = true;
      } else if (p === 2) {
        this.style.dim = true;
      } else if (p === 3) {
        this.style.italic = true;
      } else if (p === 4) {
        this.style.underline = true;
      } else if (p === 5 || p === 6) {
        // Blink — 무시 (시각적으로 미구현이지만 파싱은 해야 함)
      } else if (p === 7) {
        this.style.inverse = true;
      } else if (p === 8) {
        this.style.hidden = true;
      } else if (p === 9) {
        this.style.strikethrough = true;
      } else if (p === 22) {
        this.style.bold = false;
        this.style.dim = false;
      } else if (p === 23) {
        this.style.italic = false;
      } else if (p === 24) {
        this.style.underline = false;
      } else if (p === 25) {
        // Blink off — 무시
      } else if (p === 27) {
        this.style.inverse = false;
      } else if (p === 28) {
        this.style.hidden = false;
      } else if (p === 29) {
        this.style.strikethrough = false;
      } else if (p >= 30 && p <= 37) {
        const index = p - 30;
        this.style.fg = this.paletteColors[index];
        this.style.ansiFgIndex = index;
        this.style.kittyForegroundId = index;
      } else if (p === 38) {
        if (params[i + 1] === 5 && params[i + 2] !== undefined) {
          const index = params[i + 2] & 0xff;
          this.style.fg = this.color256(index);
          this.style.ansiFgIndex = index;
          this.style.kittyForegroundId = params[i + 2] & 0xffffff;
          i += 2;
        } else if (params[i + 1] === 2 && params[i + 4] !== undefined) {
          this.style.fg = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
          this.style.ansiFgIndex = undefined;
          this.style.kittyForegroundId =
            ((params[i + 2] & 0xff) << 16) | ((params[i + 3] & 0xff) << 8) | (params[i + 4] & 0xff);
          i += 4;
        }
      } else if (p === 39) {
        this.style.fg = DEFAULT_STYLE.fg;
        this.style.ansiFgIndex = undefined;
        this.style.kittyForegroundId = undefined;
      } else if (p >= 40 && p <= 47) {
        const index = p - 40;
        this.style.bg = this.paletteColors[index];
        this.style.ansiBgIndex = index;
      } else if (p === 48) {
        if (params[i + 1] === 5 && params[i + 2] !== undefined) {
          const index = params[i + 2] & 0xff;
          this.style.bg = this.color256(index);
          this.style.ansiBgIndex = index;
          i += 2;
        } else if (params[i + 1] === 2 && params[i + 4] !== undefined) {
          this.style.bg = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
          this.style.ansiBgIndex = undefined;
          i += 4;
        }
      } else if (p === 49) {
        this.style.bg = DEFAULT_STYLE.bg;
        this.style.ansiBgIndex = undefined;
      } else if (p === 58) {
        if (params[i + 1] === 5 && params[i + 2] !== undefined) {
          this.style.kittyUnderlineId = params[i + 2] & 0xffffff;
          i += 2;
        } else if (params[i + 1] === 2 && params[i + 4] !== undefined) {
          this.style.kittyUnderlineId =
            ((params[i + 2] & 0xff) << 16) | ((params[i + 3] & 0xff) << 8) | (params[i + 4] & 0xff);
          i += 4;
        }
      } else if (p === 59) {
        this.style.kittyUnderlineId = undefined;
      } else if (p >= 90 && p <= 97) {
        const index = p - 90 + 8;
        this.style.fg = this.paletteColors[index];
        this.style.ansiFgIndex = index;
        this.style.kittyForegroundId = index;
      } else if (p >= 100 && p <= 107) {
        const index = p - 100 + 8;
        this.style.bg = this.paletteColors[index];
        this.style.ansiBgIndex = index;
      }

      i++;
    }
  }

  private color256(n: number): string {
    const index = Number.isFinite(n) ? Math.min(255, Math.max(0, Math.trunc(n))) : 0;
    return this.paletteColors[index];
  }


  private normalizeTextSizingRows(rows: Cell[][]) {
    const groups = new Map<string, Array<{ row: number; col: number }>>();
    for (let row = 0; row < rows.length; row++) {
      for (let col = 0; col < rows[row].length; col++) {
        const sizing = rows[row][col].textSizing;
        if (!sizing) continue;
        const validCoordinates =
          Number.isInteger(sizing.row) && Number.isInteger(sizing.col) &&
          sizing.row >= 0 && sizing.col >= 0;
        const key = validCoordinates
          ? (row - sizing.row) + ':' + (col - sizing.col)
          : 'invalid:' + row + ':' + col;
        const positions = groups.get(key) ?? [];
        positions.push({ row, col });
        groups.set(key, positions);
      }
    }

    for (const positions of groups.values()) {
      const first = positions[0];
      const sample = rows[first.row][first.col].textSizing!;
      const originRow = first.row - sample.row;
      const originCol = first.col - sample.col;
      const blockWidth = sample.scale * sample.width;
      const origin = rows[originRow]?.[originCol];
      const root = origin?.textSizing;
      const originTextBytes = origin && origin.char.length <= MAX_OSC_TEXT_BYTES
        ? OSC_TEXT_ENCODER.encode(origin.char).length
        : MAX_OSC_TEXT_BYTES + 1;
      let valid =
        Number.isInteger(sample.scale) && sample.scale >= 1 && sample.scale <= 7 &&
        Number.isInteger(sample.width) && sample.width >= 1 && sample.width <= 7 &&
        Number.isInteger(sample.numerator) && sample.numerator >= 0 && sample.numerator <= 15 &&
        Number.isInteger(sample.denominator) && sample.denominator >= 0 && sample.denominator <= 15 &&
        (sample.numerator === 0 && sample.denominator === 0 || sample.denominator > sample.numerator) &&
        Number.isInteger(sample.verticalAlign) && sample.verticalAlign >= 0 && sample.verticalAlign <= 2 &&
        Number.isInteger(sample.horizontalAlign) && sample.horizontalAlign >= 0 && sample.horizontalAlign <= 2 &&
        blockWidth <= this.cols && sample.scale <= this.rows &&
        originRow >= 0 && originCol >= 0 &&
        positions.length === blockWidth * sample.scale &&
        originTextBytes <= MAX_OSC_TEXT_BYTES &&
        root?.row === 0 && root.col === 0 &&
        (root.text?.length ?? MAX_OSC_TEXT_BYTES + 1) <= MAX_OSC_TEXT_BYTES &&
        root.text === origin.char;

      for (let row = 0; valid && row < sample.scale; row++) {
        for (let col = 0; col < blockWidth; col++) {
          const candidateCell = rows[originRow + row]?.[originCol + col];
          const candidate = candidateCell?.textSizing;
          if (
            !candidate || candidate.row !== row || candidate.col !== col ||
            candidate.scale !== sample.scale || candidate.width !== sample.width ||
            candidate.numerator !== sample.numerator || candidate.denominator !== sample.denominator ||
            candidate.verticalAlign !== sample.verticalAlign ||
            candidate.horizontalAlign !== sample.horizontalAlign ||
            (row === 0 && col === 0
              ? candidateCell.char !== origin?.char || candidate.text !== origin.char
              : candidateCell.char !== '' || candidate.text !== undefined)
          ) {
            valid = false;
            break;
          }
        }
      }
      if (valid && origin) {
        this.textSizingByteLengths.set(origin, originTextBytes);
      } else {
        for (const position of positions) {
          rows[position.row][position.col] = this.createEmptyCell();
        }
      }
    }
  }

  private eraseTextSizingIntersecting(
    startRow: number,
    endRow: number,
    startCol: number,
    endCol: number,
  ) {
    const targets = new Map<string, { row: number; col: number }>();
    for (let row = Math.max(0, startRow); row <= Math.min(this.rows - 1, endRow); row++) {
      for (let col = Math.max(0, startCol); col <= Math.min(this.cols - 1, endCol); col++) {
        const sizing = this.buffer[row][col].textSizing;
        if (!sizing) continue;
        const key = (row - sizing.row) + ':' + (col - sizing.col);
        if (!targets.has(key)) targets.set(key, { row, col });
      }
    }
    for (const target of targets.values()) this.eraseTextSizingAt(target.row, target.col);
  }

  private eraseTextSizingCrossingRowBoundary(boundaryRow: number) {
    if (boundaryRow <= 0 || boundaryRow >= this.rows) return;
    const row = this.buffer[boundaryRow];
    for (let col = 0; col < this.cols; col++) {
      const sizing = row[col].textSizing;
      if (sizing && sizing.row > 0) this.eraseTextSizingAt(boundaryRow, col);
    }
  }

  private getAbsoluteRow(absoluteRow: number): Cell[] | undefined {
    if (absoluteRow < 0) return undefined;
    return absoluteRow < this.scrollback.length
      ? this.scrollback[absoluteRow]
      : this.buffer[absoluteRow - this.scrollback.length];
  }

  private eraseTextSizingInAbsoluteRow(absoluteRow: number) {
    const row = this.getAbsoluteRow(absoluteRow);
    if (!row) return;
    for (let col = 0; col < row.length; col++) {
      if (row[col].textSizing) this.eraseTextSizingAbsoluteAt(absoluteRow, col);
    }
  }

  private eraseTextSizingAt(row: number, col: number) {
    this.eraseTextSizingAbsoluteAt(this.scrollback.length + row, col);
  }

  private eraseTextSizingAbsoluteAt(absoluteRow: number, col: number) {
    const sizing = this.getAbsoluteRow(absoluteRow)?.[col]?.textSizing;
    if (!sizing) return;
    const originRow = absoluteRow - sizing.row;
    const originCol = col - sizing.col;
    const blockWidth = sizing.scale * sizing.width;
    for (let y = 0; y < sizing.scale; y++) {
      const row = this.getAbsoluteRow(originRow + y);
      for (let x = 0; x < blockWidth; x++) {
        const candidate = row?.[originCol + x]?.textSizing;
        if (
          candidate && candidate.row === y && candidate.col === x &&
          candidate.scale === sizing.scale && candidate.width === sizing.width
        ) {
          row![originCol + x] = this.createEmptyCell();
          const bufferRow = originRow + y - this.scrollback.length;
          if (bufferRow >= 0) this.markRowDirty(bufferRow, originCol + x, originCol + x + 1);
        }
      }
    }
    this.markFullBufferDirty();
  }

  private eraseWideCharAt(row: number, col: number) {
    const cells = this.buffer[row];
    const cell = cells?.[col];
    if (!cell) return;
    if (cell.char === '' && col > 0 && isWideChar(cells[col - 1].char)) {
      cells[col - 1] = this.createEmptyCell();
      this.markRowDirty(row, col - 1, col);
    }
    if (isWideChar(cell.char) && cells[col + 1]?.char === '') {
      cells[col + 1] = this.createEmptyCell();
      this.markRowDirty(row, col + 1, col + 2);
    }
  }

  private combineTextSizingMarkAt(row: number, col: number, char: string): boolean {
    if (!/^\p{Mark}+$/u.test(char)) return false;
    const sizing = this.buffer[row]?.[col]?.textSizing;
    if (!sizing) return false;
    const originAbsoluteRow = this.scrollback.length + row - sizing.row;
    const originCol = col - sizing.col;
    const origin = originAbsoluteRow < this.scrollback.length
      ? this.scrollback[originAbsoluteRow]?.[originCol]
      : this.buffer[originAbsoluteRow - this.scrollback.length]?.[originCol];
    if (origin?.textSizing) {
      const currentBytes = this.textSizingByteLengths.get(origin) ??
        (origin.char.length <= MAX_OSC_TEXT_BYTES
          ? OSC_TEXT_ENCODER.encode(origin.char).length
          : MAX_OSC_TEXT_BYTES + 1);
      this.textSizingByteLengths.set(origin, currentBytes);
      const combinedBytes = currentBytes + OSC_TEXT_ENCODER.encode(char).length;
      if (combinedBytes <= MAX_OSC_TEXT_BYTES) {
        origin.char += char;
        origin.textSizing.text = origin.char;
        this.textSizingByteLengths.set(origin, combinedBytes);
        const bufferOriginRow = originAbsoluteRow - this.scrollback.length;
        if (bufferOriginRow >= 0) this.markRowDirty(bufferOriginRow, originCol, originCol + 1);
      }
    }
    return true;
  }

  private prepareTextSizingWrite(
    char: string,
    cellWidth: number,
    blockHeight = 1,
    combineMark = true,
  ): boolean {
    const partialScrollRegion = this.scrollTop !== 0 || this.scrollBottom !== this.rows - 1;
    while (true) {
      if (this.cursorX >= this.cols || this.cursorX + cellWidth > this.cols) {
        if (!this.autoWrapMode) {
          this.cursorX = Math.max(0, this.cols - cellWidth);
        } else {
          const nextCursorY = this.cursorY === this.scrollBottom
            ? this.cursorY
            : Math.min(this.rows - 1, this.cursorY + 1);
          if (partialScrollRegion && nextCursorY + blockHeight > this.rows) return false;
          this.cursorX = 0;
          this.lineFeed();
        }
      }
      if (partialScrollRegion && this.cursorY + blockHeight > this.rows) return false;
      let skippedTo = this.cursorX;
      const intersecting: Array<{ row: number; col: number }> = [];
      for (let x = this.cursorX; x < Math.min(this.cols, this.cursorX + cellWidth); x++) {
        const sizing = this.buffer[this.cursorY][x].textSizing;
        if (!sizing) continue;
        if (combineMark && this.combineTextSizingMarkAt(this.cursorY, x, char)) return false;
        if (sizing.row > 0) {
          const blockEnd = x - sizing.col + sizing.scale * sizing.width;
          const canAdvanceRow = this.autoWrapMode &&
            (this.cursorY < this.rows - 1 || this.cursorY === this.scrollBottom);
          if (!canAdvanceRow && blockEnd + cellWidth > this.cols) {
            intersecting.push({ row: this.cursorY, col: x });
          } else {
            skippedTo = Math.max(skippedTo, blockEnd);
          }
        } else {
          intersecting.push({ row: this.cursorY, col: x });
        }
      }
      if (skippedTo > this.cursorX) {
        this.cursorX = skippedTo;
        continue;
      }
      for (const position of intersecting) {
        this.eraseTextSizingAt(position.row, position.col);
      }
      return true;
    }
  }

  private putTextSizingBlock(
    text: string,
    width: number,
    options: {
      scale: number;
      numerator: number;
      denominator: number;
      verticalAlign: 0 | 1 | 2;
      horizontalAlign: 0 | 1 | 2;
    },
  ) {
    const blockWidth = options.scale * width;
    if (blockWidth > this.cols || options.scale > this.rows) return;
    this.synchronizedPaint = undefined;
    if (!this.prepareTextSizingWrite(text, blockWidth, options.scale)) return;

    const overflow = this.cursorY + options.scale - this.rows;
    if (overflow > 0) {
      if (this.scrollTop !== 0 || this.scrollBottom !== this.rows - 1) return;
      this.scrollRegionUp(overflow, !this.usingAlternateScreen);
      this.cursorY -= overflow;
    }

    for (let y = this.cursorY; y < this.cursorY + options.scale; y++) {
      for (let x = this.cursorX; x < this.cursorX + blockWidth; x++) {
        if (this.buffer[y][x].imagePlaceholder) this.kittyVirtualOriginsDirty = true;
        this.eraseTextSizingAt(y, x);
        this.eraseWideCharAt(y, x);
      }
    }

    const style = this.getInternedStyle(this.style);
    const originX = this.cursorX;
    for (let row = 0; row < options.scale; row++) {
      for (let col = 0; col < blockWidth; col++) {
        const cell: Cell = {
          char: row === 0 && col === 0 ? text : '',
          hyperlink: this.activeHyperlink ?? undefined,
          style,
          textSizing: {
            ...(row === 0 && col === 0 ? { text } : {}),
            scale: options.scale,
            width,
            numerator: options.numerator,
            denominator: options.denominator,
            verticalAlign: options.verticalAlign,
            horizontalAlign: options.horizontalAlign,
            row,
            col,
          },
        };
        this.buffer[this.cursorY + row][originX + col] = cell;
        if (row === 0 && col === 0) {
          this.textSizingByteLengths.set(cell, OSC_TEXT_ENCODER.encode(text).length);
        }
      }
      this.markRowDirty(this.cursorY + row, originX, originX + blockWidth);
    }
    this.cursorX += blockWidth;
  }

  private putChar(char: string, style: TextStyle) {
    const diacriticIndex = kittyDiacriticIndex(char);
    if (diacriticIndex !== null && this.cursorX > 0) {
      const previousCell = this.buffer[this.cursorY][this.cursorX - 1];
      const placeholder = previousCell.imagePlaceholder;
      if (placeholder && placeholder.diacriticCount < 3) {
        previousCell.char += char;
        const left = this.cursorX > 1
          ? this.buffer[this.cursorY][this.cursorX - 2].imagePlaceholder
          : undefined;
        const sameIdentity = left?.imageIdLow === placeholder.imageIdLow &&
          left.placementId === placeholder.placementId;
        if (placeholder.diacriticCount === 0) {
          placeholder.row = diacriticIndex;
          if (sameIdentity && left.row === diacriticIndex) {
            placeholder.col = left.col + 1;
            placeholder.imageIdHigh = left.imageIdHigh;
          } else {
            placeholder.col = 0;
            placeholder.imageIdHigh = 0;
          }
        } else if (placeholder.diacriticCount === 1) {
          placeholder.col = diacriticIndex;
          placeholder.imageIdHigh = sameIdentity &&
            left.row === placeholder.row && left.col + 1 === diacriticIndex
            ? left.imageIdHigh
            : 0;
        } else {
          placeholder.imageIdHigh = diacriticIndex;
        }
        placeholder.imageId = placeholder.imageIdLow + placeholder.imageIdHigh * 0x1000000;
        placeholder.diacriticCount++;
        this.recordKittyVirtualOrigin(
          placeholder,
          this.scrollback.length + this.cursorY,
          this.cursorX - 1,
        );
        this.markRowDirty(this.cursorY, this.cursorX - 1, this.cursorX);
        return;
      }
    }

    const isWide = isWideChar(char);
    if (this.cursorX >= this.cols || (isWide && this.cursorX >= this.cols - 1)) {
      if (this.autoWrapMode) {
        const previousRow = this.buffer[this.cursorY];
        this.cursorX = 0;
        this.lineFeed();
        recordReflowContinuation(previousRow, this.buffer[this.cursorY]);
      } else {
        this.cursorX = Math.max(0, this.cols - (isWide ? 2 : 1));
      }
    }
    if (!this.prepareTextSizingWrite(char, isWide ? 2 : 1)) return;

    const cell: Cell = char === ' ' && !this.activeHyperlink && style === this.emptyCell.style
      ? this.emptyCell
      : { char, hyperlink: this.activeHyperlink ?? undefined, style };
    if (char.codePointAt(0) === 0x10eeee && this.style.kittyForegroundId !== undefined) {
      const previous = this.cursorX > 0 ? this.buffer[this.cursorY][this.cursorX - 1].imagePlaceholder : undefined;
      const imageIdLow = this.style.kittyForegroundId & 0xffffff;
      const placementId = this.style.kittyUnderlineId;
      const inherited = previous?.imageIdLow === imageIdLow && previous.placementId === placementId;
      cell.imagePlaceholder = {
        renderId: this.nextImageId++,
        imageId: inherited ? imageIdLow + previous.imageIdHigh * 0x1000000 : imageIdLow,
        imageIdLow,
        imageIdHigh: inherited ? previous.imageIdHigh : 0,
        placementId,
        row: inherited ? previous.row : 0,
        col: inherited ? previous.col + 1 : 0,
        diacriticCount: 0,
      };
    }
    if (this.buffer[this.cursorY][this.cursorX].imagePlaceholder) {
      this.kittyVirtualOriginsDirty = true;
    }
    const row = this.buffer[this.cursorY];
    const wideTail = isWide && this.cursorX + 1 < this.cols
      ? { char: '', hyperlink: cell.hyperlink, style } : undefined;
    this.guardPrintableReplacement(row, this.cursorX, cell);
    if (wideTail) this.guardPrintableReplacement(row, this.cursorX + 1, wideTail);
    this.buffer[this.cursorY][this.cursorX] = cell;
    if (this.oscCurrentDirectoryUri && cell !== this.emptyCell) {
      printedDirectoryUris.set(cell, this.oscCurrentDirectoryUri);
    }
    const incomingNext = reflowIncomingNextColumn.get(this.buffer[this.cursorY]);
    if (incomingNext !== undefined) {
      if (incomingNext === this.cursorX) {
        if (cell.char.trim() || cell.char === "") {
          reflowIncomingCells.get(this.buffer[this.cursorY])?.set(cell, this.cursorX);
        }
        reflowIncomingNextColumn.set(this.buffer[this.cursorY], this.cursorX + (isWide ? 2 : 1));
      } else {
        reflowIncomingNextColumn.delete(this.buffer[this.cursorY]);
      }
    }
    if (cell.imagePlaceholder) {
      this.recordKittyVirtualOrigin(
        cell.imagePlaceholder,
        this.scrollback.length + this.cursorY,
        this.cursorX,
      );
    }
    this.markRowDirty(this.cursorY, this.cursorX, this.cursorX + (wideTail ? 2 : 1));
    this.lastPrintedChar = char;
    this.cursorX++;

    if (wideTail) {
      if (this.buffer[this.cursorY][this.cursorX].imagePlaceholder) {
        this.kittyVirtualOriginsDirty = true;
      }
      this.buffer[this.cursorY][this.cursorX] = wideTail;
      this.cursorX++;
    }
  }


  private getInternedStyle(style: TextStyle): TextStyle {
    const key = getStyleKey(style);
    const cached = this.stylePool.get(key);
    if (cached) {
      // Keep recently used styles hot and allow old truecolor styles to age out.
      this.stylePool.delete(key);
      this.stylePool.set(key, cached);
      return cached;
    }

    this.evictStylePoolIfNeeded();

    const frozen = Object.freeze({ ...style });
    this.stylePool.set(key, frozen);
    return frozen;
  }

  private evictStylePoolIfNeeded() {
    while (this.stylePool.size >= MAX_STYLE_POOL_SIZE) {
      const oldestKey = this.stylePool.keys().next().value as string | undefined;
      if (!oldestKey) return;
      if (oldestKey === DEFAULT_STYLE_KEY) {
        const defaultStyle = this.stylePool.get(DEFAULT_STYLE_KEY);
        this.stylePool.delete(DEFAULT_STYLE_KEY);
        if (defaultStyle) this.stylePool.set(DEFAULT_STYLE_KEY, defaultStyle);
        continue;
      }
      this.stylePool.delete(oldestKey);
    }
  }

  private lineFeed() {
    this.synchronizedPaint = undefined;
    if (this.cursorY === this.scrollBottom) {
      const trackScrollback = !this.usingAlternateScreen && this.scrollTop === 0 && this.scrollBottom === this.rows - 1;
      this.scrollRegionUp(1, trackScrollback); // scrollRegionUp이 markAllRowsDirty 호출
    } else if (this.cursorY < this.rows - 1) {
      this.cursorY++;
      this.markRowDirty(this.cursorY);
    }
  }

  private eraseInDisplay(mode: number) {
    if (mode === 0 && this.cursorY + 1 < this.rows) {
      this.preserveVerticalBoundary(this.cursorY + 1);
    }
    if (mode === 1 && this.cursorY > 0) {
      this.preserveVerticalBoundary(this.cursorY);
    }
    if (mode === 2 || (mode === 1 && this.cursorY > 0)) {
      this.preserveVerticalBoundary(0);
    }
    if (mode === 0) {
      this.eraseTextSizingIntersecting(this.cursorY, this.cursorY, this.cursorX, this.cols - 1);
      this.eraseTextSizingIntersecting(this.cursorY + 1, this.rows - 1, 0, this.cols - 1);
      this.eraseInLine(0);
      for (let y = this.cursorY + 1; y < this.rows; y++) {
        this.buffer[y] = this.createEmptyRow();
        this.markRowDirty(y);
      }
    } else if (mode === 1) {
      this.eraseTextSizingIntersecting(0, this.cursorY - 1, 0, this.cols - 1);
      this.eraseTextSizingIntersecting(this.cursorY, this.cursorY, 0, this.cursorX);
      for (let y = 0; y < this.cursorY; y++) {
        this.buffer[y] = this.createEmptyRow();
        this.markRowDirty(y);
      }
      this.eraseInLine(1);
    } else if (mode === 2) {
      this.eraseTextSizingIntersecting(0, this.rows - 1, 0, this.cols - 1);
      this.buffer = this.createBuffer();
      this.imageCachePrunePending = true;
      this.images = [];
      this.kittyVirtualPlacements.clear();
      this.kittyRelativePlacements.clear();
      this.pendingKittyImage = null;
      this.pendingITerm2File = null;
      this.markAllRowsDirty();
    } else if (mode === 3) {
      this.scrollback = [];
      this.buffer = this.createBuffer();
      this.imageCachePrunePending = true;
      this.images = [];
      this.kittyVirtualPlacements.clear();
      this.kittyRelativePlacements.clear();
      this.pendingKittyImage = null;
      this.pendingITerm2File = null;
      this.markAllRowsDirty();
    }
    this.markFullBufferDirty();
  }

  private eraseInLine(mode: number) {
    const row = this.buffer[this.cursorY];
    this.preservePathRowBoundaries(this.cursorY, mode === 0 ? this.cursorX : 0,
      mode === 1 ? this.cursorX + 1 : this.cols);
    if (mode === 0) {
      this.eraseTextSizingIntersecting(this.cursorY, this.cursorY, this.cursorX, this.cols - 1);
      for (let x = this.cursorX; x < this.cols; x++) row[x] = this.createEmptyCell();
      this.markRowDirty(this.cursorY, this.cursorX);
    } else if (mode === 1) {
      const end = Math.min(this.cols, this.cursorX + 1);
      this.eraseTextSizingIntersecting(this.cursorY, this.cursorY, 0, end - 1);
      for (let x = 0; x < end; x++) row[x] = this.createEmptyCell();
      this.markRowDirty(this.cursorY, 0, end);
    } else if (mode === 2) {
      this.eraseTextSizingIntersecting(this.cursorY, this.cursorY, 0, this.cols - 1);
      this.markFullBufferDirty();
      this.buffer[this.cursorY] = this.createEmptyRow();
      this.markRowDirty(this.cursorY);
    }
    this.kittyVirtualOriginsDirty = true;
  }

  getBuffer(): Cell[][] {
    return this.buffer;
  }

  // 스크롤백 + 현재 화면 전체 반환
  getFullBuffer(): Cell[][] {
    if (this.fullBufferDirty) {
      this.fullBufferCache = this.scrollback.concat(this.buffer);
      this.fullBufferDirty = false;
    }
    return this.fullBufferCache;
  }

  getImages(startRow = 0, endRow = Number.POSITIVE_INFINITY): TerminalImage[] {
    if (this.kittyVirtualOriginsDirty) this.refreshKittyVirtualOrigins();
    const rows = this.getFullBuffer();
    const visibleStart = Math.max(0, startRow);
    const visibleEnd = Math.min(rows.length, endRow);
    const intersectsVisibleRows = (image: TerminalImage) =>
      image.row < visibleEnd && image.row + image.heightCells > visibleStart;
    if (this.kittyVirtualPlacements.size === 0 && this.kittyRelativePlacements.size === 0) {
      return this.images.filter(intersectsVisibleRows);
    }
    const scanStart = visibleStart;
    const scanEnd = visibleEnd;
    const placeholders: TerminalImage[] = [];
    const virtualOrigins = new Map<string, { row: number; col: number }>();
    for (const [key, placement] of this.kittyVirtualPlacements) {
      if (placement.originRow === undefined || placement.originCol === undefined) continue;
      virtualOrigins.set(key, { row: placement.originRow, col: placement.originCol });
    }
    const virtualFits = new Map<string, { scale: number; offsetX: number; offsetY: number }>();
    for (let rowIndex = scanStart; rowIndex < scanEnd; rowIndex++) {
      const row = rows[rowIndex];
      for (let col = 0; col < row.length; col++) {
        const placeholder = row[col].imagePlaceholder;
        if (!placeholder) continue;
        let key = this.kittyVirtualPlacementKey(placeholder.imageId, placeholder.placementId ?? null);
        let virtualPlacement = this.kittyVirtualPlacements.get(key);
        if (!virtualPlacement && !placeholder.placementId) {
          for (const [candidateKey, candidate] of this.kittyVirtualPlacements) {
            if (candidate.imageId !== placeholder.imageId) continue;
            key = candidateKey;
            virtualPlacement = candidate;
            break;
          }
        }
        const storedData = this.kittyImageData.get(placeholder.imageId);
        if (!virtualPlacement || !storedData) continue;
        if (placeholder.col >= virtualPlacement.columns || placeholder.row >= virtualPlacement.rows) continue;
        const previousOrigin = virtualOrigins.get(key);
        const origin = {
          row: previousOrigin ? Math.min(previousOrigin.row, rowIndex) : rowIndex,
          col: previousOrigin ? Math.min(previousOrigin.col, col) : col,
        };
        virtualOrigins.set(key, origin);
        virtualPlacement.originRow = origin.row;
        virtualPlacement.originCol = origin.col;
        if (rowIndex < visibleStart || rowIndex >= visibleEnd) continue;

        const imageData = storedData.animation
          ? storedData.animation.frames[storedData.animation.currentFrame]?.data ?? storedData
          : storedData;
        let fit = virtualFits.get(key);
        if (!fit) {
          const boxWidth = virtualPlacement.columns * this.cellPixelWidth;
          const boxHeight = virtualPlacement.rows * this.cellPixelHeight;
          const scale = Math.min(boxWidth / imageData.pixelWidth, boxHeight / imageData.pixelHeight);
          fit = {
            scale,
            offsetX: (boxWidth - imageData.pixelWidth * scale) / 2,
            offsetY: (boxHeight - imageData.pixelHeight * scale) / 2,
          };
          virtualFits.set(key, fit);
        }

        const cellLeft = placeholder.col * this.cellPixelWidth;
        const cellTop = placeholder.row * this.cellPixelHeight;
        const drawLeft = Math.max(cellLeft, fit.offsetX);
        const drawTop = Math.max(cellTop, fit.offsetY);
        const drawRight = Math.min(cellLeft + this.cellPixelWidth, fit.offsetX + imageData.pixelWidth * fit.scale);
        const drawBottom = Math.min(cellTop + this.cellPixelHeight, fit.offsetY + imageData.pixelHeight * fit.scale);
        if (drawLeft >= drawRight || drawTop >= drawBottom) continue;

        const sourceX = (drawLeft - fit.offsetX) / fit.scale;
        const sourceY = (drawTop - fit.offsetY) / fit.scale;
        const sourceWidth = (drawRight - drawLeft) / fit.scale;
        const sourceHeight = (drawBottom - drawTop) / fit.scale;
        const common = {
          id: placeholder.renderId,
          protocol: 'kitty' as const,
          dataId: this.kittyImageCacheId(imageData),
          imageId: placeholder.imageId,
          imageNumber: virtualPlacement.imageNumber,
          placementId: placeholder.placementId,
          row: rowIndex,
          col,
          widthCells: (drawRight - drawLeft) / this.cellPixelWidth,
          heightCells: (drawBottom - drawTop) / this.cellPixelHeight,
          pixelWidth: imageData.pixelWidth,
          pixelHeight: imageData.pixelHeight,
          sourceX,
          sourceY,
          sourceWidth,
          sourceHeight,
          offsetX: drawLeft - cellLeft,
          offsetY: drawTop - cellTop,
          zIndex: virtualPlacement.zIndex,
        };
        placeholders.push(
          imageData.kind === 'png'
            ? { ...common, kind: 'png', mimeType: imageData.mimeType, data: imageData.data }
            : { ...common, kind: 'rgba', data: imageData.data },
        );
      }
    }

    const result = this.images.concat(placeholders);
    const pending = new Map(this.kittyRelativePlacements);
    for (let depth = 0; depth < 8 && pending.size > 0; depth++) {
      let progressed = false;
      for (const [key, relative] of pending) {
        const parentKey = this.kittyVirtualPlacementKey(
          relative.parentImageId,
          relative.parentPlacementId ?? null,
        );
        const virtualOrigin = virtualOrigins.get(parentKey);
        const parentPlacements = virtualOrigin
          ? []
          : result.filter((candidate) =>
              candidate.protocol === 'kitty' &&
              candidate.imageId === relative.parentImageId &&
              candidate.placementId === relative.parentPlacementId);
        if (!virtualOrigin && parentPlacements.length === 0) continue;
        const parentRow = virtualOrigin
          ? virtualOrigin.row
          : Math.min(...parentPlacements.map((parent) => parent.row));
        const parentCol = virtualOrigin
          ? virtualOrigin.col
          : Math.min(...parentPlacements.map((parent) => parent.col));
        const storedData = this.kittyImageData.get(relative.imageId);
        if (!storedData) {
          pending.delete(key);
          continue;
        }
        const imageData = storedData.animation
          ? storedData.animation.frames[storedData.animation.currentFrame]?.data ?? storedData
          : storedData;
        const common = {
          id: relative.id,
          protocol: 'kitty' as const,
          dataId: this.kittyImageCacheId(imageData),
          imageId: relative.imageId,
          imageNumber: relative.imageNumber,
          placementId: relative.placementId,
          row: parentRow + relative.verticalOffset,
          col: parentCol + relative.horizontalOffset,
          widthCells: relative.widthCells,
          heightCells: relative.heightCells,
          pixelWidth: imageData.pixelWidth,
          pixelHeight: imageData.pixelHeight,
          sourceX: relative.sourceX,
          sourceY: relative.sourceY,
          sourceWidth: relative.sourceWidth,
          sourceHeight: relative.sourceHeight,
          offsetX: relative.offsetX,
          offsetY: relative.offsetY,
          zIndex: relative.zIndex,
        };
        result.push(
          imageData.kind === 'png'
            ? { ...common, kind: 'png', mimeType: imageData.mimeType, data: imageData.data }
            : { ...common, kind: 'rgba', data: imageData.data },
        );
        pending.delete(key);
        progressed = true;
      }
      if (!progressed) break;
    }
    return result.filter(intersectsVisibleRows);
  }

  setMaxScrollback(max: number): void {
    if (!Number.isFinite(max)) return;
    const bounded = Math.max(0, Math.min(50000, Math.floor(max)));
    if (bounded === this.maxScrollback) return;
    this.maxScrollback = bounded;
    const overflow = this.scrollback.length - bounded;
    if (overflow > 0) {
      for (let i = 0; i < overflow; i++) this.eraseTextSizingInAbsoluteRow(i);
      markIfLostPredecessor(this.scrollback[overflow - 1],
        this.scrollback[overflow] ?? this.buffer[0]);
      this.scrollback = this.scrollback.slice(overflow);
      this.rebaseImageRows(overflow);
    }
    this.markFullBufferDirty();
    this.markAllRowsDirty();
  }

  /** Tail-trims rows to the configured scrollback limit; a limit of 0 keeps none. */
  private tailScrollback<T>(rows: T[]): T[] {
    return this.maxScrollback === 0 ? [] : rows.slice(-this.maxScrollback);
  }

  /** Registers a callback fired whenever the application writes a BEL in the normal stream. */
  setBellHandler(handler: (() => void) | null): void {
    this.bellHandler = handler;
  }

  getScrollbackLength(): number {
    return this.scrollback.length;
  }

  /**
   * 변경된 행 인덱스 반환 (buffer 내부 인덱스 기준).
   * 'all'이면 전체 다시 그리기 필요.
   * 사용 시 scrollback.length를 더해서 fullBuffer 인덱스로 변환할 것.
   */
  getDirtyRows(): DirtyRows | 'all' {
    if (this.allDirty) return 'all';
    return this.dirtyRows;
  }

  clearDirtyRows() {
    this.dirtyRows.clear();
    this.allDirty = false;
  }

  /** 외부에서 전체 다시 그리기 강제 (visibility change, resize 등) */
  markAllDirty() {
    this.markAllRowsDirty();
  }

  getCursor(): { x: number; y: number } {
    return { x: this.cursorX, y: this.cursorY };
  }

  isApplicationCursorKeys(): boolean {
    return this.applicationCursorKeys;
  }

  getKittyKeyboardFlags(): number {
    return this.usingAlternateScreen
      ? this.kittyKeyboardAlternateFlags
      : this.kittyKeyboardMainFlags;
  }

  isBracketedPasteMode(): boolean {
    return this.bracketedPasteMode;
  }

  isCursorVisible(): boolean {
    return this.cursorVisible;
  }

  isSynchronizedOutput(): boolean {
    return this.synchronizedOutput;
  }

  isAlternateScreen(): boolean {
    return this.usingAlternateScreen;
  }

  isMouseEnabled(): boolean {
    return this.mouseMode > 0;
  }

  shouldReportMouseMotion(buttonPressed: boolean): boolean {
    return this.mouseMode === 1003 || (buttonPressed && this.mouseMode === 1002);
  }

  shouldReportMouseRelease(): boolean {
    return this.mouseMode !== 0 && this.mouseMode !== 9;
  }

  isSgrMouseEncoding(): boolean {
    return this.sgrMouseEncoding;
  }

  // 스크롤백을 포함한 전체에서의 커서 위치
  getFullCursor(): { x: number; y: number } {
    return { x: this.cursorX, y: this.cursorY + this.scrollback.length };
  }

  getCols(): number {
    return this.cols;
  }

  getRows(): number {
    return this.rows;
  }

  private cloneRuntimeImageState(): TerminalRuntimeImageState {
    if (this.kittyVirtualOriginsDirty) this.refreshKittyVirtualOrigins();
    const byteClones = new Map<
      Uint8Array | Uint8ClampedArray,
      Uint8Array | Uint8ClampedArray
    >();
    const cloneBytes = <T extends Uint8Array | Uint8ClampedArray>(data: T): T => {
      const existing = byteClones.get(data);
      if (existing) return existing as T;
      const cloned = data instanceof Uint8ClampedArray
        ? new Uint8ClampedArray(data)
        : new Uint8Array(data);
      byteClones.set(data, cloned);
      return cloned as T;
    };
    const kittyDataClones = new Map<KittyImageData, KittyImageData>();
    const cloneKittyData = (source: KittyImageData): KittyImageData => {
      const existing = kittyDataClones.get(source);
      if (existing) return existing;
      const cloned: KittyImageData = source.kind === 'png'
        ? {
            kind: 'png',
            pixelWidth: source.pixelWidth,
            pixelHeight: source.pixelHeight,
            imageNumber: source.imageNumber,
            mimeType: source.mimeType,
            data: cloneBytes(source.data),
          }
        : {
            kind: 'rgba',
            pixelWidth: source.pixelWidth,
            pixelHeight: source.pixelHeight,
            imageNumber: source.imageNumber,
            data: cloneBytes(source.data),
          };
      kittyDataClones.set(source, cloned);
      if (source.animation) {
        cloned.animation = {
          ...source.animation,
          frames: source.animation.frames.map((frame) => ({
            gap: frame.gap,
            data: cloneKittyData(frame.data),
          })),
        };
      }
      return cloned;
    };
    const cloneImage = (image: TerminalImage): TerminalImage => ({
      ...image,
      data: cloneBytes(image.data),
    }) as TerminalImage;
    const kittyImageCacheIds: Array<[number, number]> = [];
    for (const [imageId, imageData] of this.kittyImageData) {
      const cacheId = this.kittyImageCacheIds.get(imageData);
      if (cacheId !== undefined) kittyImageCacheIds.push([imageId, cacheId]);
    }
    return {
      images: this.images.map(cloneImage),
      mainScreenImages: this.mainScreenImages.map(cloneImage),
      kittyImageData: [...this.kittyImageData].map(([imageId, data]) => [imageId, cloneKittyData(data)]),
      kittyImageCacheIds,
      kittyVirtualPlacements: [...this.kittyVirtualPlacements].map(([key, value]) => [key, { ...value }]),
      kittyRelativePlacements: [...this.kittyRelativePlacements].map(([key, value]) => [key, { ...value }]),
      mainScreenKittyVirtualPlacements: [...this.mainScreenKittyVirtualPlacements].map(
        ([key, value]) => [key, { ...value }],
      ),
      mainScreenKittyRelativePlacements: [...this.mainScreenKittyRelativePlacements].map(
        ([key, value]) => [key, { ...value }],
      ),
      kittyImageNumbers: [...this.kittyImageNumbers],
      nextImageId: this.nextImageId,
      nextKittyImageId: this.nextKittyImageId,
    };
  }

  createRuntimeSnapshot(): TerminalSnapshot {
    return {
      ...this.createSnapshot(),
      runtimeImageState: this.cloneRuntimeImageState(),
    };
  }


  createSnapshot(): TerminalSnapshot {
    return {
      bufferRows: this.cloneBuffer(this.buffer),
      scrollbackRows: this.cloneBuffer(this.scrollback),
      cursorX: this.cursorX,
      cursorY: this.cursorY,
      applicationCursorKeys: this.applicationCursorKeys,
      autoWrapMode: this.autoWrapMode,
      bracketedPasteMode: this.bracketedPasteMode,
      mouseMode: this.mouseMode,
      sgrMouseEncoding: this.sgrMouseEncoding,
      usingAlternateScreen: this.usingAlternateScreen,
      kittyKeyboard: {
        mainFlags: this.kittyKeyboardMainFlags,
        alternateFlags: this.kittyKeyboardAlternateFlags,
        mainStack: [...this.kittyKeyboardMainStack],
        alternateStack: [...this.kittyKeyboardAlternateStack],
      },
      scrollTop: this.scrollTop,
      scrollBottom: this.scrollBottom,
      outputOffset: 0,
      oscTitle: this.oscTitle,
      cursorVisible: this.cursorVisible,
      synchronizedOutput: this.synchronizedOutput,
      oscCurrentDirectoryUri: this.oscCurrentDirectoryUri ?? undefined,
      oscPalette: [...this.paletteColors],
      oscColors: { ...this.oscColors },
      oscShellIntegration: { ...this.shellIntegration },
      oscActiveHyperlink: this.activeHyperlink ? { ...this.activeHyperlink } : undefined,
      mainScreenBufferRows: this.mainScreenBuffer ? this.cloneBuffer(this.mainScreenBuffer) : undefined,
      mainScreenScrollbackRows: this.cloneBuffer(this.mainScreenScrollback),
      mainScreenCursor: { ...this.mainScreenCursor },
      mainScreenScrollRegion: { ...this.mainScreenScrollRegion },
      parserState: this.parseState,
      parserEscapeBuffer: this.escapeBuffer,
      parserStyle: { ...this.style },
      parserSavedCursor: { ...this.savedCursor },
      parserLastPrintedChar: this.lastPrintedChar,
      pendingKittyImage: this.pendingKittyImage
        ? {
            params: [...this.pendingKittyImage.params],
            chunks: [...this.pendingKittyImage.chunks],
            encodedLength: this.pendingKittyImage.encodedLength,
          }
        : undefined,
      pendingITerm2File: this.pendingITerm2File
        ? {
            args: [...this.pendingITerm2File.args],
            chunks: [...this.pendingITerm2File.chunks],
            encodedLength: this.pendingITerm2File.encodedLength,
          }
        : undefined,
    };
  }

  private clearRetainedImageState() {
    this.imageCachePrunePending = true;
    this.images = [];
    this.mainScreenImages = [];
    this.nextImageId = 1;
    this.kittyImageCacheIds = new WeakMap();
    this.kittyImageData.clear();
    this.kittyVirtualPlacements.clear();
    this.kittyRelativePlacements.clear();
    this.mainScreenKittyVirtualPlacements.clear();
    this.mainScreenKittyRelativePlacements.clear();
    this.kittyImageNumbers.clear();
    this.nextKittyImageId = 1;
    this.pendingKittyImage = null;
    this.pendingITerm2File = null;
  }

  private restoreRuntimeImageState(
    state: TerminalRuntimeImageState | undefined,
    removedTopRows: number,
    retainedRows: number,
    removedMainScreenTopRows: number,
    retainedMainScreenRows: number,
  ): boolean {
    if (
      !state ||
      !Array.isArray(state.images) ||
      !Array.isArray(state.mainScreenImages) ||
      !Array.isArray(state.kittyImageData) ||
      !Array.isArray(state.kittyVirtualPlacements) ||
      !Array.isArray(state.kittyRelativePlacements) ||
      !Array.isArray(state.mainScreenKittyVirtualPlacements) ||
      !Array.isArray(state.mainScreenKittyRelativePlacements) ||
      !Array.isArray(state.kittyImageNumbers)
    ) {
      return false;
    }
    const isImageData = (data: unknown): data is Uint8Array | Uint8ClampedArray =>
      data instanceof Uint8Array || data instanceof Uint8ClampedArray;
    if (
      !state.images.every((image) => isImageData(image?.data)) ||
      !state.mainScreenImages.every((image) => isImageData(image?.data)) ||
      !state.kittyImageData.every((entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        isImageData(entry[1]?.data) &&
        (entry[1].animation?.frames.every((frame) => isImageData(frame.data?.data)) ?? true)
      )
    ) {
      return false;
    }

    const adjustImageRows = (
      images: TerminalImage[],
      removedRows: number,
      retainedRowCount: number,
    ): TerminalImage[] => images
      .map((image) => ({ ...image, row: image.row - removedRows }))
      .filter((image) => image.row < retainedRowCount && image.row + image.heightCells > 0);
    const adjustVirtualRows = (
      entries: Array<[string, KittyVirtualPlacement]>,
      removedRows: number,
      retainedRowCount: number,
    ): Array<[string, KittyVirtualPlacement]> => entries
      .map(([key, placement]): [string, KittyVirtualPlacement] => [
        key,
        placement.originRow === undefined
          ? { ...placement }
          : { ...placement, originRow: placement.originRow - removedRows },
      ])
      .filter(([, placement]) =>
        placement.originRow === undefined ||
        (placement.originRow < retainedRowCount && placement.originRow + placement.rows > 0)
      );
    const adjustRelativePlacements = (
      entries: Array<[string, KittyRelativePlacement]>,
      images: TerminalImage[],
      virtualPlacements: Map<string, KittyVirtualPlacement>,
    ): Array<[string, KittyRelativePlacement]> => {
      const retainedKeys = new Set(virtualPlacements.keys());
      for (const image of images) {
        if (image.protocol === 'kitty' && image.imageId !== undefined) {
          retainedKeys.add(this.kittyVirtualPlacementKey(image.imageId, image.placementId ?? null));
        }
      }
      const pending = new Map(entries.map(([key, placement]) => [key, { ...placement }]));
      const retained: Array<[string, KittyRelativePlacement]> = [];
      let added = true;
      while (added) {
        added = false;
        for (const [key, placement] of pending) {
          const parentKey = this.kittyVirtualPlacementKey(
            placement.parentImageId,
            placement.parentPlacementId ?? null,
          );
          if (!retainedKeys.has(parentKey)) continue;
          retained.push([key, placement]);
          retainedKeys.add(key);
          pending.delete(key);
          added = true;
        }
      }
      return retained;
    };

    this.images = adjustImageRows(state.images, removedTopRows, retainedRows);
    this.mainScreenImages = adjustImageRows(
      state.mainScreenImages,
      removedMainScreenTopRows,
      retainedMainScreenRows,
    );
    this.kittyImageData = new Map(state.kittyImageData);
    this.kittyImageCacheIds = new WeakMap();
    for (const [imageId, cacheId] of state.kittyImageCacheIds ?? []) {
      const imageData = this.kittyImageData.get(imageId);
      if (imageData && Number.isSafeInteger(cacheId) && cacheId > 0) {
        this.kittyImageCacheIds.set(imageData, cacheId);
      }
    }
    this.kittyVirtualPlacements = new Map(
      adjustVirtualRows(state.kittyVirtualPlacements, removedTopRows, retainedRows),
    );
    this.kittyRelativePlacements = new Map(
      adjustRelativePlacements(
        state.kittyRelativePlacements,
        this.images,
        this.kittyVirtualPlacements,
      ),
    );
    this.mainScreenKittyVirtualPlacements = new Map(
      adjustVirtualRows(
        state.mainScreenKittyVirtualPlacements,
        removedMainScreenTopRows,
        retainedMainScreenRows,
      ),
    );
    this.mainScreenKittyRelativePlacements = new Map(
      adjustRelativePlacements(
        state.mainScreenKittyRelativePlacements,
        this.mainScreenImages,
        this.mainScreenKittyVirtualPlacements,
      ),
    );
    this.kittyImageNumbers = new Map(state.kittyImageNumbers);
    this.nextImageId = Number.isSafeInteger(state.nextImageId) && state.nextImageId > 0
      ? state.nextImageId
      : 1;
    this.nextKittyImageId = Number.isSafeInteger(state.nextKittyImageId) && state.nextKittyImageId > 0
      ? state.nextKittyImageId
      : 1;
    this.kittyVirtualOriginsDirty = true;
    return true;
  }


  private clearRestoredImagePlaceholders() {
    const buffers = [this.buffer, this.scrollback, this.mainScreenBuffer, this.mainScreenScrollback];
    for (const rows of buffers) {
      if (!rows) continue;
      for (const row of rows) {
        for (const cell of row) delete cell.imagePlaceholder;
      }
    }
  }

  private isTerminalParseState(value: unknown): value is TerminalParseState {
    switch (value) {
      case 'normal':
      case 'escape':
      case 'csi':
      case 'csiDiscard':
      case 'osc':
      case 'oscEscape':
      case 'oscDiscard':
      case 'oscDiscardEscape':
      case 'ss3':
      case 'charset':
      case 'apc':
      case 'apcEscape':
      case 'apcDiscard':
      case 'apcDiscardEscape':
      case 'dcs':
      case 'dcsEscape':
      case 'dcsDiscard':
      case 'dcsDiscardEscape':
        return true;
      default:
        return false;
    }
  }

  private restoreSnapshotStringMap(value: unknown): Map<string, string> | null {
    if (!Array.isArray(value) || value.length > MAX_CONTROL_FIELDS) return null;
    const result = new Map<string, string>();
    let totalLength = 0;
    for (const entry of value) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        typeof entry[1] !== 'string'
      ) {
        return null;
      }
      totalLength += entry[0].length + entry[1].length;
      if (totalLength > MAX_IMAGE_METADATA_CHARS) return null;
      result.set(entry[0], entry[1]);
    }
    return result;
  }

  private restoreSnapshotChunks(value: unknown): { chunks: string[]; encodedLength: number } | null {
    if (!Array.isArray(value) || value.length > MAX_IMAGE_CHUNKS) return null;
    const chunks: string[] = [];
    let encodedLength = 0;
    for (const chunk of value) {
      if (typeof chunk !== 'string') return null;
      encodedLength += chunk.length;
      if (encodedLength > MAX_IMAGE_BASE64_CHARS) return null;
      chunks.push(chunk);
    }
    return { chunks, encodedLength };
  }

  private restoreSnapshotTextStyle(value: unknown): TextStyle {
    if (!value || typeof value !== 'object') return { ...DEFAULT_STYLE };
    const record = value as Record<string, unknown>;
    const color = (candidate: unknown, fallback: string | null): string | null =>
      candidate === null || (typeof candidate === 'string' && candidate.length <= 128)
        ? candidate as string | null
        : fallback;
    const optionalIndex = (candidate: unknown): number | undefined =>
      Number.isInteger(candidate) && (candidate as number) >= 0 && (candidate as number) <= 0xffffffff
        ? candidate as number
        : undefined;
    return {
      fg: color(record.fg, DEFAULT_STYLE.fg),
      bg: color(record.bg, DEFAULT_STYLE.bg) ?? DEFAULT_STYLE.bg,
      bold: record.bold === true,
      dim: record.dim === true,
      italic: record.italic === true,
      underline: record.underline === true,
      inverse: record.inverse === true,
      strikethrough: record.strikethrough === true,
      hidden: record.hidden === true,
      ansiFgIndex: optionalIndex(record.ansiFgIndex),
      ansiBgIndex: optionalIndex(record.ansiBgIndex),
      kittyForegroundId: optionalIndex(record.kittyForegroundId),
      kittyUnderlineId: optionalIndex(record.kittyUnderlineId),
    };
  }

  private restoreParserStreamState(snapshot: TerminalSnapshot) {
    const escapeBuffer = typeof snapshot.parserEscapeBuffer === 'string'
      ? snapshot.parserEscapeBuffer
      : '';
    const maxEscapeBufferChars =
      snapshot.parserState === 'apc' || snapshot.parserState === 'apcEscape'
        ? MAX_KITTY_APC_SEQUENCE_CHARS
        : MAX_CONTROL_SEQUENCE_CHARS;
    if (
      this.isTerminalParseState(snapshot.parserState) &&
      escapeBuffer.length <= maxEscapeBufferChars
    ) {
      this.parseState = snapshot.parserState;
      this.escapeBuffer = escapeBuffer;
    } else {
      this.parseState = 'normal';
      this.escapeBuffer = '';
    }
    this.style = this.restoreSnapshotTextStyle(snapshot.parserStyle);
    const savedCursor = snapshot.parserSavedCursor;
    this.savedCursor = savedCursor && Number.isInteger(savedCursor.x) && Number.isInteger(savedCursor.y)
      ? {
          x: Math.min(this.cols - 1, Math.max(0, savedCursor.x)),
          y: Math.min(this.rows - 1, Math.max(0, savedCursor.y)),
        }
      : { x: 0, y: 0 };
    const lastPrintedChar = snapshot.parserLastPrintedChar;
    this.lastPrintedChar =
      typeof lastPrintedChar === 'string' && Array.from(lastPrintedChar).length === 1
        ? lastPrintedChar
        : ' ';


    const kitty = snapshot.pendingKittyImage;
    const kittyParams = this.restoreSnapshotStringMap(kitty?.params);
    const kittyPayload = this.restoreSnapshotChunks(kitty?.chunks);
    this.pendingKittyImage = kittyParams && kittyPayload
      ? {
          params: kittyParams,
          chunks: kittyPayload.chunks,
          encodedLength: kittyPayload.encodedLength,
        }
      : null;

    const iTerm2 = snapshot.pendingITerm2File;
    const iTerm2Args = this.restoreSnapshotStringMap(iTerm2?.args);
    const iTerm2Payload = this.restoreSnapshotChunks(iTerm2?.chunks);
    this.pendingITerm2File = iTerm2 && iTerm2Args && iTerm2Payload
      ? {
          args: iTerm2Args,
          chunks: iTerm2Payload.chunks,
          encodedLength: iTerm2Payload.encodedLength,
        }
      : null;
  }

  restoreSnapshot(snapshot: TerminalSnapshot) {
    this.notifications.clear();
    this.notificationSequenceSuppressed = true;
    this.clearRetainedImageState();
    const preserveLatestLines =
      !snapshot.usingAlternateScreen &&
      this.isFullScreenRegion(snapshot.scrollTop, snapshot.scrollBottom, snapshot.bufferRows.length);
    const restoredState = this.restoreViewportState(
      snapshot.bufferRows,
      snapshot.scrollbackRows,
      snapshot.cursorY,
      preserveLatestLines,
    );
    this.scrollback = restoredState.scrollback;
    this.buffer = restoredState.buffer;
    markUnprovenSnapshotRows(this.scrollback);
    markUnprovenSnapshotRows(this.buffer);

    this.cursorX = Math.min(this.cols - 1, Math.max(0, snapshot.cursorX));
    this.cursorY = restoredState.cursorY;
    this.applicationCursorKeys = snapshot.applicationCursorKeys;
    this.autoWrapMode = snapshot.autoWrapMode ?? true;
    this.bracketedPasteMode = snapshot.bracketedPasteMode ?? false;
    this.mouseMode =
      snapshot.mouseMode === 9 ||
      snapshot.mouseMode === 1000 ||
      snapshot.mouseMode === 1002 ||
      snapshot.mouseMode === 1003
        ? snapshot.mouseMode
        : 0;
    this.sgrMouseEncoding = snapshot.sgrMouseEncoding ?? false;
    this.cursorVisible = snapshot.cursorVisible ?? true;
    this.synchronizedOutput = snapshot.synchronizedOutput ?? false;
    this.usingAlternateScreen = snapshot.usingAlternateScreen;
    const kittyKeyboard = snapshot.kittyKeyboard;
    this.kittyKeyboardMainFlags = this.normalizeKittyKeyboardFlags(kittyKeyboard?.mainFlags);
    this.kittyKeyboardAlternateFlags = this.normalizeKittyKeyboardFlags(kittyKeyboard?.alternateFlags);
    this.kittyKeyboardMainStack = Array.isArray(kittyKeyboard?.mainStack)
      ? kittyKeyboard.mainStack
          .slice(-KITTY_KEYBOARD_STACK_LIMIT)
          .map((flags) => this.normalizeKittyKeyboardFlags(flags))
      : [];
    this.kittyKeyboardAlternateStack = Array.isArray(kittyKeyboard?.alternateStack)
      ? kittyKeyboard.alternateStack
          .slice(-KITTY_KEYBOARD_STACK_LIMIT)
          .map((flags) => this.normalizeKittyKeyboardFlags(flags))
      : [];
    this.scrollTop = Math.min(this.rows - 1, Math.max(0, snapshot.scrollTop));
    this.scrollBottom = Math.min(this.rows - 1, Math.max(this.scrollTop, snapshot.scrollBottom));

    const preserveMainScreenLatestLines =
      this.isFullScreenRegion(
        snapshot.mainScreenScrollRegion?.top ?? 0,
        snapshot.mainScreenScrollRegion?.bottom ?? Math.max(0, (snapshot.mainScreenBufferRows?.length ?? 1) - 1),
        snapshot.mainScreenBufferRows?.length ?? this.rows,
      );
    const restoredMainScreenState = this.restoreViewportState(
      snapshot.mainScreenBufferRows,
      snapshot.mainScreenScrollbackRows,
      snapshot.mainScreenCursor?.y ?? 0,
      preserveMainScreenLatestLines,
    );
    this.mainScreenBuffer = snapshot.mainScreenBufferRows ? restoredMainScreenState.buffer : null;
    this.mainScreenScrollback = restoredMainScreenState.scrollback;
    markUnprovenSnapshotRows(this.mainScreenScrollback);
    if (this.mainScreenBuffer) markUnprovenSnapshotRows(this.mainScreenBuffer);
    this.normalizeTextSizingRows(this.scrollback.concat(this.buffer));
    if (this.mainScreenBuffer) {
      this.normalizeTextSizingRows(this.mainScreenScrollback.concat(this.mainScreenBuffer));
    }
    this.mainScreenCursor = snapshot.mainScreenCursor
      ? {
          x: Math.min(this.cols - 1, Math.max(0, snapshot.mainScreenCursor.x)),
          y: restoredMainScreenState.cursorY,
        }
      : { x: 0, y: 0 };
    this.mainScreenScrollRegion = snapshot.mainScreenScrollRegion
      ? {
          top: Math.min(this.rows - 1, Math.max(0, snapshot.mainScreenScrollRegion.top)),
          bottom: Math.min(this.rows - 1, Math.max(0, snapshot.mainScreenScrollRegion.bottom)),
        }
      : { top: 0, bottom: this.rows - 1 };
    if (
      !this.restoreRuntimeImageState(
        snapshot.runtimeImageState,
        restoredState.removedTopRows,
        restoredState.scrollback.length + restoredState.buffer.length,
        restoredMainScreenState.removedTopRows,
        restoredMainScreenState.scrollback.length + restoredMainScreenState.buffer.length,
      )
    ) {
      this.clearRestoredImagePlaceholders();
    }
    this.restoreParserStreamState(snapshot);
    this.restoreOscState(snapshot);
    this.markFullBufferDirty();
    this.markAllRowsDirty();
  }

  private restoreOscState(snapshot: TerminalSnapshot) {
    this.oscTitle = sanitizeOscTitle(snapshot.oscTitle ?? '');
    if (snapshot.oscTitle !== undefined) {
      this.onOscEvent?.({ type: 'title', value: this.oscTitle });
    }

    this.oscCurrentDirectoryUri = null;
    if (snapshot.oscCurrentDirectoryUri) {
      this.handleOscCurrentDirectory(snapshot.oscCurrentDirectoryUri);
    }

    if (snapshot.oscPalette?.length === 256) {
      const palette = snapshot.oscPalette.map(normalizeOscColor);
      if (palette.every((color): color is string => color !== null)) this.paletteColors = palette;
    }

    if (snapshot.oscColors) {
      const foreground = normalizeOscColor(snapshot.oscColors.foreground);
      const background = normalizeOscColor(snapshot.oscColors.background);
      const cursor = normalizeOscColor(snapshot.oscColors.cursor);
      if (foreground && background && cursor) this.oscColors = { foreground, background, cursor };
    }

    const hyperlinkUri = snapshot.oscActiveHyperlink
      ? safeOscUri(snapshot.oscActiveHyperlink.uri)
      : null;
    const hyperlinkId = snapshot.oscActiveHyperlink?.id;
    this.activeHyperlink = hyperlinkUri &&
      (!hyperlinkId || (hyperlinkId.length <= 256 && safeOscUri(hyperlinkId)))
      ? { uri: hyperlinkUri, ...(hyperlinkId ? { id: hyperlinkId } : {}) }
      : null;

    const shell = snapshot.oscShellIntegration;
    if (
      shell &&
      ['none', 'prompt', 'command', 'output', 'finished'].includes(shell.phase) &&
      Number.isSafeInteger(shell.row) && shell.row >= 0 &&
      Number.isSafeInteger(shell.col) && shell.col >= 0 &&
      (shell.exitStatus === null ||
        (Number.isSafeInteger(shell.exitStatus) && shell.exitStatus >= 0 && shell.exitStatus <= 255))
    ) {
      this.shellIntegration = { ...shell };
    }
    this.emitOscColors();
  }

  private snapshotRowToBufferRow(snapshotRow: Cell[]): Cell[] {
    const row = this.createEmptyRow();
    const emptyStyle = this.emptyCell.style;
    for (let x = 0; x < Math.min(snapshotRow.length, this.cols); x++) {
      const source = snapshotRow[x];
      const style = this.getInternedStyle(source.style);
      if (source.char === ' ' && style === emptyStyle &&
          !source.hyperlink && !source.imagePlaceholder && !source.textSizing) continue;
      row[x] = {
        char: source.char,
        style,
        hyperlink: source.hyperlink ? { ...source.hyperlink } : undefined,
        imagePlaceholder: source.imagePlaceholder ? { ...source.imagePlaceholder } : undefined,
        textSizing: source.textSizing ? { ...source.textSizing } : undefined,
      };
    }

    return row;
  }
}
