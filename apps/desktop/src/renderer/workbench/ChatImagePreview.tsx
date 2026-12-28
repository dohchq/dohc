import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { ImageView } from "../ImageView";
import { dialogPanel, Overlay, PortalOverlays } from "../Overlay";
import { GhostButton, IconButton } from "../ui/controls";

type Picture = { path: string; name: string; src: string };

export function ChatImagePreview({
  current,
  close,
  sequence,
}: {
  current: Picture;
  close: () => void;
  sequence?: { index: number; count: number; move: (step: number) => void };
}) {
  return (
    <PortalOverlays.Provider value>
      <Overlay
        onClose={close}
        panelProps={{
          ...dialogPanel(current.name),
          className:
            "dohc-elevated flex h-[84vh] w-[min(94vw,1440px)] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
          onKeyDown: (event) => {
            if (
              event.defaultPrevented ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              !sequence ||
              sequence.count < 2
            )
              return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            // Leave horizontal scrolling to a zoomed-in image.
            if (
              event.target instanceof HTMLElement &&
              event.target.scrollWidth > event.target.clientWidth
            )
              return;
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            sequence.move(event.key === "ArrowLeft" ? -1 : 1);
          },
        }}
      >
        <div className="flex items-center gap-2 border-b border-line p-2">
          <GhostButton size="toolbar" onClick={close}>
            <ArrowLeft size={15} aria-hidden />
            {sequence ? "Back to question" : "Back to chat"}
          </GhostButton>
          <strong
            aria-live="polite"
            className="min-w-0 flex-1 truncate text-center text-sm"
            title={current.path}
          >
            {current.path}
          </strong>
          {sequence && sequence.count > 1 && (
            <>
              <IconButton
                aria-label="Previous image"
                className="size-8"
                onClick={() => sequence.move(-1)}
              >
                <ChevronLeft size={17} aria-hidden />
              </IconButton>
              <span className="text-xs tabular-nums text-muted">
                {sequence.index + 1} / {sequence.count}
              </span>
              <IconButton
                aria-label="Next image"
                className="size-8"
                onClick={() => sequence.move(1)}
              >
                <ChevronRight size={17} aria-hidden />
              </IconButton>
            </>
          )}
        </div>
        <ImageView key={current.src} url={current.src} path={current.path} />
      </Overlay>
    </PortalOverlays.Provider>
  );
}
