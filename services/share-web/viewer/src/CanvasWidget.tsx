import { isBrowserCard, isWorkCard, type Card } from "@dohc/workspace-contracts/canvas";
import type { BrowserCanvases } from "@dohc/workspace-contracts/canvas-view";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { Ended } from "./ChatChannel";
import { fileIcon, type IconName } from "./icons";
import { useKeptLists } from "./KeptListChanges";
import type { LiveNote } from "./liveNote";
import { MemberChats, useMemberListing } from "./MemberChats";
import { isMarkdown, type SharedFile } from "./model";
import { CollectionTable } from "./NamedCollections";
import { FileView, fileTitle, type BlobPreviewCache } from "./viewFiles";
import { ownerFilePath } from "./workspaceTarget";

export type OpenCanvas = NonNullable<BrowserCanvases["canvas"]>;
/** The home's files, which only a page's own images and links need. */
export type HomeFiles = readonly SharedFile[] | "too-many";

const CANT_OPEN = "This can't open in a browser. Open it in the dohc app.";
const noop = () => {};

/** What a card is called, and whether it opens to fill the view. */
export function widgetFace(
  card: Card,
  canvas: OpenCanvas,
): { title: string; icon: IconName; opens: boolean } {
  if (card.reference === "room")
    return { title: "Room", icon: "message", opens: canvas.room !== null };
  if (isBrowserCard(card))
    return {
      title: card.browser.title ?? new URL(card.browser.url).hostname,
      icon: "link",
      opens: false,
    };
  if (!isWorkCard(card)) return { title: "Newer widget", icon: "info", opens: false };
  const to = canvas.references[card.reference];
  switch (to?.kind) {
    case "file":
      return { title: fileTitle(to.path), icon: fileIcon(to.path), opens: true };
    case "collection":
      return { title: to.name, icon: "list", opens: true };
    case "documentCollection":
      return {
        title: to.path.slice(to.path.lastIndexOf("/") + 1),
        icon: "folder",
        opens: false,
      };
    case "app":
      return { title: to.name, icon: "grid", opens: false };
    default:
      return { title: "Widget", icon: "info", opens: false };
  }
}

/** The page a card shows, by its object ID, when this browser can edit it. */
export function pageToEdit(card: Card | undefined, canvas: OpenCanvas): string | null {
  const to = card && canvas.references[card.reference];
  return to?.kind === "file" && to.contentKind === "text" && isMarkdown(to.path)
    ? to.objectId
    : null;
}

/** What the one page being edited shares with the rest of the canvas. */
export type PageEditing = {
  /** Where the page says how its saving goes. */
  status: HTMLElement | null;
  toastSlot: HTMLElement | null;
  leave: MutableRefObject<LiveNote["leave"] | null>;
  nameFor(path: string): string;
  onUnsent(path: string, text: string, discarded?: boolean): void;
  /** The page moved since the canvas was read. */
  onMoved(): void;
};

/** A widget's contents. One that can't work here still says what it is and where it opens. */
export function WidgetBody(props: {
  card: Card;
  canvas: OpenCanvas;
  workspaceId: string;
  accountId: string;
  /** Where the home's log was when the canvas was read. */
  since: number;
  previewScope: string | null;
  shown: boolean;
  cache: BlobPreviewCache;
  files: HomeFiles;
  /** Counts the times the person discarded unsaved list changes. */
  discards: number;
  /** Set while this card's page is being edited. */
  editing: PageEditing | null;
  onNeedFiles(): void;
  onStaleBlob(path: string, blobSha256: string): Promise<boolean>;
  /** Opens a file a page links to: its own widget here, else the home's files. */
  onOpenFile(path: string): void;
  onDirty(cardId: string, dirty: boolean): void;
  onEnded(reason: Ended): void;
  leave(event: MouseEvent<HTMLAnchorElement>): void;
}) {
  const { card, canvas, workspaceId } = props;
  const lists = useKeptLists()?.lists;
  if (card.reference === "room")
    return canvas.room ? (
      <RoomBody
        key={canvas.room.channelWireId}
        workspaceId={workspaceId}
        accountId={props.accountId}
        channelWireId={canvas.room.channelWireId}
        since={props.since}
        shown={props.shown}
        onEnded={props.onEnded}
      />
    ) : (
      <Note>{CANT_OPEN}</Note>
    );
  if (isBrowserCard(card))
    return (
      <Note
        action={
          <a href={card.browser.url} target="_blank" rel="noopener noreferrer">
            Open page
          </a>
        }
      >
        {new URL(card.browser.url).hostname}
      </Note>
    );
  if (!isWorkCard(card))
    return <Note>This widget needs a newer dohc. Open this canvas in the dohc app.</Note>;
  const to = canvas.references[card.reference];
  switch (to?.kind) {
    case "file":
      return <FileBody {...props} file={to} />;
    case "collection":
      return (
        <CollectionTable
          key={`${to.datasetId}\n${to.tableId}\n${props.discards}`}
          target={{ workspaceId }}
          collection={{ datasetId: to.datasetId, name: to.name }}
          widget={{ tableId: to.tableId, ...(card.view ? { view: card.view } : {}) }}
          onDirty={(dirty) => props.onDirty(card.id, dirty)}
          onRefused={lists?.refused}
          onScreen={props.shown}
        />
      );
    case "documentCollection":
      return (
        <Note
          action={
            <a href={ownerFilePath(workspaceId, to.path)} onClick={props.leave}>
              Open in Files
            </a>
          }
        >
          A Collection of pages.
        </Note>
      );
    case "app":
      return to.url ? (
        <Note
          action={
            <a href={to.url} target="_blank" rel="noopener noreferrer">
              Open app
            </a>
          }
        >
          This app opens in its own tab.
        </Note>
      ) : (
        <Note>Open this app in the dohc app.</Note>
      );
    default:
      return <Note>{CANT_OPEN}</Note>;
  }
}

