import { VISUAL_PREVIEW_LIMITS, type VisualPreviewHost } from "../security/visualPreviewHost";
import type { WorkspaceTextReadResult } from "../workspaces/workspaceAssets";
import { loadsFromWeb, type visualPreviewOperations } from "./bridgeContract";
import type { OperationHandlers } from "./operationTable";

// Opens and closes this window's visual snapshots. A file is read the way its
// tab reads it, so a received share answers from its owner and a path never
// leaves the workspace.
export function createVisualPreviewHandlers<
  Workspace extends { workspaceId: string },
>(dependencies: {
  host: Pick<VisualPreviewHost, "open" | "close">;
  readText(workspace: Workspace, path: string): Promise<WorkspaceTextReadResult>;
}): OperationHandlers<
  typeof visualPreviewOperations,
  { sender: { id: number } },
  { workspace: Workspace; isCurrent(): boolean; assertCurrent(): void }
> {
  const { host, readText } = dependencies;
  return {
    visualPreview: async (input, { event, operation }) => {
      const scope = [event.sender.id, operation.workspace.workspaceId] as const;
      if (input.action === "close") {
        host.close(...scope, input.token);
        return { kind: "closed" as const };
      }
      let source: { kind: "file" | "inline"; html: string; offline?: boolean };
      if (input.action === "openFile") {
        const read = await readText(operation.workspace, input.path);
        operation.assertCurrent();
        const limit = VISUAL_PREVIEW_LIMITS.file / 1024;
        if (read.truncated)
          throw new Error(`This file is over ${limit} KiB. dohc previews up to ${limit} KiB.`);
        source = { kind: "file", html: read.text, offline: loadsFromWeb(read.text) };
      } else {
        source = { kind: input.kind, html: input.html };
      }
      const opened = await host.open({
        senderId: scope[0],
        workspaceId: scope[1],
        kind: source.kind,
        html: source.html,
      });
      if (!operation.isCurrent()) {
        host.close(...scope, opened.token);
        operation.assertCurrent();
      }
      return source.offline === undefined
        ? { kind: "opened" as const, ...opened }
        : { kind: "opened" as const, ...opened, offline: source.offline };
    },
  };
}
