import type { ChatShareThreadResolver } from "../shareFilter";
import type { StorageContext } from "./context";

export function chatShareResolver(
  storage: StorageContext,
  workspaceId: string,
): ChatShareThreadResolver {
  return {
    channelKind: (id) => storage.findChannelCreateKind(workspaceId, id),
    threadChannelWireId: (id) => storage.findThreadCreateChannelWireId(workspaceId, id),
    threadFileBinding: (id) => storage.findThreadCreateFileBinding(workspaceId, id),
    objectCurrentPath: (id) => storage.objectCurrentPath(workspaceId, id),
    objectIdAtPath: (path) => storage.objectIdAtPath(workspaceId, path),
    messageDeleted: (threadId, messageId) =>
      storage.messageDeleted(workspaceId, threadId, messageId),
  };
}
