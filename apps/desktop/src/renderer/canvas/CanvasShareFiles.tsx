import { useId, useState, type MouseEvent } from "react";
import { sharedCollectionOf } from "@dohc/security-contract/share-selector";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isCanvasFolder } from "../../canvasFolder";
import type { ShareAccess } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { basenameOf, dirnameOf } from "../path";
import { RetryRow, SecondaryButton, SectionLabel } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { layoutOf, reachOf, refreshShares, type OutsideFile } from "./outsideFiles";

const placeOf = (path: string) => {
  const folder = dirnameOf(path);
  return isCanvasFolder(folder) ? "In another canvas" : folder ? `In ${basenameOf(folder)}` : null;
};

// Opening or closing a picker can move a button or checkbox label under a
// second click. Cancel the label's native activation too.
export function onlyFirstClick(event: MouseEvent) {
  if (event.detail > 1) {
    event.preventDefault();
    event.stopPropagation();
  }
}

const LEVEL: Record<ShareAccess, string> = {
  view: "They can read it",
  comment: "They can read and comment",
  edit: "They can edit it",
};

type Moved = { from: string; to: string };

// Where a moved file is, and the folder it would go back to. The server can't say who opens a path
// that holds nothing now. A share of the whole home reaches the canvas too, so the top needs no check.
const placesOf = ({ from, to }: Moved) => [to, dirnameOf(from)].filter((path) => path !== "");

/**
 * The files on a canvas that a share of it doesn't reach, each with one click that moves it into
 * the canvas's folder, and back. A move shares nothing by itself: it's offered only while the server
 * says nobody can open the canvas, the file or the folder it goes back to, and checked again on the
 * click, so it changes nobody's access. Share does that.
 */
export function CanvasShareFiles(props: {
  workspaceId: string;
  folder: string;
  files: readonly OutsideFile[];
  /** The files already in the canvas's folder that a widget shows. */
  inside: readonly string[];
  /** The folders of the Document Collections the owner includes, whose records come along. */
  collections: readonly string[];
  access: ShareAccess;
  disabled: boolean;
  /** Changes when a share is made here, so who can open the canvas is asked again. */
  revision: string;
  onMoving: (moving: boolean) => void;
  onMoved: () => void;
}) {
  const { workspaceId, folder, inside, access } = props;
  const heading = useId();
  const [moved, setMoved] = useState<readonly Moved[]>([]);
  const [moving, setMoving] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ path: string; words: string } | null>(null);
  const outside = props.files.filter(
    ({ path }) => sharedCollectionOf(props.collections, path) === null,
  );
  const movable = outside.filter(({ stays }) => stays === null).map(({ path }) => path);
  const checked = [...movable, ...moved.flatMap(placesOf)];
  const reach = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([folder, checked, props.revision]),
    load: async () => {
      if (!checked.length) return null;
      await refreshShares(workspaceId);
      const [canvas, ...files] = await Promise.all(
        [layoutOf(folder), ...checked].map((path) => reachOf(workspaceId, path)),
      );
      return { canvas: canvas!, files: new Map(checked.map((path, i) => [path, files[i]!])) };
    },
  });
  const canvas = reach.value?.canvas;

  // A moved file keeps its row, under the path it came from, so its button stays put.
  const rows = [
    ...outside.map((file) => ({ ...file, to: moved.find((m) => m.from === file.path)?.to })),
    ...moved
      .filter((m) => inside.includes(m.to) && !outside.some((file) => file.path === m.from))
      .map((m) => ({ path: m.from, stays: null, to: m.to as string | undefined })),
  ].sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!rows.length) return null;
  const left = rows.filter((row) => row.to === undefined);

  async function move(path: string, to: string | undefined) {
    if (moving !== null) return;
    setMoving(path);
    props.onMoving(true);
    setFailed(null);
    try {
      await refreshShares(workspaceId);
      const reaches = await Promise.all(
        [layoutOf(folder), ...(to === undefined ? [path] : placesOf({ from: path, to }))].map(
          (at) => reachOf(workspaceId, at),
        ),
      );
      if (reaches.some((who) => who !== "nobody")) {
        void reach.retry();
        throw new Error(
          reaches.includes("unknown")
            ? "dohc couldn’t check who can open this file. Try again."
            : "Who can open this file or canvas changed, so it didn’t move.",
        );
      }
      if (to === undefined) {
        const result = await bridge().moveWorkspacePath({
          workspaceId,
          fromPath: path,
          toPath: `${folder}/${basenameOf(path)}`,
        });
        setMoved((now) => [...now, { from: path, to: result.path }]);
      } else {
        await bridge().moveWorkspacePath({ workspaceId, fromPath: to, toPath: path });
        setMoved((now) => now.filter((m) => m.from !== path));
      }
      props.onMoved();
    } catch (cause) {
      setFailed({ path, words: ipcErrorMessage(cause, "dohc could not move this file.") });
    } finally {
      setMoving(null);
      props.onMoving(false);
    }
  }

  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <SectionLabel as="h3" id={heading} className="m-0">
          Files outside this canvas
        </SectionLabel>
        {left.length ? (
          <p className="m-0 text-[12px] leading-4 text-muted">
            <span className="text-ink">
              They won’t see{" "}
              {left.length > 2
                ? `${left.length} of these files`
                : left.map((row) => fileDisplayName(row.path)).join(" or ")}
              .
            </span>{" "}
            {!movable.length
              ? null
              : canvas === "nobody"
                ? "Move a file here to include it. Images and files it links to stay behind."
                : canvas === "someone"
                  ? "Moving a file here would also show it to everyone who already has this canvas."
                  : null}
          </p>
        ) : null}
      </div>
      {canvas === "unknown" || reach.error !== null ? (
        <RetryRow testId="canvas-share-files-unchecked" onRetry={() => void reach.retry()}>
          dohc couldn’t check who can open this canvas.
        </RetryRow>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map(({ path, stays, to }) => {
          const name = fileDisplayName(path);
          const own = reach.value?.files.get(path);
          const offered =
            to === undefined
              ? stays === null && canvas === "nobody" && own === "nobody"
              : // Stays through a new check, so it keeps focus. The click checks again.
                canvas !== "someone" &&
                placesOf({ from: path, to }).every(
                  (at) => reach.value?.files.get(at) !== "someone",
                );
          const detail =
            to !== undefined
              ? LEVEL[access]
              : (stays ??
                (canvas === "nobody" && own === "someone" ? "Shared where it is" : placeOf(path)));
          return (
            <li key={path} className="flex flex-col gap-1" onClickCapture={onlyFirstClick}>
              <div className="flex items-center gap-2 text-[13px]">
                <span title={to ?? path} className="min-w-0 flex-1 truncate text-ink">
                  {name}
                </span>
                <span className="text-[12px] text-muted">{detail}</span>
                {offered ? (
                  <SecondaryButton
                    size="compact"
                    disabled={props.disabled}
                    // Not disabled, which would drop keyboard focus from the button pressed.
                    aria-disabled={moving !== null || undefined}
                    aria-label={to === undefined ? `Move ${name} here` : `Move ${name} back`}
                    onClick={() => void move(path, to)}
                  >
                    {moving === path ? "Moving…" : to === undefined ? "Move here" : "Move back"}
                  </SecondaryButton>
                ) : null}
              </div>
              {failed?.path === path ? (
                <p role="alert" className="m-0 text-[12px] leading-4 text-danger">
                  {failed.words}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
