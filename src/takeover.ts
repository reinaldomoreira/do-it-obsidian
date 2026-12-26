import type { BaseStore } from './bases';
import { readDoitId, stripDoitId } from './frontmatter';
import { idsIn, linkedByName, linkedByOldName, linkedForgotten, toDoit } from './links';
import { coversFolder, type Selection } from './selection';
import type { NoteState, SyncData } from './state';
import type { VaultPort } from './vault';

/** Whether [selection] still syncs notebook [id], as far as the state tells without do-it's notebooks. */
function covered(selection: Selection, data: SyncData, id: string): boolean {
  const seen = new Set<string>();
  for (let cur: string | null | undefined = id; cur && !seen.has(cur); cur = data.notebooks[cur]?.parentId) {
    seen.add(cur);
    if (selection.pairs.some((p) => p.notebookId === cur)) return true;
    if (selection.excludedNotebooks.includes(cur)) return false;
  }
  const nb = data.notebooks[id];
  return nb !== undefined && coversFolder(selection, nb.folder);
}

/**
 * The notes whose files are not what [data] describes, or null when the vault does not match it for the notebooks
 * [selection] syncs: every folder of one, every live note at its path with its id and its base, and no file left of a
 * trashed note. Anything else (the state came from another device, or the vault has changed since) cannot be told from a
 * local edit, an older file or a pending delete. A note of an unticked notebook that differs is only listed: its notebook's
 * folder may be gone, and it changes nothing while the notebook stays unticked.
 */
async function mismatches(vault: VaultPort, bases: BaseStore, data: SyncData, selection: Selection): Promise<string[] | null> {
  const ids = vault.doitIds();
  if (ids === null) return null;
  const present = new Set(ids.values());
  if (Object.keys(data.notebooks).some((id) => covered(selection, data, id) && !vault.exists(data.notebooks[id]!.folder))) return null;
  const statePath = new Map(Object.entries(data.notes).filter(([, s]) => !s.trashed).map(([id, s]) => [s.path, id]));
  const matches = async (id: string, s: NoteState): Promise<boolean> => {
    if (s.trashed) return !present.has(id);
    if (!vault.exists(s.path)) return false;
    const text = await vault.read(s.path);
    if (readDoitId(text) !== id) return false;
    const base = (await bases.get(id)) ?? '';
    const linked = idsIn(base, 'note');
    const form = toDoit(stripDoitId(text), {
      linkFor: () => null, noteTitle: () => null, taskTitle: () => null,
      resolve: (linktext) => {
        const away = linkedForgotten(linktext, base, linked, data);
        if (away !== null) return away;
        const kept = linkedByName(linktext, base, linked, (n) => { const at = data.notes[n]?.path; return (statePath.get(at ?? '') ?? n) === n ? at : undefined; });
        if (kept !== null) return kept;
        const p = vault.resolveLink(linktext, s.path);
        // A link to a note trashed since, whose file is gone, still names it, and so does a name a linked note had before.
        return p === null ? linkedByOldName(linktext, base, linked, data) : statePath.get(p) ?? null;
      },
    });
    return form === base;
  };
  const off: string[] = [];
  for (const [id, s] of Object.entries(data.notes)) {
    if (await matches(id, s)) continue;
    if (covered(selection, data, s.notebookId)) return null;
    off.push(id);
  }
  return off;
}

/**
 * A state taken over from an earlier version is kept only if the vault matches it. Otherwise this device starts with no
 * state, as after a reconnect: a file the same as do-it's is adopted, one that differs becomes a conflict copy, and
 * nothing is sent to the Trash. The retired folders stay: they hold stale copies that must never upload as new notes.
 * A note of an unticked notebook whose file does not match starts with no state alone, so ticking it again reconnects it.
 */
export async function checkTakenOver(vault: VaultPort, bases: BaseStore, data: SyncData, selection: Selection): Promise<void> {
  if (!data.unverified) return;
  const off = await mismatches(vault, bases, data, selection);
  if (off !== null) {
    for (const id of off) { delete data.notes[id]; await bases.remove(id); }
  } else {
    for (const id of Object.keys(data.notes)) await bases.remove(id);
    Object.assign(data, { notes: {}, notebooks: {}, cursor: null, syncedNotebooks: [] });
    delete data.pendingFolders;
    delete data.heldDeletes;
    delete data.confirmedDeletes;
  }
  delete data.unverified;
}
