import type { Cursor } from './api';
import { rebase } from './paths';

// base content lives in BaseStore
export interface NoteState {
  path: string; baseCapturedAt: string; title: string; version: number; notebookId: string; trashed: boolean;
  /** The task links of the last upload did not all land: a later run writes them again. */
  linksPending?: boolean;
  /** Trashed because the server no longer shows the row (purged or hidden): never retried, unlike a trash the user can undo. */
  missing?: true;
  /** Lower-cased link texts this note's file used to have, so a `[[Old]]` that Obsidian did not update still maps to it. */
  aliases?: string[];
}
export interface NotebookState {
  folder: string; name: string;
  /** The parent the viewer could read at the last sync (see roots.ts), not the raw `parent_id`: a parent that becomes readable or hidden is a do-it move. */
  parentId: string | null;
  version: number;
  /** Folder of its tree parent when it last synced, null for a pair root: a selection that places it elsewhere starts it over. */
  parentFolder?: string | null;
}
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
  /** Lower-cased folders a re-point left behind: their old files stay but never sync, and their names never become new notebooks. */
  retiredFolders?: string[];
  /** Lower-cased paths of the stale copies a retired folder held when it was retired: a file that arrives there later was moved by the user, not left behind. */
  retiredFiles?: string[];
  /** Notes whose missing file was held back by the mass-delete breaker at the last run. */
  heldDeletes?: string[];
  /** Note ids the user confirmed deleting: the next run lets their deletes through, then clears the list. */
  confirmedDeletes?: string[];
}

export const emptySyncData = (): SyncData => ({ notes: {}, notebooks: {}, cursor: null, syncedNotebooks: [], lastSync: null, lastError: null });

/** Follows a folder rename or move in the stored folders and note paths. */
export function renameFolderInState(data: SyncData, from: string, to: string): void {
  for (const nb of Object.values(data.notebooks)) {
    nb.folder = rebase(nb.folder, from, to);
    if (nb.parentFolder) nb.parentFolder = rebase(nb.parentFolder, from, to);
  }
  for (const n of Object.values(data.notes)) n.path = rebase(n.path, from, to);
  if (data.pendingFolders) data.pendingFolders = Object.fromEntries(Object.entries(data.pendingFolders).map(([k, id]) => [rebase(k, from.toLowerCase(), to.toLowerCase()), id]));
  if (data.retiredFolders) data.retiredFolders = data.retiredFolders.map((r) => rebase(r, from.toLowerCase(), to.toLowerCase()));
  if (data.retiredFiles) data.retiredFiles = data.retiredFiles.map((r) => rebase(r, from.toLowerCase(), to.toLowerCase()));
}

/** A stale copy the user deleted or moved away: a file that later arrives at its path is a different file, so it must not read as stale. True when the list changed. */
export function forgetRetiredFile(data: SyncData, path: string): boolean {
  const rest = data.retiredFiles?.filter((p) => p !== path.toLowerCase());
  if (!rest || rest.length === data.retiredFiles!.length) return false;
  if (rest.length > 0) data.retiredFiles = rest; else delete data.retiredFiles;
  return true;
}

type HeldData = Pick<SyncData, 'heldDeletes' | 'confirmedDeletes'>;

export const heldCount = (d: HeldData): number => d.heldDeletes?.length ?? 0;

/** Approves every held delete; the engine sends them on its next run and clears the list. */
export function confirmHeld(d: HeldData): void {
  d.confirmedDeletes = [...new Set([...(d.confirmedDeletes ?? []), ...(d.heldDeletes ?? [])])];
}
