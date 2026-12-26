// Mirrors packages/data/lib/src/sync/note_sync_ids.dart: both sides must derive the same ids for the
// same inputs so offline devices (and this plugin) converge on one row instead of minting duplicates.

const OID_NAMESPACE = '6ba7b812-9dad-11d1-80b4-00c04fd430c8';

export type RandomBytes = (n: number) => Uint8Array;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function formatUuid(b: Uint8Array): string {
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUIDv7: 48-bit millisecond timestamp, then 74 random bits. Clock and randomness are injected. */
export function uuidv7(nowMs: number, random: RandomBytes): string {
  const b = new Uint8Array(16);
  let ms = nowMs;
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b.set(random(10), 6);
  b[6] = 0x70 | (b[6]! & 0x0f);
  b[8] = 0x80 | (b[8]! & 0x3f);
  return formatUuid(b);
}

const uuidBytes = (id: string): Uint8Array =>
  Uint8Array.from(id.replace(/-/g, '').match(/../g)!, (x) => parseInt(x, 16));

/** RFC 4122 name-based UUID (SHA-1), name encoded as UTF-8 like the Dart `uuid` package. */
export async function uuidv5(name: string, namespace: string = OID_NAMESPACE): Promise<string> {
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(16 + nameBytes.length);
  input.set(uuidBytes(namespace));
  input.set(nameBytes, 16);
  const b = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  b[6] = 0x50 | (b[6]! & 0x0f);
  b[8] = 0x80 | (b[8]! & 0x3f);
  return formatUuid(b);
}

export const noteTaskId = (noteId: string, taskId: string): Promise<string> => uuidv5(`note_task:${noteId}:${taskId}`);

export const noteConflictId = (noteId: string, baseCapturedAt: string, content: string): Promise<string> =>
  uuidv5(`note_conflict:${noteId}:${baseCapturedAt}:${content}`);

/** Plugin-only: the id a file gets when the one it carries belongs to a row we cannot see. Deterministic, so a retry after a crash reuses it. */
export const noteReidId = (foreignId: string, content: string): Promise<string> => uuidv5(`note_reid:${foreignId}:${content}`);

/** Plugin-only: how the ids of a note's copies end, so that any device can tell which note a copy came from. */
export const copyMark = async (noteId: string): Promise<string> => (await uuidv5(`note_copy:${noteId}`)).slice(24);

/** Tells whether a file still has the text it had, without keeping the text. */
export const textHash = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');
