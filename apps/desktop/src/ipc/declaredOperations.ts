import { z } from "zod";
import { declaredRows, type OperationTable } from "./operationTable";

const workspaceId = z.string().min(1).max(256);
export const agentRunHistoryOperations = declaredRows(
  "agentRunHistory",
  workspaceId,
) satisfies OperationTable;
export const captureOperations = declaredRows("capture", workspaceId) satisfies OperationTable;
export const drawingOperations = declaredRows("drawing", workspaceId) satisfies OperationTable;
export const linksOperations = declaredRows("links", workspaceId) satisfies OperationTable;
export const retrievalOperations = declaredRows("retrieval", workspaceId) satisfies OperationTable;
