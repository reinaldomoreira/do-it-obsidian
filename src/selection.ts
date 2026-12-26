import type { RemoteNotebook } from './api';
import { isUnder, lower, rebase } from './paths';
import { liveIds, visibleParent } from './roots';
import type { SyncData } from './state';
import { planSelection } from './tree';

/** A vault folder linked to a do-it notebook; `notebookId: null` links it to the do-it top level. */
interface Pair { folder: string; notebookId: string | null }
export interface Selection {
  pairs: Pair[]; excludedFolders: string[]; excludedNotebooks: string[];
  /** Folders the exclusion guard already left unticked: never added again, so ticking one later sticks. Kept next to the exclusions
   *  so a selection that replaces this one loses both or neither (losing only the exclusion would upload the folder). */
  guardedFolders?: string[];
}
/** What a tick is planned against: do-it's notebooks and the sync state (stored and left-behind folders). */
export interface Known { notebooks: RemoteNotebook[]; data: SyncData }

export const emptySelection = (): Selection => ({ pairs: [], excludedFolders: [], excludedNotebooks: [] });

const uniq = (xs: string[]) => [...new Set(xs)];
const withPair = (pairs: Pair[], pair: Pair): Pair[] => [
  ...pairs.filter((p) => p.folder !== pair.folder && (pair.notebookId === null || p.notebookId !== pair.notebookId)),
  pair,
];
const plan = (sel: Selection, k: Known) => planSelection(sel, k.notebooks, k.data);

function descendants(id: string, notebooks: RemoteNotebook[]): Set<string> {
  const out = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const n of notebooks) if (n.parent_id === cur && !out.has(n.id)) { out.add(n.id); queue.push(n.id); }
  }
  return out;
}

// What the pairs and exclusions cover, before the plan places notebooks. Whether something syncs (and shows ticked) is
// `planSelection`'s `folderTicked` / `notebookTicked`; these only decide which exclusions a change needs.

/** A pair root at or above [folder], with nothing excluded between it and the folder. */
export function coversFolder(sel: Selection, folder: string): boolean {
  const roots = sel.pairs.filter((p) => isUnder(folder, p.folder));
  return roots.some((r) => !sel.excludedFolders.some((e) => isUnder(folder, e) && isUnder(e, r.folder) && e !== r.folder));
}

export function coversNotebook(sel: Selection, id: string, notebooks: RemoteNotebook[]): boolean {
  const byId = new Map(notebooks.map((n) => [n.id, n]));
  const roots = new Set(sel.pairs.filter((p) => p.notebookId !== null).map((p) => p.notebookId!));
  const topLevel = sel.pairs.some((p) => p.notebookId === null);
  const live = liveIds(notebooks);
  const seen = new Set<string>();
  for (let cur: RemoteNotebook | undefined = byId.get(id); cur && !seen.has(cur.id); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) {
    seen.add(cur.id);
    if (roots.has(cur.id)) return true;
    if (sel.excludedNotebooks.includes(cur.id)) return false;
    if (visibleParent(cur, live) === null) return topLevel;
  }
  return false;
}

/** Without the exclusions of what is below [id]: ticking a notebook ticks its whole subtree. */
function liftBelow(sel: Selection, id: string, notebooks: RemoteNotebook[]): Selection {
  const below = descendants(id, notebooks);
  return { ...sel, excludedNotebooks: sel.excludedNotebooks.filter((x) => !below.has(x)) };
}

/** Pairs [folder] with [dest] (a notebook, or null for the top level); the exclusions at or below it go with it. */
export function tickFolder(given: Selection, folder: string, dest: string | null, notebooks: RemoteNotebook[] = []): Selection {
  const sel = dest === null ? given : liftBelow(given, dest, notebooks);
  return { ...sel, excludedFolders: sel.excludedFolders.filter((e) => !isUnder(e, folder)), pairs: withPair(sel.pairs, { folder, notebookId: dest }) };
}

