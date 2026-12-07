// Port of alexa/src/tasks/orderKey.ts (the append-after path only), which ports
// packages/sync_engine/lib/src/ordering/. Keys from every side interleave in the same column, so don't
// change the alphabet or the midpoint rule without changing the Dart helper in lockstep.

/** Base62 digits in ascending code-unit order, so string comparison matches numeric comparison. */
const base62Digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const base62Radix = 62;

function base62IndexOf(ch: string): number {
  const i = base62Digits.indexOf(ch);
  if (i < 0) throw new Error(`not a base62 digit: ${ch}`);
  return i;
}

function base62DigitAt(value: number): string {
  const ch = base62Digits[value];
  if (ch === undefined) throw new Error(`out of base62 range: ${value}`);
  return ch;
}

/**
 * A base62 key that sorts strictly after [prev] (null = empty). Steps the first digit up by one (halving
 * the gap to the alphabet's end would add a character every ~6 appends); a maximal 'z' has no digit after
 * it, so it is kept and the key descends one position.
 */
export function keyAfter(prev: string | null): string {
  const lower = prev ?? '';
  let result = '';
  for (let i = 0; ; i++) {
    if (i >= lower.length) return result + base62DigitAt(base62Radix / 2);
    const lo = base62IndexOf(lower[i]!);
    if (lo < base62Radix - 1) return result + base62DigitAt(lo + 1);
    result += base62DigitAt(lo);
  }
}

/** Matches sync_engine's OrderKey.defaultJitterLen. */
const defaultJitterLen = 3;

/** Appends after [prev] with random jitter digits so concurrent inserts interleave instead of colliding. */
export function orderKeyAfter(prev: string | null, random: () => number = Math.random): string {
  let key = keyAfter(prev);
  for (let i = 0; i < defaultJitterLen; i++) {
    // The last digit is never '0': a key ending in '0' has no key between it and its zero-extension.
    const digit =
      i === defaultJitterLen - 1
        ? 1 + Math.floor(random() * (base62Radix - 1))
        : Math.floor(random() * base62Radix);
    key += base62DigitAt(Math.min(base62Radix - 1, digit));
  }
  return key;
}

/** The greatest key, or null for none: what a new row is placed after. */
export const maxKey = (keys: string[]): string | null => keys.reduce<string | null>((m, k) => (m === null || k > m ? k : m), null);
