import { z } from "zod";
import { MESSAGE_DELETE_ID_MAX_CHARS } from "@dohc/security-contract/message-delete";
import type { OperationTable } from "./operationTable";

export const MESSAGE_DELETE_INACTIVE_MESSAGE =
  "The delete stopped because this window changed workspaces.";

const id = z.string().min(1).max(MESSAGE_DELETE_ID_MAX_CHARS);

export const messageDeleteOperations = {
  // Delete in a Group or a file's Comments, from the message's menu. Main
  // names the relay workspace from the window's owned workspace and its
  // signed-in account; the relay decides.
  deleteMessage: {
    capabilityId: "chat.message.delete",
    channel: "desktop:message-delete",
    payload: z.object({ workspaceId: id, threadId: id, messageId: id }).strict(),
    result: z.object({ deleted: z.literal(true) }).strict(),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: MESSAGE_DELETE_INACTIVE_MESSAGE,
  },
} as const satisfies OperationTable;
