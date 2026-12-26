// The plugin's only claim on a note's frontmatter is one `doit-id:` line. Everything else (other
// properties, ordering, line endings, a block that never had a doit-id) must survive byte for byte.

const OPEN = /^---[ \t]*\r?\n/;
// Lines end at LF only, as in Obsidian: `.` would also stop at CR, U+2028 and U+2029 inside a property value. A CRLF line keeps its CR.
const BLOCK = /^---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/;
// Matches any `doit-id:` line, valid or not: a malformed one must still be replaced and stripped, never left behind.
const ID_LINE = /^doit-id:[ \t]*([^\r\n]*?)[ \t]*\r?\n?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: string): boolean => UUID.test(v);

/** The canonical (lower-case) UUID in [v], or null for anything else: the one gate between a file's text and the API. */
export function normalizeDoitId(v: unknown): string | null {
  return typeof v === 'string' && isUuid(v.trim()) ? v.trim().toLowerCase() : null;
}

interface Block {
  /** Everything from the opening `---` through the closing line. */
  whole: string;
  open: string;
  /** Property lines, each with its line ending. */
  lines: string[];
  close: string;
}

function parse(text: string): Block | null {
  const m = BLOCK.exec(text);
  if (!m) return null;
  const open = OPEN.exec(text)![0];
  const body = m[1]!;
  return { whole: m[0], open, lines: body.match(/[^\n]*\n/g) ?? [], close: m[0].slice(open.length + body.length) };
}

export function readDoitId(text: string): string | null {
  for (const line of parse(text)?.lines ?? []) {
    const m = ID_LINE.exec(line);
    if (m) return normalizeDoitId(m[1]!.replace(/^["']|["']$/g, ''));
  }
  return null;
}

/**
 * Text without its `doit-id` line. A block left with no properties disappears with its trailing newline.
 * shortcut: a block that was empty before a doit-id was added also disappears, so strip(with(t)) differs
 * from t only for an originally empty `---\n---` block.
 */
export function stripDoitId(text: string): string {
  const block = parse(text);
  if (!block || !block.lines.some((l) => ID_LINE.test(l))) return text;
  const lines = block.lines.filter((l) => !ID_LINE.test(l));
  const rest = text.slice(block.whole.length);
  return lines.length === 0 ? rest : block.open + lines.join('') + block.close + rest;
}

/** A file this plugin was writing when the app or the device stopped, cut in or right after its `doit-id` line. */
export const isCutInId = (text: string): boolean => /^---\r?\ndoit-id: [0-9a-f-]*(\r?\n-{0,2})?$/.test(text);

/** What follows the properties of [text]. */
export const withoutProperties = (text: string): string => text.slice(parse(text)?.whole.length ?? 0);

/** Text with `doit-id: <id>` in its frontmatter (created when missing, replaced when present). */
export function withDoitId(text: string, id: string): string {
  const block = parse(text);
  if (!block) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return `---${eol}doit-id: ${id}${eol}---${eol}${text}`;
  }
  const eol = block.open.endsWith('\r\n') ? '\r\n' : '\n';
  const at = block.lines.findIndex((l) => ID_LINE.test(l));
  const lines = [...block.lines];
  if (at >= 0) lines[at] = `doit-id: ${id}${eol}`;
  else lines.push(`doit-id: ${id}${eol}`);
  return block.open + lines.join('') + block.close + text.slice(block.whole.length);
}
