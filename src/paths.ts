// Vault paths are '/'-separated and relative. Desktop file systems ignore case, so name comparisons use `lower`.
export const lower = (s: string): string => s.toLowerCase();
export const dirname = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));
export const basename = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
export const join = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);
/** File name without its `.md`. */
export const stem = (path: string): string => basename(path).replace(/\.md$/i, '');
export const isUnder = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);
/** [path] with its leading [from] folder replaced by [to] (a renamed or moved folder); other paths are returned as they are. */
export const rebase = (path: string, from: string, to: string): string => (isUnder(path, from) ? to + path.slice(from.length) : path);
/** What Obsidian's normalizePath does to a name besides slashes: no-break spaces become spaces, text becomes NFC. The vault keeps only this form. */
export const vaultForm = (s: string): string => s.normalize('NFC').replace(/[\u00A0\u202F]/g, ' ');
/** Shallower folders first, then by name: parents before children. */
export const byDepthThenName = (a: string, b: string): number => a.split('/').length - b.split('/').length || (a < b ? -1 : 1);

/**
 * True when [name] is [sanitized] or the collision form `sanitized (n)`. A truncated, sanitized or
 * de-duplicated name is not a rename, so it must never be written back as a title or notebook name.
 * Which device gave a number, and what held the plain name then, cannot be known later or on another device, so any number
 * up to 999 counts. A larger one (a year) or a leading zero is the user's: `uniqueName` counts up from 1 and would need a
 * thousand notes of one name in the folder. [known]: the name this device already tracks, which is no rename whatever its number.
 */
export function isDerivedName(name: string, sanitized: string, known?: string): boolean {
  if (name === sanitized) return true;
  return name.startsWith(`${sanitized} (`) && (name === known ? /^\d+\)$/ : /^[1-9]\d{0,2}\)$/).test(name.slice(sanitized.length + 2));
}
