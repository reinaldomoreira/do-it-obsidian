import type { Cursor } from './api';
import { dirname, isUnder, rebase } from './paths';

// base content lives in BaseStore
export interface NoteState {
  path: string; baseCapturedAt: string; title: string; version: number; notebookId: string; trashed: boolean;
  /** The task links of the last upload did not all land: a later run writes them again. */
  linksPending?: boolean;
  /** Trashed because the server no longer shows the row (purged or hidden): never retried, unlike a trash the user can undo. */
  missing?: true;
  /** Lower-cased link texts this note's file used to have, so a `[[Old]]` that Obsidian did not update still maps to it. */
  aliases?: string[];
  /** The id, unknown to this account, that the file still holds because the vault refused to write this note's own. */
  carries?: string;
  /** The file's text an upload with no answer yet came from: the next run can tell whether do-it has it. */
  sent?: string;
  /** With [sent]: do-it's text it was merged with, when that had changed too. What went up is the merge of the two. */
  onto?: string;
  /** The last run found this file's edits overlapping do-it's in a vault other devices use: a conflict copy is made if the next one still does. */
  overlap?: true;
  /** The other notebook, mostly one of its notebook's name, whose folder holds the file. It stays no move of the user's when one of the two is renamed or moved. */
  twin?: string;
  /** Its path follows a folder a run took for its notebook's, and no run compared the file there since: it may be an older copy. */
  guess?: true;
  /** Where a rename event of Obsidian put the file, until the next run: the user moved it, and not the vault sync. */
  movedTo?: string;
  /** The notebook that folder was then, if any. */
  movedInto?: string;
  /** While it is not clear whether the user moved the file into the folder of another notebook: that notebook, where the file is, and since when (ms). */
  unsure?: { in: string; at: string; since: number };
  /** The notebook whose folder the plugin took the file out of, since no one could tell whether the user had moved it there. Coming again, the file stays. */
  undone?: string;
  /** The notebooks it was in before, the last ones: another device that is behind can bring its file back there. */
  left?: string[];
  /** When this device last gave a copy of its file an id of its own (ms): its delete waits a while after that. */
  copiedAt?: number;
  /** The last of those copies, by their ids, which were not at the note's own path. */
  copyIds?: string[];
  /** Copies of its file, by path, with the hash of their text (or the text itself), that were in the vault when do-it trashed the note: they are not its file put back. */
  copies?: Record<string, string>;
  /** The `⚠` file that holds the file's [text], which may not be uploaded, until do-it's text could be written into the note's own file. */
  kept?: { path: string; text: string };
}
/**
 * The state of a file with no last synced text here, whose comparison with do-it's row has not ended (the run was cut, the
 * user typed on, the text cannot go up). It must start over from the row: with its empty base the file would read as the
 * user's rewrite of the note and replace do-it's text.
 */