function Note({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="cv-note">
      <p>{children}</p>
      {action}
    </div>
  );
}

function FileBody(
  props: Pick<
    Parameters<typeof WidgetBody>[0],
    | "workspaceId"
    | "accountId"
    | "previewScope"
    | "editing"
    | "cache"
    | "files"
    | "onNeedFiles"
    | "onStaleBlob"
    | "onOpenFile"
  > & { file: SharedFile },
) {
  const { file, files, editing } = props;
  const [names, setNames] = useState(false);
  const { onNeedFiles } = props;
  const need = useCallback(() => {
    setNames(true);
    onNeedFiles();
  }, [onNeedFiles]);
  const [band, setBand] = useState<HTMLElement | null>(null),
    [draft, setDraft] = useState<HTMLElement | null>(null);
  const readView = (
    <>
      <FileView
        scope={props.previewScope}
        session={`owner.${props.workspaceId}`}
        file={file}
        files={files === "too-many" ? NO_FILES : (files as SharedFile[])}
        cache={props.cache}
        onSelect={props.onOpenFile}
        onStaleBlob={props.onStaleBlob}
        onMissingFile={need}
      />
      {names && files === "too-many" && isMarkdown(file.path) && (
        <p className="cv-aside">
          Open this page in the dohc app to see its images and linked files.
        </p>
      )}
    </>
  );
  if (!editing) return <div className="cv-page">{readView}</div>;
  return (
    <>
      <div className="page-band" ref={setBand} />
      <div className="workspace-kept" ref={setDraft} />
      <div className="cv-page">
        <PageEditor
          key={`${file.path}\n${file.objectId}`}
          target={{ workspaceId: props.workspaceId }}
          accountId={props.accountId}
          path={file.path}
          objectId={file.objectId}
          draftName={editing.nameFor(file.path)}
          readView={readView}
          statusSlot={editing.status}
          bandSlot={band}
          draftSlot={draft}
          toastSlot={editing.toastSlot}
          leave={editing.leave}
          onUnsent={(text, discarded) => editing.onUnsent(file.path, text, discarded)}
          onMoved={editing.onMoved}
        />
      </div>
    </>
  );
}

type LivePage = typeof import("./MemberLivePage").default;
/** The live editor, which loads only once someone edits a page. The page stays to read until then, and when it can't load. */
function PageEditor(props: ComponentProps<LivePage>) {
  const [editor, setEditor] = useState<{ Page: LivePage } | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let gone = false;
    setEditor("loading");
    import("./MemberLivePage").then(
      (module) => {
        if (!gone) setEditor({ Page: module.default });
      },
      () => {
        if (!gone) setEditor("failed");
      },
    );
    return () => {
      gone = true;
    };
  }, [attempt]);
  if (typeof editor === "object") return <editor.Page {...props} />;
  return (
    <>
      {editor === "failed" &&
        props.bandSlot &&
        createPortal(
          <>
            <p role="alert">
              dohc could not open the editor. Check your connection, then choose Try again. If that
              doesn't help, reload this page.
            </p>
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </>,
          props.bandSlot,
        )}
      {props.readView}
    </>
  );
}
const NO_FILES: SharedFile[] = [];

function RoomBody({
  workspaceId,
  accountId,
  channelWireId,
  since,
  shown,
  onEnded,
}: {
  workspaceId: string;
  accountId: string;
  channelWireId: string;
  since: number;
  shown: boolean;
  onEnded(reason: Ended): void;
}) {
  const refresh = useRef(noop);
  // The relay answers 404 for a Room the owner lost and for one that moved. Reading again tells them apart.
  const ended = useCallback(
    (reason: Ended) => {
      onEnded(reason);
      if (reason !== "signed-out") refresh.current();
    },
    [onEnded],
  );
  const listing = useMemberListing(String(new URLSearchParams({ workspaceId })), accountId, ended);
  useEffect(() => {
    refresh.current = listing.refresh;
  }, [listing.refresh]);
  return (
    <MemberChats
      only={channelWireId}
      found={listing.found}
      reads={listing.reads}
      onRetry={listing.retry}
      onMoved={noop}
      since={since}
      shown={shown}
      onEnded={ended}
      onUnread={noop}
      memberLevel="edit"
    />
  );
}
