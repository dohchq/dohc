import { useCallback, useState, type ReactNode } from "react";
import { TextValueLink, type TextLinkPlace } from "@dohc/collection-views/text-link";
import { extractChatWorkReferenceTokens } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isMain } from "../../canvasLayout";
import { assetUrl } from "../editor/imageSrc";
import { dirnameOf } from "../path";
import { KindGlyph } from "../ui/KindGlyph";
import {
  useWorkReferenceLinks,
  useWorkReferenceView,
  type WorkReferenceLinks,
} from "../workbench/workReferences";
import { isImage } from "./canvasImageCompareModel";
import { canvasFolderLabel } from "./canvasPages";
import { canLinkInRoom } from "./CanvasRoom";
import { ordinaryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

// Only an exact work link in a text cell can open a source. A path typed
// into a list is just text. Resolve again on each click, including after moves.
export function CanvasListLinks({ ctx, children }: { ctx: CanvasContext; children: ReactNode }) {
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
  );
  const render = useCallback(
    (text: string, place: TextLinkPlace) => {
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
  return <TextValueLink.Provider value={render}>{children}</TextValueLink.Provider>;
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
  place: TextLinkPlace;
}) {
  const view = useWorkReferenceView(links, reference);
  const [broken, setBroken] = useState<string>();
  if (!view) return <span className="text-xs text-muted">Finding file…</span>;
  if (view.open?.to !== "file" || !isMain(view.versionId) || !ordinaryFile(view.open.path))
    return <span className="text-xs text-muted">File unavailable</span>;
  const { path } = view.open;
  const folder = dirnameOf(path);
  const where = canvasFolderLabel(folder, canvasTitles) ?? folder;
  const name = [fileDisplayName(path), where].filter(Boolean).join(" · ");
  const picture = place === "board" && broken !== path && isImage({ kind: "file", path });
  return (
    <button
      type="button"
      role="link"
      tabIndex={place === "grid" ? -1 : 0}
      className="flex min-w-0 max-w-full flex-col items-start gap-1 rounded-md text-left text-[12px] text-muted hover:text-ink hover:underline"
      aria-label={"Open original " + name}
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
        <img
          src={assetUrl(workspaceId, path)}
          loading="lazy"
          decoding="async"
          draggable={false}
          alt=""
          className="h-24 w-full rounded-md bg-panel-2 object-contain"
          onError={() => setBroken(path)}
        />
      )}
      <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-panel-2 px-1.5 py-0.5">
        <KindGlyph kind={fileKindForPath(path)} size={13} className="shrink-0" />
        <span className="truncate">{name}</span>
      </span>
    </button>
  );
}
