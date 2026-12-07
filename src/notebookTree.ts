import type { RemoteNotebook } from './api';
import { liveChildren } from './roots';
import { byOrder } from './tree';

export interface NotebookNode { nb: RemoteNotebook; children: NotebookNode[] }

/** Live notebooks as a tree, siblings in order_key order (by code unit, not locale: the keys are base62). */
export function notebookTree(all: RemoteNotebook[]): NotebookNode[] {
  const children = liveChildren(all);
  const build = (parent: string | null): NotebookNode[] =>
    children(parent)
      .sort(byOrder)
      .map((nb) => ({ nb, children: build(nb.id) }));
  return build(null);
}
