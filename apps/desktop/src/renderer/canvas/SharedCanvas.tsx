import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { AppWindow, Globe, LockKeyhole, MessageCircle, Table2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { browserCardSource, isBrowserCard, isKnownCard, workReferences } from "../../canvasLayout";
import { placement } from "../../canvasPlacement";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import type { RefreshCauses } from "../refreshCauses";
import type { PathAllows } from "../shell/pathAllows";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { CanvasFileIcon } from "./CanvasArtwork";
import { CanvasFile, type FileContext } from "./CanvasFile";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import { sourceName } from "./canvasReport";
import { readLayout, resolveCards } from "./canvasStore";
import type { Camera, Placement, Report, Source } from "./types";
import "./shell.css";

type Props = {
  // The received share's own copy. Nothing here opens it as a home.
  workspaceId: string;
  canvasId: string;
  files: readonly WorkspaceFileEntry[];
  folders: readonly string[];
  // Moves when a pull or a version change may have changed what the canvas shows.
  revision: number;
  // What the share's own Files view refreshes on, and whether access ended.
  refreshCauses: RefreshCauses;
  accessEnded: boolean;
  allowsFor: (path: string) => PathAllows;
  onOpenFile: (path: string) => void;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
};

const ICONS = { room: MessageCircle, app: AppWindow, browser: Globe, table: Table2 };
// Widgets a shared canvas doesn't run yet. A web page would load in this
// person's signed-in browser, and an app would run as its owner's.
const LATER: Record<keyof typeof ICONS, string> = {
  room: "The Room isn't available in shared canvases yet.",
  app: "Apps don't run in shared canvases yet.",
  browser: "Web pages don't open in shared canvases.",
  table: "Lists aren't available in shared canvases yet.",
};

// A received canvas as its owner arranged it. It reads the layout and looks up
// the widgets' sources in the share's copy, and changes neither.
export function SharedCanvas(props: Props) {
  const { workspaceId, canvasId, files, folders, revision, allowsFor, onOpenFile } = props;
  const { refreshCauses, accessEnded, report, notice } = props;
  const canvas = useWorkspaceQuery(useWorkspaceSession(), {
    key: `shared-canvas:${canvasId}`,
    manual: true,
    load: async () => {
      const { layout } = await readLayout(workspaceId, canvasId);
      const references = workReferences(layout.cards);
      const sources = references.length
        ? await resolveCards(workspaceId, references)
        : new Map<string, Source>();
      return { layout, sources };
    },
  });
  const reread = canvas.retry;
  // A pull lists the files again, and can bring a new layout or sources.
  useEffect(() => void reread(), [reread, files, revision]);
  useEffect(() => {
    if (canvas.error)
      report(
        "dohc could not show this canvas.",
        canvas.error,
        () => void reread(),
        "shared-canvas",
      );
  }, [canvas.error, report, reread]);

  const value = canvas.value;
  const placements = useMemo(
    () =>
      (value?.layout.cards ?? [])
        .filter(isKnownCard)
        .map((card) =>
          placement(
            card,
            isBrowserCard(card)
              ? browserCardSource(card)
              : card.reference === "room"
                ? { kind: "room" }
                : value?.sources.get(card.reference),
          ),
        ),
    [value],
  );
  const stage = useRef<CanvasStageHandle>(null);
  const camera = useRef<Camera>({ x: 0, y: 0, zoom: 1 });
  const fitted = useRef(false);
  useLayoutEffect(() => {
    if (fitted.current || !placements.length) return;
    fitted.current = true;
    stage.current?.restore(null);
  }, [placements]);
  const [focused, setActive] = useState<string | null>(null);
  const [opened, setExpanded] = useState<string | null>(null);
  // The owner can remove a widget while it's focused or expanded here.
  const shown = (id: string | null) => (placements.some((p) => p.id === id) ? id : null);
  const active = shown(focused);
  const expanded = shown(opened);
  // Forget it too, so the owner undoing the removal doesn't reopen it here.
  useEffect(() => {
    if (focused !== active) setActive(null);
    if (opened !== expanded) setExpanded(null);
  }, [focused, active, opened, expanded]);

  const ctx = useMemo<FileContext>(
    () => ({
      workspaceId,
      files,
      folders,
      report,
      notice,
      // A link in a page opens its file in Files.
      open: (source) => {
        const first = Array.isArray(source) ? source[0] : source;
        if (first?.kind === "file") onOpenFile(first.path);
      },
    }),
    [workspaceId, files, folders, report, notice, onOpenFile],
  );
  const renderTitle = useCallback(({ source }: Placement) => {
    if (!source)
      return (
        <span className="cv-heading">
          <LockKeyhole size={16} />
          <span>Not shared</span>
        </span>
      );
    if (source.kind === "file")
      return (
        <span className="cv-heading">
          <CanvasFileIcon path={source.path} />
          <span>{fileDisplayName(source.path)}</span>
        </span>
      );
    const Icon = ICONS[source.kind];
    return (
      <span className="cv-heading">
        <Icon size={16} />
        <span>{sourceName(source)}</span>
      </span>
    );
  }, []);
  const renderBody = useCallback(
    ({ source }: Placement) =>
      source?.kind === "file" ? (
        <div className="cv-file">
          <CanvasFile
            ctx={ctx}
            path={source.path}
            revision={revision}
            allows={allowsFor(source.path)}
            refreshCauses={refreshCauses}
            accessEnded={accessEnded}
          />
        </div>
      ) : (
        <div className="cv-empty px-4">
          <p>{source ? LATER[source.kind] : "This item isn't part of this share."}</p>
          {source?.kind === "browser" && <p className="wrap-anywhere select-text">{source.url}</p>}
        </div>
      ),
    [ctx, revision, allowsFor, refreshCauses, accessEnded],
  );

  return (
    <div className="cv-shared" role="region" aria-labelledby={`cv-shared-${canvasId}`}>
      <h2 id={`cv-shared-${canvasId}`} className="cv-shared-title">
        {value?.layout.title ?? "Canvas"}
      </h2>
      {value ? (
        <CanvasStage
          ref={stage}
          placements={placements}
          camera={camera.current}
          activeId={active}
          expandedId={expanded}
          onCamera={(next) => void (camera.current = next)}
          onFocus={setActive}
          onExpand={(id) => setExpanded(expanded === id ? null : id)}
          renderTitle={renderTitle}
          renderBody={renderBody}
        />
      ) : (
        <p role="status" className="cv-empty">
          {canvas.error ? "This canvas can't be shown. Its files are in Files." : "Opening…"}
        </p>
      )}
    </div>
  );
}
