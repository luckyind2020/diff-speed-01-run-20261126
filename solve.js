// FastDiff — a fast drop-in for makefun-diff 1.0.0 (MIT, make.fun's own line diff).
//
// It returns exactly the answer makefun-diff 1.0.0 returns for every input:
// the same lines, the same Myers greedy edit script (common prefix, then
// common suffix, then the greedy search that keeps on each diagonal the path
// reaching furthest into the old text and takes the deletion when a deletion
// and an insertion reach the same point, never moves past either text's end,
// prunes no edge diagonal, and follows every run of equal lines as far as it
// goes), and the same patch text. Only the machinery is different:
//
//   * Lines are cut with indexOf/slice, so each line is a view of its text
//     instead of a fresh copy, and then interned to small integers, so every
//     equality test in the search is one integer compare.
//   * The search keeps no path objects at all: for each edit distance d it
//     keeps one Int32Array row of the furthest old-line count reached on each
//     diagonal, and the rows are all the walk-back needs to rebuild the
//     script. That removes the reference's per-cell allocations, which were
//     almost all of its time: the snakes it follows are nearly always empty
//     (about 0.004 lines per cell on the practice set), so the search is
//     pure per-cell overhead, and this version pays only a few integer ops
//     per cell.
//
// No dependency, no I/O, no network. `run(input)` returns makefun-diff's
// answer for one case's input { old, new }, two strings.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, as small integers. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines, each with its "\n" (the last one without, when the text
 * does not end in one). Built with indexOf/slice so the lines stay views of
 * the text instead of copies of it.
 */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) break;
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Both texts' lines interned to small integers, one shared table, so equal
 * lines in the two texts share one id and every equality test in the search
 * is a single integer compare. Returns the two id arrays.
 */
function intern(aLines, bLines) {
  const table = new Map();
  const a = new Uint32Array(aLines.length);
  const b = new Uint32Array(bLines.length);
  let next = 0;
  for (let i = 0; i < aLines.length; i++) {
    const s = aLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = next++;
      table.set(s, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const s = bLines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = next++;
      table.set(s, id);
    }
    b[i] = id;
  }
  return { a, b };
}

/**
 * Myers's greedy search on the middle slices a[p .. p+N) and b[p .. p+M),
 * as integer ids, returning the edit script's runs in order. The rows are
 * the furthest old-line count reached on each diagonal after each edit
 * distance: row d holds diagonals -d..d at index k+d+2, with -1 in the two
 * padding slots at each end (diagonals no path can be on) and -1 for a
 * diagonal whose both candidates were impossible. A candidate is a deletion
 * when the (d-1)-path on diagonal k-1 can give one more old line, and an
 * insertion when the (d-1)-path on diagonal k+1 can give one more new line;
 * the deletion wins when both reach the same point, exactly as the
 * reference's tie-break. The first diagonal to reach both ends ends the
 * search, in the same k order the reference checks them.
 */
function myersRuns(a, b, p, N, M) {
  const rows = [];
  // d = 0: the snake from the first lines, on diagonal 0.
  const row0 = new Int32Array(5);
  row0[0] = -1;
  row0[1] = -1;
  row0[3] = -1;
  row0[4] = -1;
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[p + x] === b[p + y]) {
    x++;
    y++;
  }
  row0[2] = x;
  rows.push(row0);
  if (x >= N && y >= M) return { rows, D: 0, kf: 0 };

  const maxD = N + M;
  for (let d = 1; d <= maxD; d++) {
    const prev = rows[d - 1];
    const cur = new Int32Array(2 * d + 5);
    cur[0] = -1;
    cur[1] = -1;
    cur[2 * d + 3] = -1;
    cur[2 * d + 4] = -1;
    for (let k = -d; k <= d; k += 2) {
      // The (d-1)-paths on diagonals k-1 (deletion) and k+1 (insertion).
      const v1 = prev[k + d];
      const v2 = prev[k + d + 2];
      // How far into the old text each candidate reaches; -2 when it cannot
      // move at all (no path there, or past the end of its text).
      let xd = -2;
      let xi = -2;
      if (v1 >= 0 && v1 < N) xd = v1 + 1;
      if (v2 >= 0 && v2 - k - 1 < M) xi = v2;
      if (xd < 0 && xi < 0) {
        cur[k + d + 2] = -1;
        continue;
      }
      let xx = xd >= xi ? xd : xi;
      let yy = xx - k;
      // The snake: every run of lines equal in both, as far as it goes.
      while (xx < N && yy < M && a[p + xx] === b[p + yy]) {
        xx++;
        yy++;
      }
      cur[k + d + 2] = xx;
      if (xx >= N && yy >= M) {
        rows.push(cur);
        return { rows, D: d, kf: k };
      }
    }
    rows.push(cur);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * The edit script's runs, rebuilt from the search's rows. Walking back from
 * the first diagonal that reached both ends, each step replays the same
 * choice the forward search made (deletion when its reach is at least the
 * insertion's), then the snake that followed it; consecutive edits of one
 * kind with no kept line between them are one run, as the reference's path
 * components are.
 */
function walkBack(rows, D, kf, N, M) {
  const rev = [];
  let k = kf;
  for (let d = D; d >= 1; d--) {
    const prev = rows[d - 1];
    const cur = rows[d];
    const v1 = prev[k + d];
    const v2 = prev[k + d + 2];
    let xd = -2;
    let xi = -2;
    if (v1 >= 0 && v1 < N) xd = v1 + 1;
    if (v2 >= 0 && v2 - k - 1 < M) xi = v2;
    if (xd < 0 && xi < 0) throw new Error('makefun-diff: the walk-back lost its path');
    const del = xd >= xi;
    const xpre = del ? xd : xi;
    const snake = cur[k + d + 2] - xpre;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([del ? DELETE : INSERT, 1]);
    k = del ? k - 1 : k + 1;
  }
  const first = rows[0][2];
  if (first > 0) rev.push([KEEP, first]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, and "%" on a line of its own when it had no newline. */
function pushWritten(out, op, line) {
  out.push(op);
  out.push(line);
  if (!line.endsWith('\n')) out.push('\n%\n');
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const { a, b } = intern(aLines, bLines);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  const { rows, D, kf } = myersRuns(a, b, prefix, N, M);
  const midRuns = walkBack(rows, D, kf, N, M);
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushWritten(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) pushWritten(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) pushWritten(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushWritten(out, '=', aLines[at]);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
