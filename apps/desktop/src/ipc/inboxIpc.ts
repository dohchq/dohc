import type { IpcMainInvokeEvent } from "electron";
import type { MomentWriteAuthor } from "@dohc/workspace-contracts/engine";
import type {
  InboxAddInput,
  InboxArchiveInput,
  InboxListInput,
  InboxMoveInput,
  InboxUndoArchiveInput,
  InboxUndoMoveInput,
} from "@dohc/workspace-contracts/inbox";
import type { LocalPersonAuthor } from "../workspaces/desktopRecordEdits";
import {
  addInboxItem,
  archiveInboxItem,
  listInboxItems,
  moveInboxItem,
  undoArchiveInboxItem,
  undoMoveInboxItem,
  type InboxOperationLike,
  type WorkspaceInboxHost,
} from "../workspaces/workspaceInbox";
import type {
  inboxDesktopOperations,
  inboxReadOperations,
  inboxWriteOperations,
} from "./inboxOperations";
import type { OperationHandlers } from "./operationTable";

export interface InboxIpcDependencies<Operation extends InboxOperationLike> {
  localPerson(): Promise<LocalPersonAuthor>;
  hostFor(operation: Operation): WorkspaceInboxHost;
}

export function createInboxIpcHandlers<
  Event extends Pick<IpcMainInvokeEvent, "sender">,
  Operation extends InboxOperationLike,
>(
  deps: InboxIpcDependencies<Operation>,
): {
  reads: OperationHandlers<typeof inboxReadOperations, Event, Operation>;
  writes: OperationHandlers<typeof inboxWriteOperations, Event, Operation>;
  desktop: OperationHandlers<typeof inboxDesktopOperations, Event, Operation>;
} {
  return {
    reads: {
      inboxList: async ({ workspaceId: _workspaceId, ...input }, { operation }) =>
        listInboxItems(operation.workspace, input as InboxListInput, deps.hostFor(operation)),
    },
    writes: {
      inboxAdd: async ({ workspaceId: _workspaceId, ...input }, { operation }) => {
        const person = await deps.localPerson();
        const author: MomentWriteAuthor = person;
        return addInboxItem(
          operation,
          input as InboxAddInput,
          author,
          "capture",
          deps.hostFor(operation),
        );
      },
      inboxArchive: async ({ workspaceId: _workspaceId, ...input }, { operation }) => {
        const person = await deps.localPerson();
        return archiveInboxItem(
          operation,
          input as InboxArchiveInput,
          person,
          person,
          deps.hostFor(operation),
        );
      },
      inboxMove: async ({ workspaceId: _workspaceId, ...input }, { operation }) => {
        const person = await deps.localPerson();
        return moveInboxItem(operation, input as InboxMoveInput, person, deps.hostFor(operation));
      },
    },
    desktop: {
      inboxUndoArchive: async ({ workspaceId: _workspaceId, ...input }, { operation }) => {
        const person = await deps.localPerson();
        return undoArchiveInboxItem(
          operation,
          input as InboxUndoArchiveInput,
          person,
          deps.hostFor(operation),
        );
      },
      inboxUndoMove: async ({ workspaceId: _workspaceId, ...input }, { operation }) => {
        const person = await deps.localPerson();
        return undoMoveInboxItem(
          operation,
          input as InboxUndoMoveInput,
          person,
          deps.hostFor(operation),
        );
      },
    },
  };
}
