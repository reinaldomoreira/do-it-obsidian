// Faithful port of packages/sync_engine/lib/src/conflict/diff3_merger.dart. The app and the plugin must
// merge the same inputs to the same text (pinned by the shared diff3_vectors.json), so keep it in lockstep.

/** Most LCS table cells one diff may allocate; a larger changed region becomes one replaced block. */
export const diff3LcsCellBudget = 250000;

export interface Diff3Result {
  mergedText: string;
  hasConflicts: boolean;
}

interface Change {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
  isLocal: boolean;
}

interface ChangeGroup {
  coordStart: number;
  coordEnd: number;
  baseStart: number;
  baseEnd: number;
  localChanges: Change[];
  remoteChanges: Change[];
}

const coordStart = (c: Change) => (c.baseStart === c.baseEnd ? 2 * c.baseStart : 2 * c.baseStart + 1);
const coordEnd = (c: Change) => (c.baseStart === c.baseEnd ? 2 * c.baseStart : 2 * c.baseEnd - 1);

// The note's own ending survives only when every input is CRLF throughout; mixed input merges to LF.
function lineEnding(base: string, local: string, remote: string): string {
  const texts = [base, local, remote];
  const anyCrlf = texts.some((t) => t.includes('\r\n'));
  const anyBareLf = texts.some((t) => /(^|[^\r])\n/.test(t));
  return anyCrlf && !anyBareLf ? '\r\n' : '\n';
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
}

/** Not `push(...lines)`: a call takes only so many arguments, and a long note has more lines than that. */
function append(to: string[], lines: string[]): void {
  for (const line of lines) to.push(line);
}

function renderSide(base: string[], bStart: number, bEnd: number, changes: Change[]): string[] {
  if (changes.length === 0) return base.slice(bStart, bEnd);
  const result: string[] = [];
  let pos = bStart;
  for (const c of changes) {
    if (c.baseStart > pos) append(result, base.slice(pos, c.baseStart));
    append(result, c.replacement);
    pos = c.baseEnd;
  }
  if (pos < bEnd) append(result, base.slice(pos, bEnd));
  return result;
}

