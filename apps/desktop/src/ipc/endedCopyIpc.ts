import type { EndedCopies } from "../workspaces/endedCopy";
import { endedCopyOperations } from "./contracts/device";
import { registerOperations, type OperationBoundary } from "./operationTable";

export function registerEndedCopyIpc<Event, Operation>(
  boundary: OperationBoundary<Event, Operation>,
  endedCopies: Pick<EndedCopies, "preview" | "trash" | "keep">,
  showItemInFolder: (path: string) => void,
): void {
  registerOperations(boundary, endedCopyOperations, {
    previewEndedCopy: (input) => endedCopies.preview(input),
    trashEndedCopy: (input) => endedCopies.trash(input),
    keepEndedCopy: async (input) => {
      const result = await endedCopies.keep(input);
      // The files are the person's own now, and no longer listed here.
      if (result.ok) showItemInFolder(result.folder);
      return result;
    },
  });
}
