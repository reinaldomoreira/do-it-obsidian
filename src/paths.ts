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
/** Shallower folders first, then by name: parents before children. */
export const byDepthThenName = (a: string, b: string): number => a.split('/').length - b.split('/').length || (a < b ? -1 : 1);

/**
 * True when [name] is [sanitized] or the collision form `sanitized (n)`. A truncated, sanitized or
 * de-duplicated name is not a rename, so it must never be written back as a title or notebook name.
 */
export function isDerivedName(name: string, sanitized: string): boolean {
  if (name === sanitized) return true;
  return name.startsWith(`${sanitized} (`) && /^\d+\)$/.test(name.slice(sanitized.length + 2));
}