export const unsettled = (s: NoteState): boolean => !s.trashed && s.baseCapturedAt === '';
export interface NotebookState {
  folder: string; name: string;
  /** The parent the viewer could read at the last sync (see roots.ts), not the raw `parent_id`: a parent that becomes readable or hidden is a do-it move. */
  parentId: string | null;
  version: number;
  /** Folder of its tree parent when it last synced, null for a pair root: a selection that places it elsewhere starts it over. */
  parentFolder?: string | null;
  /** The notebook whose folder its own is in, while that is no move: it had the name and place of the parent (see `twins`). */
  twin?: string;
  /** The names it had before, the last ones: another device can still have its folder under one. */
  oldNames?: string[];
  /** Its folder was not in the vault at the end of the last run: another folder may take the name. */
  gone?: true;
  /** The folder was there and matched by its name, its place or its notes. The plugin did not make it, Obsidian told of no rename and the user did not tick it. False once the user confirmed it, until a note of the notebook is in it again, or those that were in it are elsewhere. */
  guess?: boolean;
  /** When other people read it: notes that had a path in its folder at the end of the last run but no file there, or the other way round. Only others tell that the folder is another one since. */
  away?: string[];
  /** Obsidian saw the user move its folder to another one, and do-it does not have it there yet. */
  dragged?: true;
}
export type ForgottenNote = Pick<NoteState, 'path' | 'title' | 'aliases'>;
export interface SyncData {
  notes: Record<string, NoteState>;
  notebooks: Record<string, NotebookState>;
  cursor: Cursor | null;
  /** Notebooks synced at the end of the last run: the ones not in it need a full fetch of their notes. */
  syncedNotebooks: string[];
  lastSync: string | null;
  lastError: string | null;
  /** Lower-cased new local folder → the notebook id planned for it, kept until the insert is confirmed. */
  pendingFolders?: Record<string, string>;
  /** New files, by the id written into them before their upload, kept until do-it confirmed it: an id do-it does not know is then this plugin's own. */
  pendingNotes?: Record<string, string>;
  /** Lower-cased folders a re-point left behind: their old files stay but never sync, and their names never become new notebooks. */
  retiredFolders?: string[];
  /** Lower-cased paths of the stale copies a retired folder held when it was retired: a file that arrives there later was moved by the user, not left behind. */
  retiredFiles?: string[];
  /** Notes whose missing file was held back by the mass-delete breaker at the last run. */
  heldDeletes?: string[];
  /** Notes do-it moved into a ticked notebook whose state is still on the old one (a blocked move-in): the only ones the next run re-reads. Absent: read every tracked note of an unticked notebook once. */
  movedInPending?: string[];
  /** Notes whose newer do-it row a run fetched but did not apply (their file was away, a delete was held, the text was too long): read again by id, since the cursor has passed them. */
  unappliedRows?: string[];
  /** Folders the vault refused to rename or move at the last run, so the notice is not repeated on every run until they move. */
  failedMoves?: string[];
  /** Folders the vault could not create at the last run (a name this platform refuses), so the notice is not repeated on every run. */
  failedFolders?: string[];
  /** Files the vault refused to read or write at the last run, so the notice is not repeated on every run until they work. */
  failedFiles?: string[];
  /** By path, files the last run did not send to this notebook: other people read it, and only a guess says that the folder is its own (see `NotebookState.guess`). */
  keptFiles?: Record<string, string>;
  /** Files the vault could not finish creating, each with the start of its text up to the end of its properties: one that holds less than that is this plugin's to finish, not a new note. */
  halfMade?: Record<string, string>;
  /** Lower-cased new folders skipped because they only hold copies of notes that sync elsewhere, announced once each. */
  notifiedCopyFolders?: string[];
  /** Notes of unticked notebooks whose file is in a synced folder, announced once each while it is there. */
  notifiedUnticked?: string[];
  /** Lower-cased paths of the copies the plugin knows, kept while they carry the note's id: same-text ones the user was told about, and ones that could not get an id of their own yet. */
  notifiedCopies?: string[];
  /** The files with a note's id that are outside the synced folders, and were there next to the note's own file, by lower-cased path, with that id: backups, never that file moved. */
  outsideCopies?: Record<string, string>;
  /** Hashes of the text of those copies (their id included), which still tell one renamed while Obsidian was closed. */
  copyTexts?: string[];
  /** Note ids the user confirmed deleting: the next run lets their deletes through, then clears the list. */
  confirmedDeletes?: string[];
  /** Notes of notebooks whose pair the user removed, by id: only what a `[[link]]` to one in another note means, never a note to sync. */
  forgottenNotes?: Record<string, ForgottenNote>;
  /** Files of this vault came with text this device did not write or read from do-it: another device uses the vault too. */
  sharedVault?: true;
  /** Taken over from data.json (0.1.8 and before): the next run keeps it only if the vault matches it (see `checkTakenOver`). */
  unverified?: true;
}

export const emptySyncData = (): SyncData => ({ notes: {}, notebooks: {}, cursor: null, syncedNotebooks: [], lastSync: null, lastError: null });

/** The last few of [list], with [last] at the end. */
export const lastOf = (list: string[] | undefined, last: string): string[] => [...(list ?? []).filter((x) => x !== last), last].slice(-6);

