import type { RemoteNotebook } from './api';
import { dropPairs, type Known, type Selection } from './selection';
import type { SyncData } from './state';

const missing = (id: string, notebooks: RemoteNotebook[]) => !notebooks.some((n) => n.id === id);

/**
 * The notebook that keeps [folder] from syncing although do-it no longer lists it (purged, or hidden from this account), or
 * null. Without a pair here, one whose pair another device of the vault removed can still hold the folder in this device's state.
 */
export function unavailableNotebook(sel: Selection, folder: string, { notebooks, data }: Known): string | null {
  const paired = sel.pairs.find((p) => p.folder === folder)?.notebookId;
  if (paired && missing(paired, notebooks)) return paired;
  const held = Object.entries(data.notebooks).find(([id, s]) =>
    s.folder === folder && s.parentFolder === null && missing(id, notebooks) && !sel.pairs.some((p) => p.notebookId === id));
  return held?.[0] ?? null;
}

/**
 * Forgets the pair of the unavailable notebook [id] in [data] and answers the selection without it, with the ids of the notes
 * whose merge bases go. No note state stays: one for a missing file would read as a delete once its notebook is back, and
 * would keep a restored file from syncing. Only what links in other notes need is kept.
 */
export function removePair(data: SyncData, sel: Selection, id: string, notebooks: RemoteNotebook[]): { selection: Selection; notes: string[] } {
  // Its sub-notebooks that are gone too, except those under a pair of their own.
  const gone = new Set([id]);
  for (let size = 0; size < gone.size;) {
    size = gone.size;
    for (const [sub, s] of Object.entries(data.notebooks)) {
      if (s.parentId !== null && gone.has(s.parentId) && missing(sub, notebooks) && !sel.pairs.some((p) => p.notebookId === sub)) gone.add(sub);
    }
  }
  for (const nb of gone) delete data.notebooks[nb];
  const notes = Object.keys(data.notes).filter((note) => gone.has(data.notes[note]!.notebookId));
  for (const note of notes) {
    const { path, title, aliases } = data.notes[note]!;
    (data.forgottenNotes ??= {})[note] = { path, title, ...(aliases ? { aliases } : {}) };
    delete data.notes[note];
  }
  // One do-it had moved to a notebook that syncs, not applied yet, is past the cursor: read once more by id.
  if (notes.length > 0) data.unappliedRows = [...new Set([...(data.unappliedRows ?? []), ...notes])];
  // Or, ticked again after it comes back, its notes would not be read in full.
  data.syncedNotebooks = data.syncedNotebooks.filter((nb) => !gone.has(nb));
  if (data.heldDeletes) data.heldDeletes = data.heldDeletes.filter((note) => !notes.includes(note));
  if (data.confirmedDeletes) data.confirmedDeletes = data.confirmedDeletes.filter((note) => !notes.includes(note));
  const next = dropPairs(sel, [id]);
  // Should it come back under a pair, it stays unticked instead of filling a second folder with the same notes.
  return { selection: { ...next, excludedNotebooks: [...new Set([...next.excludedNotebooks, ...gone])] }, notes };
}
