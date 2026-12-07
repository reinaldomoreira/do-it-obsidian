// Converts a note body between the app's form (`{{task:ID}}`, `{{note:ID}}`) and the vault's form
// (Obsidian links). Token syntax and the "code is not a token" rule mirror
// packages/domain/lib/src/notes/note_token_parser.dart; attachment lines are never touched.

export interface LinkContext {
  /** Inner text for `[[...]]` when the note is synced into this vault, else null. */
  linkFor(noteId: string): string | null;
  noteTitle(id: string): string | null;
  taskTitle(id: string): string | null;
  /** Note id of the synced file a plain wiki link resolves to, else null. */
  resolve(linktext: string): string | null;
}

const ID = '[0-9a-fA-F-]{36}';
const ATTACHMENT = String.raw`!?\[[^\]\r\n]*\]\(attachment:${ID}\)`;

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
  const code = findCodeRanges(text);
  const inCode = (s: number, e: number) => code.some(([cs, ce]) => cs < e && ce > s);
  let out = '';
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const start = m.index!;
    const end = start + m[0].length;
    const replacement = inCode(start, end) ? null : fn(m as RegExpExecArray);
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
    if (m[2] === 'task') return `[${escapeLabel(ctx.taskTitle(id) ?? id)}](doit://task/${id})`;
    const link = ctx.linkFor(id);
    // A backtick in a wiki link would pair with a later one and turn the link into a code span.
    return link !== null && !link.includes('`') ? `[[${link}]]` : `[${escapeLabel(ctx.noteTitle(id) ?? id)}](doit://note/${id})`;
  });
}

const VAULT_LINKS = new RegExp(
  String.raw`(${ATTACHMENT})|\[(?:[^\]\\\r\n]|\\.)*\]\(doit://(task|note)/(${ID})\)|(!)?\[\[([^\[\]|#\r\n]+)\]\]`,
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

/** Ids of the `{{task:ID}}` or `{{note:ID}}` tokens in [content], ignoring code (the app's NoteTokenParser.extractTaskIds). */
export function idsIn(content: string, kind: 'task' | 'note'): Set<string> {
  const ids = new Set<string>();
  replaceOutsideCode(content, APP_TOKENS, (m) => {
    if (m[2] === kind) ids.add(m[3]!);
    return null;
  });
  return ids;
}
