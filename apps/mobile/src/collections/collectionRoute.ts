import type { RecordId } from "../server/phoneCollections";
import { routeParam } from "../workspace/fileRoute";

/** Lists and their attachments can have the same IDs in two homes. */
export const collectionRoute = (workspaceId: string, id: string, table?: string) => ({
  pathname: "/collection" as const,
  params: {
    workspace: routeParam(workspaceId),
    id: routeParam(id),
    ...(table === undefined ? {} : { table: routeParam(table) }),
  },
});

export function attachmentRoute(
  workspaceId: string,
  file: {
    datasetId: string;
    tableId: string;
    recordId: RecordId;
    fieldId: string;
    fileId: string;
    name: string;
  },
) {
  return {
    pathname: "/file" as const,
    params: {
      workspace: routeParam(workspaceId),
      datasetId: routeParam(file.datasetId),
      tableId: routeParam(file.tableId),
      recordId: routeParam(String(file.recordId)),
      ...(typeof file.recordId === "number" ? { recordIdNum: "1" } : {}),
      fieldId: routeParam(file.fieldId),
      fileId: routeParam(file.fileId),
      name: routeParam(file.name),
    },
  };
}
