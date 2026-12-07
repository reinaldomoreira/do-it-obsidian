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

function renderSide(base: string[], bStart: number, bEnd: number, changes: Change[]): string[] {
  if (changes.length === 0) return base.slice(bStart, bEnd);
  const result: string[] = [];
  let pos = bStart;
  for (const c of changes) {
    if (c.baseStart > pos) result.push(...base.slice(pos, c.baseStart));
    result.push(...c.replacement);
    pos = c.baseEnd;
  }
  if (pos < bEnd) result.push(...base.slice(pos, bEnd));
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
    if (g.baseStart > current) out.push(...baseLines.slice(current, g.baseStart));
    const localLines = renderSide(baseLines, g.baseStart, g.baseEnd, g.localChanges);
    const remoteLines = renderSide(baseLines, g.baseStart, g.baseEnd, g.remoteChanges);
    if (g.remoteChanges.length === 0) {
      out.push(...localLines);
    } else if (g.localChanges.length === 0) {
      out.push(...remoteLines);
    } else if (listEquals(localLines, remoteLines)) {
      out.push(...localLines);
    } else {
      hasConflicts = true;
      out.push('<<<<<<< LOCAL', ...localLines, '=======', ...remoteLines, '>>>>>>> REMOTE');
    }
    current = g.baseEnd;
  }
  if (current < baseLines.length) out.push(...baseLines.slice(current));

  return { mergedText: out.join(lineEnding(base, local, remote)), hasConflicts };
}
