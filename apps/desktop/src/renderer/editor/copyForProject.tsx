import { createContext, useMemo, type ReactNode } from "react";
import type { CanvasContext } from "../canvas/types";
import { basenameOf, dirnameOf } from "../path";

export type Project = {
  workspaceId: string;
  folder: string;
  room: string;
  path: string;
  reference: string;
  epoch?: number;
  refresh: CanvasContext["refresh"];
  open: CanvasContext["open"];
};

export const CopyProject = createContext<Project | null>(null);

// Only the private canvas that owns this note supplies the action. Don't
// subscribe a live editor to every change of the canvas's file listing.
export function CopyForProject({
  ctx,
  path,
  reference,
  children,
}: {
  ctx: CanvasContext;
  path: string;
  reference?: string;
  children: ReactNode;
}) {
  const { workspaceId, folder, channel, refresh, open, versionEpoch: epoch } = ctx;
  const room = channel.id;
  const active =
    ctx.directOpen &&
    !ctx.openVersion &&
    dirnameOf(path) === folder &&
    !basenameOf(path).startsWith("Copies of ");
  const project = useMemo(
    () =>
      active && reference
        ? { workspaceId, folder, room, path, reference, epoch, refresh, open }
        : null,
    [active, workspaceId, folder, room, path, reference, epoch, refresh, open],
  );
  return <CopyProject value={project}>{children}</CopyProject>;
}