const listEquals = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function diff(base: string[], variant: string[], isLocal: boolean): Change[] {
  const m = base.length;
  const n = variant.length;

  let prefixLen = 0;
  while (prefixLen < m && prefixLen < n && base[prefixLen] === variant[prefixLen]) prefixLen++;

  let suffixLen = 0;
  while (
    suffixLen < m - prefixLen &&
    suffixLen < n - prefixLen &&
    base[m - 1 - suffixLen] === variant[n - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const lenB = m - prefixLen - suffixLen;
  const lenV = n - prefixLen - suffixLen;
  if (lenB === 0 && lenV === 0) return [];
  if (lenB === 0) {
    return [{ baseStart: prefixLen, baseEnd: prefixLen, replacement: variant.slice(prefixLen, n - suffixLen), isLocal }];
  }
  if (lenV === 0) {
    return [{ baseStart: prefixLen, baseEnd: m - suffixLen, replacement: [], isLocal }];
  }

  const midBase = base.slice(prefixLen, m - suffixLen);
  const midVar = variant.slice(prefixLen, n - suffixLen);

  if ((lenB + 1) * (lenV + 1) > diff3LcsCellBudget) {
    return [{ baseStart: prefixLen, baseEnd: m - suffixLen, replacement: midVar, isLocal }];
  }

  const w = lenV + 1;
  const dp = new Uint32Array((lenB + 1) * w);
  for (let i = 1; i <= lenB; i++) {
    const bLine = midBase[i - 1];
    for (let j = 1; j <= lenV; j++) {
      if (bLine === midVar[j - 1]) {
        dp[i * w + j] = dp[(i - 1) * w + j - 1]! + 1;
      } else {
        const up = dp[(i - 1) * w + j]!;
        const left = dp[i * w + j - 1]!;
        dp[i * w + j] = up >= left ? up : left;
      }
    }
  }

  let i = lenB;
  let j = lenV;
  const matches: [number, number][] = [];
  while (i > 0 && j > 0) {
    if (midBase[i - 1] === midVar[j - 1]) {
      matches.push([i - 1, j - 1]);
      i--;
      j--;
    } else if (dp[(i - 1) * w + j]! >= dp[i * w + j - 1]!) {
      i--;
    } else {
      j--;
    }
  }

  const changes: Change[] = [];
  let lastB = -1;
  let lastV = -1;
  for (const [bIdx, vIdx] of matches.reverse()) {
    if (bIdx > lastB + 1 || vIdx > lastV + 1) {
      changes.push({
        baseStart: prefixLen + lastB + 1,
        baseEnd: prefixLen + bIdx,
        replacement: midVar.slice(lastV + 1, vIdx),
        isLocal,
      });
    }
    lastB = bIdx;
    lastV = vIdx;
  }
  if (lastB + 1 < lenB || lastV + 1 < lenV) {
    changes.push({
      baseStart: prefixLen + lastB + 1,
      baseEnd: prefixLen + lenB,
      replacement: midVar.slice(lastV + 1, lenV),
      isLocal,
    });
  }
  return changes;
}

/**
 * Whether [text] already has what changed from [base] to [edited]: every line added is there, every line removed is not.
 * Blank lines, or lines only moved, tell nothing. Lines are counted between the lines all three texts hold exactly once, so
 * an equal line under another heading does not pass for this one. Where such a stretch is not the edited one, and a changed
 * line repeats in it or a new line stands between other lines there, counting cannot tell whose edit it is: then merging the
 * edit into [text] must change nothing either.
 */
export function hasEdits(base: string, edited: string, text: string): boolean {
  const count = (lines: string[]) => {
    const counts = new Map<string, number>();
    for (const l of lines) counts.set(l, (counts.get(l) ?? 0) + 1);
    return counts;
  };
  const texts = [base, edited, text].map((t) => splitLines(t).filter((l) => l.trim() !== ''));
  const counts = texts.map(count);
  const anchors = texts.map((t) => t.filter((l) => counts.every((c) => c.get(l) === 1)));
  const moved = !listEquals(anchors[0]!, anchors[1]!) || !listEquals(anchors[0]!, anchors[2]!);
  const ends = new Set(moved ? [] : anchors[0]);
  const stretches = (lines: string[]) => {
    const parts: string[][] = [[]];
    for (const l of lines) if (ends.has(l)) parts.push([]); else parts[parts.length - 1]!.push(l);
    return parts;
  };
  // Undefined is the line that ends the stretch, the same one in every text.
  const sameNeighbor = (line: string, a: string[], b: string[]) => {
    const i = a.indexOf(line);
    return b.some((l, j) => l === line && (a[i + 1] === b[j + 1] || a[i - 1] === b[j - 1]));
  };
  const [was, now, there] = texts.map(stretches) as [string[][], string[][], string[][]];
  let changed = false;
  let unsure = false;
  for (let i = 0; i < was.length; i++) {
    const [old, mine, its] = [count(was[i]!), count(now[i]!), count(there[i]!)];
    const asEdited = listEquals(now[i]!, there[i]!);
    for (const l of new Set([...old.keys(), ...mine.keys()])) {
      const before = old.get(l) ?? 0;
      const after = mine.get(l) ?? 0;
      if (before === after) continue;
      const has = its.get(l) ?? 0;
      if (after > before ? has < after : has > after) return false;
      changed = true;
      if (!asEdited && (before > 1 || after > 1 || (after === 1 && !sameNeighbor(l, now[i]!, there[i]!)))) unsure = true;
    }
  }
  if (!changed || !unsure) return changed;
  return listEquals(splitLines(diff3Merge(base, edited, text).mergedText), splitLines(text));
}

/** Line-based 3-way merge of [local] and [remote] against [base]; conflicts get git-style markers. */
export function diff3Merge(base: string, local: string, remote: string): Diff3Result {
  if (local === remote) return { mergedText: local, hasConflicts: false };
  if (remote === base) return { mergedText: local, hasConflicts: false };
  if (local === base) return { mergedText: remote, hasConflicts: false };

  const baseLines = splitLines(base);
  const allChanges = [
    ...diff(baseLines, splitLines(local), true),
    ...diff(baseLines, splitLines(remote), false),
  ].sort((a, b) => coordStart(a) - coordStart(b) || coordEnd(a) - coordEnd(b));

  const groups: ChangeGroup[] = [];
  for (const change of allChanges) {
    const last = groups[groups.length - 1];
    if (last === undefined || coordStart(change) > last.coordEnd) {
      groups.push({
        coordStart: coordStart(change),
        coordEnd: coordEnd(change),
        baseStart: change.baseStart,
        baseEnd: change.baseEnd,
        localChanges: change.isLocal ? [change] : [],
        remoteChanges: change.isLocal ? [] : [change],
      });
    } else {
      last.coordEnd = Math.max(last.coordEnd, coordEnd(change));
      last.baseStart = Math.min(last.baseStart, change.baseStart);
      last.baseEnd = Math.max(last.baseEnd, change.baseEnd);
      (change.isLocal ? last.localChanges : last.remoteChanges).push(change);
    }
  }

  let hasConflicts = false;
  const out: string[] = [];
  let current = 0;
  for (const g of groups) {
    if (g.baseStart > current) append(out, baseLines.slice(current, g.baseStart));
    const localLines = renderSide(baseLines, g.baseStart, g.baseEnd, g.localChanges);
    const remoteLines = renderSide(baseLines, g.baseStart, g.baseEnd, g.remoteChanges);
    if (g.remoteChanges.length === 0) {
      append(out, localLines);
    } else if (g.localChanges.length === 0) {
      append(out, remoteLines);
    } else if (listEquals(localLines, remoteLines)) {
      append(out, localLines);
    } else {
      hasConflicts = true;
      out.push('<<<<<<< LOCAL');
      append(out, localLines);
      out.push('=======');
      append(out, remoteLines);
      out.push('>>>>>>> REMOTE');
    }
    current = g.baseEnd;
  }
  if (current < baseLines.length) append(out, baseLines.slice(current));

  return { mergedText: out.join(lineEnding(base, local, remote)), hasConflicts };
}
