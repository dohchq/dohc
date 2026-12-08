import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import islandPoster from "./assets/workshop-island-poster.png";
import islandPreview from "./assets/workshop-island-preview.png";
import { bridge } from "./bridge";
import type { Workspace } from "./DesktopWorkspaceShell";
import { ipcErrorMessage } from "./ipcError";
import { LazySitePreviewPage } from "./shell/lazyViews";
import { SecondaryButton } from "./ui/controls";

// Play Workshop Island: a new workspace holding the example game, opened on
// the island's tab. The preview drifts once, then rests on its last frame.
export function WorkshopIslandCard(props: {
  onWorkspaceReady: (workspace: Workspace, island: true) => void;
}) {
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The picture that covers Play's wait, ready before the window switches.
  useEffect(() => void (new Image().src = islandPoster), []);

  async function play() {
    if (playing) return;
    setPlaying(true);
    setError(null);
    void LazySitePreviewPage.preload();
    try {
      props.onWorkspaceReady(await bridge().playWorkshopIsland({}), true);
    } catch (cause) {
      if (!isCloudSyncFolderCancelled(cause)) setError(ipcErrorMessage(cause));
      setPlaying(false);
    }
  }

  return (
    <section
      data-testid="workshop-island-card"
      aria-labelledby="workshop-island-title"
      className="dohc-elevated flex w-64 max-w-full flex-col overflow-hidden rounded-xl border border-line bg-panel"
    >
      <div className="h-36 overflow-hidden border-b border-line">
        <img
          src={islandPreview}
          alt=""
          draggable={false}
          className="dohc-island-drift h-full w-[115%] max-w-none object-cover [image-rendering:pixelated]"
        />
      </div>
      <div className="flex flex-col gap-4 p-5">
        <div className="flex flex-col gap-1">
          <h2 id="workshop-island-title" className="m-0 text-sm font-medium text-ink">
            Workshop Island
          </h2>
          <p className="m-0 text-[12px] leading-5 text-muted">
            A short game in a new workspace, approved and ready to play. You play it with a
            Collection, its History, and app review.
          </p>
        </div>
        {error ? (
          <p role="alert" className="-mt-2 m-0 text-xs leading-relaxed text-danger">
            {error}
          </p>
        ) : null}
        <SecondaryButton
          data-testid="workshop-island-play"
          disabled={playing}
          onClick={() => void play()}
          className="inline-flex items-center justify-center gap-1.5"
        >
          <Play size={14} strokeWidth={1.9} aria-hidden className="shrink-0" />
          {playing ? "Starting…" : "Play Workshop Island"}
        </SecondaryButton>
      </div>
    </section>
  );
}