/** [folder] ticked again under the pair that covers it, by clearing what hid it; null when it needs a pair of its own. */
export function retickFolder(sel: Selection, folder: string, k: Known): Selection | null {
  let next = { ...sel, excludedFolders: sel.excludedFolders.filter((e) => !isUnder(e, folder)) };
  // A notebook unticked in the notebook tree hides its folder: ticking that folder (or one above it) brings it back.
  for (;;) {
    const hidden = plan(next, k).dropped.filter((n) => next.excludedNotebooks.includes(n.nb.id) && isUnder(lower(n.folder), lower(folder)));
    if (hidden.length === 0) break;
    next = { ...next, excludedNotebooks: next.excludedNotebooks.filter((id) => !hidden.some((n) => n.nb.id === id)) };
  }
  return plan(next, k).folderTicked(folder) ? next : null;
}

/** Pairs [notebookId] with [folder]; a pair root syncs even where an outer pair excludes it, so its exclusion goes. */
export function tickNotebook(given: Selection, notebookId: string, folder: string, notebooks: RemoteNotebook[] = []): Selection {
  const sel = liftBelow(given, notebookId, notebooks);
  return { ...sel, excludedNotebooks: sel.excludedNotebooks.filter((id) => id !== notebookId), pairs: withPair(sel.pairs, { folder, notebookId }) };
}

/** [notebookId] ticked again under the pair that covers it, by clearing what hid it; null when it needs a folder of its own. */
export function retickNotebook(given: Selection, notebookId: string, k: Known): Selection | null {
  const sel = liftBelow(given, notebookId, k.notebooks);
  // A notebook hidden by unticking its folder in the vault tree comes back with that folder.
  const at = plan(sel, k).dropped.find((n) => n.nb.id === notebookId)?.folder;
  const next = {
    ...sel,
    excludedNotebooks: sel.excludedNotebooks.filter((id) => id !== notebookId),
    excludedFolders: at === undefined ? sel.excludedFolders : sel.excludedFolders.filter((e) => !isUnder(lower(e), lower(at))),
  };
  return plan(next, k).notebookTicked(notebookId) ? next : null;
}

/** An exclusion only means something under a pair: once its pair is gone it would hide the subtree from the next pair that covers it. */
function dropStaleExclusions(sel: Selection, notebooks: RemoteNotebook[]): Selection {
  const unexcluded = { ...sel, excludedNotebooks: [] };
  const listed = new Set(notebooks.map((n) => n.id));
  return {
    ...sel,
    excludedFolders: sel.excludedFolders.filter((e) => sel.pairs.some((p) => e !== p.folder && isUnder(e, p.folder))),
    // An unknown notebook list (signed out) cannot say which exclusions are stale, so they stay. So does
    // the one of a notebook only missing from the list: it may come back.
    excludedNotebooks: notebooks.length === 0 ? sel.excludedNotebooks : sel.excludedNotebooks.filter((id) => !listed.has(id) || coversNotebook(unexcluded, id, notebooks)),
  };
}

export function untickFolder(sel: Selection, folder: string, notebooks: RemoteNotebook[]): Selection {
  // Pairs rooted at or below the folder go with it: unticking a parent unticks everything under it.
  const pairs = sel.pairs.filter((p) => !isUnder(p.folder, folder));
  const excludedFolders = sel.excludedFolders.filter((e) => !isUnder(e, folder));
  const base = { ...sel, pairs, excludedFolders };
  // Still under another pair once its own pair is gone: an exclusion keeps it out, and so does one for each notebook the removed pairs held.
  const gone = sel.pairs.filter((p) => isUnder(p.folder, folder) && p.notebookId !== null).map((p) => p.notebookId!);
  return dropStaleExclusions({
    ...base,
    excludedFolders: coversFolder(base, folder) ? uniq([...excludedFolders, folder]) : excludedFolders,
    excludedNotebooks: uniq([...sel.excludedNotebooks, ...gone.filter((id) => coversNotebook(base, id, notebooks))]),
  }, notebooks);
}

