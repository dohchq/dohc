import { ChevronsLeftRight, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { IconButton, PrimaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { canLinkInRoom } from "./CanvasRoom";
import { createStory, morningPicture, nightPicture } from "./canvasStoryFiles";
import type { CanvasContext } from "./types";
import "./canvasStory.css";

type Props = { ctx: CanvasContext; close: () => void; added(paths: string[]): void };

function Portrait() {
  const [split, setSplit] = useState(100);
  const scene =
    split === 50
      ? "Tess and Jun touch cups. The steam makes a heart."
      : split < 50
        ? "Sunrise. Jun opens the shop."
        : "Midnight. Tess closes the shop.";
  return (
    <div className="cv-story-picture">
      <img alt="" draggable={false} src={morningPicture} />
      <img
        alt=""
        draggable={false}
        src={nightPicture}
        style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
      />
      <input
        type="range"
        aria-label="Slide between sunrise and midnight"
        aria-valuetext={`${split}% midnight. ${scene}`}
        value={split}
        onChange={(event) => setSplit(event.currentTarget.valueAsNumber)}
      />
      <span aria-hidden style={{ left: `clamp(18px, ${split}%, 100% - 18px)` }}>
        <ChevronsLeftRight size={18} />
      </span>
    </div>
  );
}

export function CanvasStory(props: Props) {
  const { ctx } = props;
  if (!ctx.directOpen || ctx.openVersion || !canLinkInRoom(ctx.channel)) return null;
  const key = JSON.stringify([ctx.workspaceId, ctx.folder, ctx.channel.id, ctx.versionEpoch]);
  return <StoryDialog key={key} {...props} />;
}

function StoryDialog({ ctx, close, added }: Props) {
  const session = useWorkspaceSession();
  const { workspaceId, channel } = ctx;
  const intro = useId();
  const description = useId();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const attempt = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  // No workspace reads until the visitor chooses to add the files. Access
  // may have changed while they were looking at the picture.
  const access = useWorkspaceQuery(session, {
    key: channel.id,
    manual: true,
    load: async () => {
      const [{ channels }, { activeVersionId }] = await Promise.all([
        bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
        bridge().listWorkspaceVersions({ workspaceId }),
      ]);
      const room = channels.find((entry) => entry.id === channel.id);
      return activeVersionId === "main" && !!room && canLinkInRoom(room);
    },
  });

  async function add() {
    if (attempt.current) return;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setSaving(true);
    await access.retry();
    if (signal.aborted) return;
    if (access.error || !access.value) {
      setSaving(false);
      setFailure(
        access.error
          ? ipcErrorMessage(access.error, "Could not check access. No files were added.")
          : "This story needs a private canvas in Main. No files were added.",
      );
      return;
    }
    let paths: string[];
    try {
      paths = await createStory(ctx, signal);
    } catch (error) {
      if (signal.aborted) return;
      ctx.refresh();
      setSaving(false);
      setFailure(error instanceof Error ? error.message : "Check Files for the story folder.");
      return;
    }
    if (signal.aborted) return;
    ctx.refresh();
    ctx.open(paths.map((path) => ({ kind: "file", path })));
    added(paths);
    close();
  }

  return (
    <Overlay
      onClose={saving ? undefined : close}
      panelProps={{
        ...dialogPanel("Table for Two"),
        "aria-describedby": intro,
        className: "cv-story dohc-elevated rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <Portrait />
      <div className="cv-story-copy">
        <IconButton className="cv-story-close" aria-label="Close" disabled={saving} onClick={close}>
          <X size={16} />
        </IconButton>
        <h2 className="font-serif">Table for Two</h2>
        <p id={intro}>
          My brother Jun opens our noodle shop. I close it. Every year Ma asks for a picture of us
          together. Every year we send two.
        </p>
        {failure ? (
          <p role="alert" className="text-danger">
            {failure}
          </p>
        ) : (
          <footer>
            <p id={description}>
              Add three editable notes and two pictures in a new folder on this canvas.
            </p>
            <PrimaryButton aria-describedby={description} disabled={saving} onClick={add}>
              {saving ? "Adding files…" : "Add 5 files"}
            </PrimaryButton>
          </footer>
        )}
      </div>
    </Overlay>
  );
}
