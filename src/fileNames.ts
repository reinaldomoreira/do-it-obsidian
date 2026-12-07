// Port of MarkdownExportService.sanitizeFileName
// (packages/app_shell/lib/src/features/notes/export/markdown_export_service.dart) plus the characters
// Obsidian forbids in links and headings: `# ^ [ ] |`.

const WINDOWS_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

// Same caps as the Dart helper: ZIP/OS entries over 255 bytes fail, and the byte cap leaves room for " (n).md".
const MAX_NAME_RUNES = 120;
const MAX_NAME_BYTES = 200;

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

function capLength(name: string): string {
  const runes = Array.from(name).slice(0, MAX_NAME_RUNES);
  while (utf8Length(runes.join('')) > MAX_NAME_BYTES) runes.pop();
  return runes.join('');
}

export function sanitizeFileName(name: string, fallback = 'untitled'): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what a file name must lose
  let clean = name.replace(/[\\/:*?"<>|\x00-\x1F\x7F#^[\]]/g, '_').trim();
  clean = capLength(clean).replace(/[. ]+$/, '');
  if (clean === '') clean = fallback;
  if (WINDOWS_RESERVED.has(clean.toUpperCase())) clean += '_';
  return clean;
}

/** [base], else `base (1)`, `base (2)`, ... the Dart collision format; [taken] decides what counts as used. */
export function uniqueName(base: string, taken: (candidate: string) => boolean): string {
  let name = base;
  for (let n = 1; taken(name); n++) name = `${base} (${n})`;
  return name;
}