export function untickNotebook(sel: Selection, notebookId: string, notebooks: RemoteNotebook[]): Selection {
  const below = descendants(notebookId, notebooks);
  const pairs = sel.pairs.filter((p) => p.notebookId === null || (p.notebookId !== notebookId && !below.has(p.notebookId)));
  const kept = sel.excludedNotebooks.filter((id) => id !== notebookId && !below.has(id));
  const base = { ...sel, pairs, excludedNotebooks: kept };
  // Same on the folder side: a removed pair's folder that another pair still covers must not come back through it.
  const goneFolders = sel.pairs.filter((p) => p.notebookId !== null && !pairs.includes(p)).map((p) => p.folder);
  return dropStaleExclusions({
    ...base,
    excludedNotebooks: coversNotebook(base, notebookId, notebooks) ? uniq([...kept, notebookId]) : kept,
    excludedFolders: uniq([...sel.excludedFolders, ...goneFolders.filter((f) => coversFolder(base, f))]),
  }, notebooks);
}

/**
 * The pairs of [notebookIds] removed, and nothing else (unlike unticking, which also takes the pairs below). A removed pair's
 * folder that another pair still covers stays out of it, and exclusions left under no pair go.
 */
export function dropPairs(sel: Selection, notebookIds: string[]): Selection {
  const pairs = sel.pairs.filter((p) => p.notebookId === null || !notebookIds.includes(p.notebookId));
  const base = { ...sel, pairs };
  const goneFolders = sel.pairs.filter((p) => !pairs.includes(p)).map((p) => p.folder);
  const excludedFolders = uniq([...sel.excludedFolders, ...goneFolders.filter((f) => coversFolder(base, f))]);
  return { ...base, excludedFolders: excludedFolders.filter((e) => pairs.some((p) => e !== p.folder && isUnder(e, p.folder))) };
}

// The pickers offer only what is not ticked yet: a ticked item moves by unticking it first, and a second pair over it would
// make it jump between folders whenever the first one is removed. And only what the plan then syncs: a folder left behind by a
// moved notebook never pairs again, and one holding a notebook's synced files pairs only with that notebook (anything else
// would read its files as copies).
const topLevelFree = (sel: Selection): boolean => !sel.pairs.some((p) => p.notebookId === null);

/** Where an unticked [folder] can go: the top level, a new notebook, or these notebooks. */
export function folderChoices(sel: Selection, folder: string, k: Known): { top: boolean; newNotebook: boolean; notebooks: Set<string> } {
  const p = plan(sel, k);
  const fits = (dest: string | null) => plan(tickFolder(sel, folder, dest), k).folderTicked(folder);
  return {
    top: topLevelFree(sel) && fits(null),
    newNotebook: !p.retired(folder) && p.ownerOf(folder) === null,
    notebooks: new Set(k.notebooks.filter((n) => !n.deleted_at && !p.notebookTicked(n.id) && fits(n.id)).map((n) => n.id)),
  };
}

/** Whether notebook [notebookId] can pair with a folder (an existing one or a typed path); plans the current selection once for all folders. */
export function folderPairer(sel: Selection, notebookId: string, k: Known): (folder: string) => boolean {
  const current = plan(sel, k);
  return (folder) => !current.folderTicked(folder) && plan(tickNotebook(sel, notebookId, folder), k).notebookTicked(notebookId);
}

/** Keeps pairs and exclusions attached to a renamed or moved folder. */
export function renameFolder(sel: Selection, from: string, to: string): Selection {
  return {
    pairs: sel.pairs.map((p) => ({ ...p, folder: rebase(p.folder, from, to) })),
    excludedFolders: sel.excludedFolders.map((e) => rebase(e, from, to)),
    excludedNotebooks: sel.excludedNotebooks,
    ...(sel.guardedFolders ? { guardedFolders: sel.guardedFolders.map((g) => rebase(g, from, to)) } : {}),
  };
}
