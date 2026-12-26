// Must match packages/domain/test/fixtures/content_limits.json (pinned by test/limits.test.ts).
export const NOTE_TITLE_MAX = 500;
export const NOTE_CONTENT_MAX = 1_000_000;
export const NAME_MAX = 200;
export const NOTEBOOK_MAX_DEPTH = 10;

/** Postgres text cannot hold NUL, so the server refuses such a note; a file saved as UTF-16 is full of them. */
export const storable = (s: string): boolean => !s.includes('\u0000');

/** Length in Unicode code points, the unit the server's limits count (not UTF-16 units). */
export const codePoints = (s: string): number => [...s].length;
