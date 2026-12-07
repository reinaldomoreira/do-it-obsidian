import type { RemoteNotebook } from './api';

/**
 * The parent the viewer can see: RLS is per row, so a notebook shared on its own points at a parent the viewer cannot read,
 * and it then sits at the top level ([features/26](../../../docs/features/26-notes-subsystem.md) §2.1).
 */
export const visibleParent = (nb: RemoteNotebook, visible: { has(id: string): boolean }): string | null =>
  nb.parent_id !== null && visible.has(nb.parent_id) ? nb.parent_id : null;

/** The ids of the notebooks that are not in the Trash. */
export const liveIds = (notebooks: RemoteNotebook[]): Set<string> => new Set(notebooks.filter((n) => n.deleted_at === null).map((n) => n.id));

/** The live notebooks whose visible parent is [parent], read from [notebooks] at each call so a notebook pushed later counts. */
export const liveChildren = (notebooks: RemoteNotebook[]) => (parent: string | null): RemoteNotebook[] => {
  const ids = liveIds(notebooks);
  return notebooks.filter((n) => ids.has(n.id) && visibleParent(n, ids) === parent);
};
