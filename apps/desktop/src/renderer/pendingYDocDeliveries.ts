import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";

/** One file in one workspace, as an open editor names it. */
export type EditedFile = { workspaceId: string; path: string };
export const sameFile = (a: EditedFile, b: EditedFile) =>
  a.workspaceId === b.workspaceId && pathCollisionKey(a.path) === pathCollisionKey(b.path);

type Delivery = {
  target?: EditedFile;
  pending: () => boolean;
  // Main refused these edits, so they are in Recovery and not in the file.
  refused?: () => boolean;
  flush: () => Promise<void>;
};
const deliveries = new Set<Delivery>();
export function registerYDocDelivery(delivery: Delivery): () => void {
  deliveries.add(delivery);
  return () => deliveries.delete(delivery);
}
// Every live page's edits, or one file's.
const of = (file?: EditedFile) =>
  [...deliveries].filter((d) => !file || (d.target && sameFile(d.target, file)));
export function hasPendingYDocDeliveries(file?: EditedFile): boolean {
  return of(file).some((d) => d.pending() || (file && d.refused?.()));
}
export async function settleYDocDeliveries(file?: EditedFile): Promise<boolean> {
  try {
    for (;;) {
      const pending = of(file).filter((d) => d.pending());
      if (!pending.length) return !hasPendingYDocDeliveries(file);
      await Promise.all(pending.map((d) => d.flush()));
    }
  } catch {
    return false;
  }
}
