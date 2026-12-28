import { WORKSPACE_ID } from "./contracts/fields";
import { declaredRows, declaredWriteRows, type OperationTable } from "./operationTable";

export const inboxReadOperations = declaredRows("inbox", WORKSPACE_ID) satisfies OperationTable;

export const inboxWriteOperations = declaredWriteRows(
  "inbox",
  WORKSPACE_ID,
) satisfies OperationTable;
