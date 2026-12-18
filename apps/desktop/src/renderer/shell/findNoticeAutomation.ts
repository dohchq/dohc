import { bridge } from "../bridge";

/** Where a Notice's automation opens: its Collection's file, and the List whose ⚡ panel lists it. */
export type NoticeAutomationPlace = { path: string; tableId: string | null };

/**
 * Where an automation opens in this workspace, found by its Collection id so
 * a Collection that moved still opens, or null when nothing here runs it. A
 * Data Collection's automation opens on its List; any other on its
 * Collection. A failed read throws.
 */
export async function findNoticeAutomation(
  workspaceId: string,
  automationId: string,
): Promise<NoticeAutomationPlace | null> {
  const found = await bridge().findAutomationCollection({ workspaceId, automationId });
  if (found.status !== "found") return null;
  return found.dataset === null
    ? { path: collectionFile(found.collectionPath), tableId: null }
    : { path: found.dataset.datasetPath, tableId: found.dataset.tableId };
}

// A Collection's file, which opens as the Collection. The workspace root can be one.
export const collectionFile = (collectionPath: string) =>
  collectionPath ? `${collectionPath}/collection.yaml` : "collection.yaml";
