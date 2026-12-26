// Converts a note body between the app's form (`{{task:ID}}`, `{{note:ID}}`) and the vault's form
// (Obsidian links). Token syntax and the "code is not a token" rule mirror
// packages/domain/lib/src/notes/note_token_parser.dart (pinned by packages/domain/test/fixtures/note_token_ids.json);
// attachment lines are never touched.

import type { SyncData } from './state';

export interface LinkContext {
  /** Inner text for `[[...]]` when the note is synced into this vault, else null. */
  linkFor(noteId: string): string | null;
  noteTitle(id: string): string | null;
  taskTitle(id: string): string | null;
  /** Note id of the synced file a plain wiki link resolves to, else null. */
  resolve(linktext: string): string | null;
}

const ID = '[0-9a-fA-F-]{36}';
// The label excludes `[` as the Dart parser's does: otherwise an unclosed `[` earlier on the line swallows a token into it (and backtracks quadratically).
const ATTACHMENT = String.raw`!?\[[^\[\]\r\n]*\]\(attachment:${ID}\)`;

type Range = [start: number, end: number];

/** Port of NoteTokenParser._findCodeRanges: fenced blocks first, then inline backtick spans outside them. */
function findCodeRanges(md: string): Range[] {
  const ranges: Range[] = [];
  const len = md.length;

  let pos = 0;
  let inFence = false;
  let fenceStart = 0;
  let fenceChar = '';
  let fenceLen = 0;
  while (pos < len) {
    const lineStart = pos;
    const nl = md.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl + 1;
    const trimmed = md.slice(lineStart, lineEnd).trimStart();
    const leading = lineEnd - lineStart - trimmed.length;
    if (!inFence) {
      if (leading <= 3 && (trimmed.startsWith('```') || trimmed.startsWith('~~~'))) {
        const ch = trimmed[0]!;
        let count = 0;
        while (count < trimmed.length && trimmed[count] === ch) count++;
        if (ch !== '`' || !trimmed.slice(count).includes('`')) {
          inFence = true;
          fenceStart = lineStart;
          fenceChar = ch;
          fenceLen = count;
        }
      }
    } else if (leading <= 3 && trimmed.startsWith(fenceChar.repeat(fenceLen))) {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count++;
      if (trimmed.slice(count).trim() === '') {
        inFence = false;
        ranges.push([fenceStart, lineEnd]);
      }
    }
    pos = lineEnd;
  }
  if (inFence) ranges.push([fenceStart, len]);

  const gaps: Range[] = [];
  let cur = 0;
  for (const [s, e] of [...ranges]) {
    if (s > cur) gaps.push([cur, s]);
    cur = e;
  }
  if (cur < len) gaps.push([cur, len]);

  for (const [start, limit] of gaps) {
    let i = start;
    while (i < limit) {
      if (md[i] !== '`') {
        i++;
        continue;
      }
      let count = 1;
      while (i + count < limit && md[i + count] === '`') count++;
      const openerEnd = i + count;
      const ticks = '`'.repeat(count);
      let closeIdx = openerEnd;
      let found = false;
      while (closeIdx < limit) {
        const next = md.indexOf(ticks, closeIdx);
        if (next === -1 || next >= limit) break;
        const before = next > openerEnd && md[next - 1] === '`';
        const after = next + count < limit && md[next + count] === '`';
        if (!before && !after) {
          ranges.push([i, next + count]);
          i = next + count;
          found = true;
          break;
        }
        closeIdx = next + 1;
        while (closeIdx < limit && md[closeIdx] === '`') closeIdx++;
      }
      if (!found) i = openerEnd;
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Replaces each [pattern] match outside code; [fn] returning null keeps the match. */
function replaceOutsideCode(text: string, pattern: RegExp, fn: (m: RegExpExecArray) => string | null): string {
  if (text === '') return text;
  // Sorted and apart, like the matches, so one pass over both is enough.
  const code = findCodeRanges(text);
  let next = 0;
  const inCode = (s: number, e: number) => {
    while (next < code.length && code[next]![1] <= s) next++;
    return next < code.length && code[next]![0] < e;
  };
  let out = '';
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const start = m.index;
    const end = start + m[0].length;
    const replacement = inCode(start, end) ? null : fn(m);
    if (replacement === null) continue;
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

// The attachment alternative comes first so a token typed inside an attachment label stays part of it.
const APP_TOKENS = new RegExp(String.raw`(${ATTACHMENT})|\{\{(task|note):(${ID})\}\}`, 'g');

// Backticks would pair with a later one and turn the link into a code span; brackets and backslashes end the label.
const escapeLabel = (s: string) => s.replace(/\r?\n/g, ' ').replace(/`/g, "'").replace(/[\\[\]]/g, '\\$&');

export function toVault(content: string, ctx: LinkContext): string {
  return replaceOutsideCode(content, APP_TOKENS, (m) => {
    if (m[1] !== undefined) return null;
    const id = m[3]!;
    let slashes = 0;
    while (content[m.index - 1 - slashes] === '\\') slashes++;
    // An odd backslash would escape the `[` of a doit link, and an open `[` earlier on the line would then take the text up to here as its label.
    const escaped = slashes % 2 === 1;
    if (m[2] === 'task') return escaped ? null : `[${escapeLabel(ctx.taskTitle(id) ?? id)}](doit://task/${id})`;
    const link = ctx.linkFor(id);
    // A backtick would pair with a later one and turn the link into a code span; `# | [ ]` end or split the `[[...]]` that toDoit
    // reads back; after a `!` it would be an embed.
    return link !== null && !/[`#|[\]]/.test(link) && content[m.index - 1] !== '!' ? `[[${link}]]` : escaped ? null : `[${escapeLabel(ctx.noteTitle(id) ?? id)}](doit://note/${id})`;
  });
}

// The label excludes an unescaped `[` for the same reason as ATTACHMENT; `escapeLabel` escapes the ones written here.
const VAULT_LINKS = new RegExp(
  String.raw`(${ATTACHMENT})|\[(?:[^\[\]\\\r\n]|\\.)*\]\(doit://(task|note)/(${ID})\)|(!)?\[\[([^\[\]|#\r\n]+)\]\]`,
  'g',
);

export function toDoit(text: string, ctx: LinkContext): string {
  return replaceOutsideCode(text, VAULT_LINKS, (m) => {
    if (m[1] !== undefined) return null;
    if (m[2] !== undefined) return `{{${m[2]}:${m[3]}}}`;
    if (m[4] !== undefined) return null; // an embed, not a link
    const id = ctx.resolve(m[5]!);
    return id === null ? null : `{{note:${id}}}`;
  });
}

/** The label each `doit://task` link of a vault [text] shows, by task id; one that is only the id says nothing. */
export function taskLabels(text: string): Map<string, string> {
  const labels = new Map<string, string>();
  replaceOutsideCode(text, VAULT_LINKS, (m) => {
    const label = m[2] === 'task' ? m[0].slice(1, m[0].lastIndexOf('](')).replace(/\\([\\[\]])/g, '$1') : '';
    if (label !== '' && label !== m[3]) labels.set(m[3]!, label);
    return null;
  });
  return labels;
}

/** Ids of the `{{task:ID}}` or `{{note:ID}}` tokens in [content], ignoring code (the app's NoteTokenParser.extractTaskIds). */
export function idsIn(content: string, kind: 'task' | 'note'): Set<string> {
  const ids = new Set<string>();
  replaceOutsideCode(content, APP_TOKENS, (m) => {
    if (m[2] === kind) ids.add(m[3]!);
    return null;
  });
  return ids;
}

/**
 * The one note among [ids] that a plain `[[linktext]]` names by one of its paths ([pathsOf], with `.md`), whole or as its
 * end; else null. For a link whose target has no file the vault resolves: only a note the source already linked may be
 * meant, so a link typed to a name never binds to some other, older note of that name.
 */
export function linkedByPath(linktext: string, ids: Iterable<string>, pathsOf: (id: string) => string[]): string | null {
  const want = linktext.toLowerCase();
  const names = (p: string) => { const q = p.replace(/\.md$/i, '').toLowerCase(); return q === want || q.endsWith(`/${want}`); };
  const hits = [...ids].filter((id) => pathsOf(id).some(names));
  return hits.length === 1 ? hits[0]! : null;
}

/** As [linkedByPath], for the notes tracked here, also by the names their files had before, unless [base], the last synced text, held the link as plain text. */
export function linkedByOldName(linktext: string, base: string, ids: Iterable<string>, data: SyncData): string | null {
  const plain = base.includes(`[[${linktext}]]`);
  return linkedByPath(linktext, ids, (id) => { const n = data.notes[id]; return n ? [n.path, ...(plain ? [] : n.aliases ?? [])] : []; });
}

/**
 * The note of a removed pair (see `SyncData.forgottenNotes`) that a [[linktext]] of a note already meant, whatever its file
 * became since: else the link would upload as plain text, or as one to another note, for everyone who reads that note.
 */
export function linkedForgotten(linktext: string, base: string, ids: Iterable<string>, data: SyncData): string | null {
  const { forgottenNotes } = data;
  if (!forgottenNotes || base.includes(`[[${linktext}]]`)) return null;
  const hit = linkedByPath(linktext, ids, (id) => {
    const n = data.notes[id];
    if (n) return [n.path];
    const f = forgottenNotes[id];
    return f ? [f.path, ...(f.aliases ?? [])] : [];
  });
  return hit !== null && data.notes[hit] === undefined ? hit : null;
}

/**
 * The note among [ids] that a `[[name]]` with no folder already meant. Obsidian sends a name two files share to the one it
 * ranks first, so a file that appears elsewhere would silently point the link at another note, or at none. A link by path
 * says which file it means, so it is left to the vault, and so is a name that [base], the last synced text, already held as
 * plain text: there it meant a file that does not sync.
 */
export function linkedByName(linktext: string, base: string, ids: Iterable<string>, pathOf: (id: string) => string | undefined): string | null {
  return linktext.includes('/') || base.includes(`[[${linktext}]]`) ? null : linkedByPath(linktext, ids, (id) => [pathOf(id) ?? '']);
}