/** Where the note's file is, as far as Obsidian told. */
const fileOf = (n: NoteState): string => n.movedTo ?? n.unsure?.at ?? n.path;

/** The notes by the path their file has now, and those that rename events concern for a file kept for them. */
export interface NoteIndex { byPath: Map<string, NoteState>; holding: NoteState[] }
/** Read once for a batch of rename events: a folder's worth of moved files would read every note for each. It holds until a run or a folder rename. */
export function noteIndex(data: SyncData): NoteIndex {
  const byPath = new Map<string, NoteState>();
  const all = Object.values(data.notes);
  for (const n of all) if (!n.trashed && !byPath.has(fileOf(n))) byPath.set(fileOf(n), n);
  // One that waits elsewhere can be back in its folder by now.
  for (const n of all) if (n.unsure && !n.trashed && !n.movedTo && !byPath.has(n.path)) byPath.set(n.path, n);
  return { byPath, holding: all.filter((n) => n.kept || n.copies) };
}

/** Records that the user moved a note's file while Obsidian is open. Several notes can have its path; [id], the one in the file, tells which it is. True when it is one. */
export function fileMoved(data: SyncData, from: string, to: string, id: string | null = null, { byPath } = noteIndex(data)): boolean {
  const named = id === null ? undefined : data.notes[id];
  const at = byPath.get(from);
  // A note whose file waits elsewhere, or is another one by now, has made no move with the one that took its place: it would go where that went.
  const its = at !== undefined && (id === null ? fileOf(at) === from : at === named || at.carries === id);
  const S = named && !named.trashed && fileOf(named) === from ? named : its ? at : undefined;
  if (!S) return false;
  if (byPath.get(from) === S) byPath.delete(from);
  byPath.set(to, S);
  const before = S.movedTo !== undefined ? S.movedInto : S.unsure || S.twin !== undefined ? undefined : S.notebookId;
  delete S.movedTo;
  delete S.movedInto;
  if (to === S.path) return true;
  S.movedTo = to;
  // Renamed in its folder, it is where it was.
  const into = dirname(to) === dirname(from) ? before : dirname(to) !== dirname(S.path) ? Object.keys(data.notebooks).find((id) => data.notebooks[id]!.folder === dirname(to)) : S.twin === undefined ? S.notebookId : undefined;
  if (into !== undefined) S.movedInto = into;
  return true;
}

/** Follows a renamed or moved `⚠` file or copy, or a folder above it (see `NoteState.kept` and `copies`). True when one was. */
export function renameKept(data: SyncData, from: string, to: string, notes: NoteState[] = Object.values(data.notes)): boolean {
  const held = notes.flatMap(({ kept }) => (kept && isUnder(kept.path, from) ? [kept] : []));
  for (const k of held) k.path = rebase(k.path, from, to);
  let copied = false;
  const [was, now] = [from.toLowerCase(), to.toLowerCase()];
  if (data.notifiedCopies?.some((p) => isUnder(p, was))) {
    data.notifiedCopies = data.notifiedCopies.map((p) => rebase(p, was, now));
    copied = true;
  }
  for (const [p, id] of Object.entries(data.outsideCopies ?? {})) {
    if (!isUnder(p, was)) continue;
    delete data.outsideCopies![p];
    data.outsideCopies![rebase(p, was, now)] = id;
    copied = true;
  }
  for (const { copies } of notes) for (const [p, text] of Object.entries(copies ?? {})) {
    if (!isUnder(p, from)) continue;
    delete copies![p];
    copies![rebase(p, from, to)] = text;
    copied = true;
  }
  return held.length > 0 || copied;
}

