// Must match packages/domain/test/fixtures/content_limits.json (pinned by test/limits.test.ts).
export const NOTE_TITLE_MAX = 500;
export const NOTE_CONTENT_MAX = 1_000_000;
export const NAME_MAX = 200;
export const NOTEBOOK_MAX_DEPTH = 10;

/** Length in Unicode code points, the unit the server's limits count (not UTF-16 units). */
export const codePoints = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};
