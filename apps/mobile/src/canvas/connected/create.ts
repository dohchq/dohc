import { createdRoomId, marker, type CreateCanvas } from "@dohc/workspace-contracts/canvas";
import type { SignIn } from "../../server/account";
import { fileWriteOperations } from "../../server/fileWrites";
import { writesIn } from "../../server/phoneWrites";
import { views, type WorkspaceData } from "../../server/workspaceData";
import { connectedCanvases } from "./model";

// A lost reply retries the same creation. Once the server confirms it, only
// retry the reads, even if someone has since edited the canvas on desktop.
export function canvasCreation(
  data: WorkspaceData,
  signIn: Pick<SignIn, "client" | "isCurrent">,
  input: CreateCanvas,
) {
  const id = input.requestId;
  const current = () => writesIn(data) && data.isOpen() && signIn.isCurrent();
  let objectId: string | undefined;
  return async () => {
    if (!current()) return "closed";
    try {
      if (!objectId) {
        const result = await fileWriteOperations(signIn.client, data.workspaceId).createCanvas(
          input,
        );
        if (!current()) return "closed";
        if (!result.ok) return "occupied";
        if (result.path !== marker(id)) return "failed";
        objectId = result.objectId;
      }
      if (data.feed().problem) data.retryFeed();
      await Promise.all([data.refresh(views.files), data.refresh(views.chats)]);
      if (!current()) return "closed";
      const file = data.state(views.files).value?.find((file) => file.path === marker(id));
      if (file?.objectId !== objectId) return "waiting";
      await data.refresh(views.canvas(id, objectId));
      if (!current()) return "closed";
      const home = connectedCanvases(data, signIn).snapshot();
      if (
        !data
          .state(views.files)
          .value?.some((entry) => entry.path === file.path && entry.objectId === objectId)
      )
        return "waiting";
      if (home.deleted.some((entry) => entry.id === id)) return "occupied";
      return home.canvases.some(
        (c) => c.id === id && c.status === "ready" && c.roomId === createdRoomId(id),
      )
        ? "ready"
        : "waiting";
    } catch {
      if (!current()) return "closed";
      if (objectId) return "waiting";
      // The server may hold an unfinished canvas that its change feed doesn't report.
      data.invalidate(views.files);
      return "failed";
    }
  };
}