/** Follows a folder rename or move in the stored folders and note paths. */
export function renameFolderInState(data: SyncData, from: string, to: string): void {
  for (const nb of Object.values(data.notebooks)) {
    nb.folder = rebase(nb.folder, from, to);
    if (nb.parentFolder) nb.parentFolder = rebase(nb.parentFolder, from, to);
  }
  for (const n of [...Object.values(data.notes), ...Object.values(data.forgottenNotes ?? {})]) n.path = rebase(n.path, from, to);
  for (const n of Object.values(data.notes)) {
    if (n.movedTo) n.movedTo = rebase(n.movedTo, from, to);
    if (n.unsure) n.unsure.at = rebase(n.unsure.at, from, to);
  }
  renameKept(data, from, to);
  if (data.failedFiles) data.failedFiles = data.failedFiles.map((p) => rebase(p, from, to));
  if (data.keptFiles) data.keptFiles = Object.fromEntries(Object.entries(data.keptFiles).map(([p, id]) => [rebase(p, from, to), id]));
  // In place: a run in flight holds the object.
  for (const [p, head] of Object.entries(data.halfMade ?? {})) { delete data.halfMade![p]; data.halfMade![rebase(p, from, to)] = head; }
  for (const [id, p] of Object.entries(data.pendingNotes ?? {})) data.pendingNotes![id] = rebase(p, from, to);
  if (data.pendingFolders) data.pendingFolders = Object.fromEntries(Object.entries(data.pendingFolders).map(([k, id]) => [rebase(k, from.toLowerCase(), to.toLowerCase()), id]));
  if (data.retiredFolders) data.retiredFolders = data.retiredFolders.map((r) => rebase(r, from.toLowerCase(), to.toLowerCase()));
  if (data.retiredFiles) data.retiredFiles = data.retiredFiles.map((r) => rebase(r, from.toLowerCase(), to.toLowerCase()));
}

/** The folder is no longer in the vault: one that comes to its path is another one, which may hold what other people must not read. True when it was a notebook's. */
export function folderGone(data: SyncData, folder: string): boolean {
  const lost = Object.values(data.notebooks).filter((s) => isUnder(s.folder.toLowerCase(), folder.toLowerCase()));
  // Also gone, so that the next run does not wonder where it went.
  for (const s of lost) { s.guess = true; s.gone = true; }
  return lost.length > 0;
}

/** A stale copy the user deleted or moved away: a file that later arrives at its path is a different file, so it must not read as stale. True when the list changed. */
export function forgetRetiredFile(data: SyncData, path: string): boolean {
  const rest = data.retiredFiles?.filter((p) => p !== path.toLowerCase());
  if (!rest || rest.length === data.retiredFiles!.length) return false;
  if (rest.length > 0) data.retiredFiles = rest; else delete data.retiredFiles;
  return true;
}

type HeldData = Pick<SyncData, 'heldDeletes' | 'confirmedDeletes'>;

/** How many deletes still wait for the user's answer. */
export const heldCount = (d: HeldData): number => (d.heldDeletes ?? []).filter((id) => !d.confirmedDeletes?.includes(id)).length;

/** A copy the user deleted: a file that later arrives at its path, as the note itself renamed, is not that copy. True when the list changed. */
export function forgetCopy(data: SyncData, path: string): boolean {
  const p = path.toLowerCase();
  const known = data.notifiedCopies?.includes(p);
  const outside = data.outsideCopies?.[p] !== undefined;
  if (known) data.notifiedCopies = data.notifiedCopies!.filter((q) => q !== p);
  if (data.notifiedCopies?.length === 0) delete data.notifiedCopies;
  if (outside) delete data.outsideCopies![p];
  return known || outside;
}

/** Approves every held delete; the engine sends them on its next run and clears the list. */
export function confirmHeld(d: HeldData): void {
  d.confirmedDeletes = [...new Set([...(d.confirmedDeletes ?? []), ...(d.heldDeletes ?? [])])];
}

/** Whether the file kept from the notebook is that of a note the user moved to its folder, which goes on syncing in its old notebook. */
export const isKeptMove = (data: SyncData, path: string, nbId: string): boolean =>
  Object.values(data.notes).some((n) => !n.trashed && n.movedInto === nbId && (n.path === path || n.movedTo === path));

/** The user says that [folder] is the notebook's: the next run sends the files kept from it. A run may have found it another folder meanwhile. */
export function confirmFolder(data: Pick<SyncData, 'notebooks'>, nbId: string, folder: string): void {
  const s = data.notebooks[nbId];
  if (s?.folder === folder) s.guess = false;
}
