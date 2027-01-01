import { useCallback, useContext, type ReactNode } from "react";
import { TextValueLink, type TextLinkPlace } from "@dohc/collection-views/text-link";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isMain } from "../../canvasLayout";
import { dirnameOf } from "../path";
import { KindGlyph } from "../ui/KindGlyph";
import {
  useWorkReferenceLinks,
  useWorkReferenceView,
  type WorkReferenceLinks,
} from "../workbench/workReferences";
import { BoardPicture, CanvasFileRevision } from "./BoardPicture";
import { isImage } from "./canvasImageCompareModel";
import { canvasFolderLabel } from "./canvasPages";
import { canLinkInRoom } from "./CanvasRoom";
import { ordinaryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

export function CanvasListLinks({ ctx, children }: { ctx: CanvasContext; children: ReactNode }) {
  const render = useCanvasListLinks(ctx);
  return <TextValueLink.Provider value={render}>{children}</TextValueLink.Provider>;
}

// Only an exact work link in a text cell can open a source. A path typed
// into a list is just text. Resolve again on each click, including after moves.
export function useCanvasListLinks(ctx: CanvasContext) {
  const { workspaceId, open, report, versionEpoch, canvasTitles } = ctx;
  const local = ctx.directOpen && !ctx.openVersion && canLinkInRoom(ctx.channel);
  const links = useWorkReferenceLinks(
    workspaceId,
    {
      open(target, _openIn, reference) {
        if (!local || !reference || target.to !== "file" || !ordinaryFile(target.path))
          return false;
        open({ kind: "file", path: target.path }, undefined, { original: reference });
      },
      failed: (error, retry) => report("Couldn’t open the original file.", error, retry),
    },
    versionEpoch,
    ctx.files,
    useContext(CanvasFileRevision),
  );
  return useCallback(
    (text: string, place: TextLinkPlace | "label") => {
      if (!text.startsWith("@[work:")) return null;
      const token = extractChatWorkReferenceTokens(text)[0];
      if (!token || token.text !== text) return null;
      if (!local) return <span className="text-xs text-muted">File link unavailable</span>;
      return (
        <FileLink
          key={token.reference}
          workspaceId={workspaceId}
          canvasTitles={canvasTitles}
          links={links}
          reference={token.reference}
          place={place}
        />
      );
    },
    [local, links, workspaceId, canvasTitles],
  );
}

function FileLink({
  workspaceId,
  canvasTitles,
  links,
  reference,
  place,
}: {
  workspaceId: string;
  canvasTitles: CanvasContext["canvasTitles"];
  links: WorkReferenceLinks;
  reference: string;
  place: TextLinkPlace | "label";
}) {
  const view = useWorkReferenceView(links, reference);
  const path = view?.open?.to === "file" ? view.open.path : undefined;
  if (view && (!path || !isMain(view.versionId) || !ordinaryFile(path)))
    return <span className="text-xs text-muted">File unavailable</span>;
  const folder = path ? dirnameOf(path) : "";
  const where = canvasFolderLabel(folder, canvasTitles) ?? folder;
  const name = path ? [fileDisplayName(path), where].filter(Boolean).join(" · ") : undefined;
  if (place === "label") return <bdi>{name ?? "Finding file…"}</bdi>;
  // Keep the same keyboard target during a refresh, without showing the old path.
  const picture = path && place === "board" && isImage({ kind: "file", path });
  return (
    <button
      type="button"
      role="link"
      tabIndex={!path || place === "grid" ? -1 : 0}
      aria-busy={!path || undefined}
      className="flex min-w-0 max-w-full flex-col items-start gap-1 rounded-md text-left text-[12px] text-muted hover:text-ink hover:underline"
      aria-label={name && "Open original " + name}
      title={name}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      }}
      onClick={(e) => {
        e.stopPropagation();
        void links.open(reference);
      }}
    >
      {picture && (
        <BoardPicture
          workspaceId={workspaceId}
          path={path}
          revision={view?.fileRevision}
          className="h-24 w-full rounded-md bg-panel-2 object-contain"
        />
      )}
      <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-panel-2 px-1.5 py-0.5">
        {path && <KindGlyph kind={fileKindForPath(path)} size={13} className="shrink-0" />}
        <span className="truncate">{name ?? "Finding file…"}</span>
      </span>
    </button>
  );
}
