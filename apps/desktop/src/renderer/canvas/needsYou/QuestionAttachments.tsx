import { scanChatLinks } from "@dohc/workspace-contracts/chat-mentions";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import { ArrowLeft, ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { ChatAttachmentRecord, ChatMessageRecord } from "../../../ipc/bridgeContract";
import { assetUrl } from "../../editor/imageSrc";
import { ImageView } from "../../ImageView";
import { dialogPanel, Overlay, PortalOverlays } from "../../Overlay";
import { basenameOf } from "../../path";
import { GhostButton, IconButton } from "../../ui/controls";
import { MiddleCutName } from "../../ui/MiddleCutName";
import { Ref } from "../../ui/Ref";
import {
  fileReferenceKey,
  resolveFileMentionNavigationTargets,
} from "../../workbench/chatFileMentions";
import { useShownWorkspaceId } from "../../workspace/workspaceSession";
import "./questionAttachments.css";

type Picture = { path: string; name: string; src: string };
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// ChatMarkdown already shows links in the body. Only the attachment record
// supplies a path here, never a name a person or agent typed into the question.
function extraFiles(message: ChatMessageRecord, workspaceId: string) {
  const images: Picture[] = [];
  const files: ChatAttachmentRecord[] = [];
  const attachments = message.attachments ?? [];
  if (!attachments.length) return { images, files };
  const inline = resolveFileMentionNavigationTargets(
    scanChatLinks(message.body).files,
    attachments,
  );
  const seen = new Set(Array.from(inline.values(), fileReferenceKey));
  for (const file of attachments) {
    if (file.messageId !== message.id || file.threadId !== message.threadId) continue;
    const { pathHint: path, headingAnchor } = file;
    if (!path || !isSafeRelativePath(path)) {
      files.push({ ...file, pathHint: undefined });
      continue;
    }
    const key = fileReferenceKey({ path, headingAnchor });
    if (seen.has(key)) continue;
    seen.add(key);
    if (!headingAnchor && fileKindForPath(path).displayKind === "image") {
      images.push({
        path,
        name: basenameOf(path),
        src: assetUrl(workspaceId, path, file.objectId),
      });
    } else files.push(file);
  }
  images.sort((a, b) => byName.compare(a.name, b.name));
  return { images, files };
}

export function QuestionAttachments({
  message,
  workspaceId,
  onOpenPath,
}: {
  message: ChatMessageRecord;
  workspaceId: string;
  onOpenPath?: (path: string) => void;
}) {
  const shown = useShownWorkspaceId();
  const { images, files } = useMemo(() => extraFiles(message, workspaceId), [message, workspaceId]);
  if (shown !== workspaceId || message.deletedAtMs !== undefined) return null;
  return (
    <>
      {images.length > 0 && (
        <Pictures
          key={JSON.stringify([workspaceId, message.threadId, message.id])}
          images={images}
        />
      )}
      {files.length > 0 && (
        <div className="flex flex-none flex-wrap gap-1.5">
          {files.map(({ attachmentId, pathHint, headingText }) =>
            pathHint ? (
              <Ref
                key={attachmentId}
                path={pathHint}
                heading={headingText}
                onOpen={onOpenPath ? () => onOpenPath(pathHint) : undefined}
              />
            ) : (
              <Ref key={attachmentId} path="" title="Attachment" />
            ),
          )}
        </div>
      )}
    </>
  );
}

function Thumbnail({ src, name }: { src: string; name: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span className="text-xs text-muted">Preview unavailable</span>
  ) : (
    <img
      src={src}
      alt={name}
      draggable={false}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className="size-full object-contain"
    />
  );
}

function Pictures({ images }: { images: Picture[] }) {
  const [expanded, expand] = useState(false);
  const [selected, select] = useState<string | null>(null);
  const index = images.findIndex((image) => image.src === selected);
  const current = images[index];
  const close = () => select(null);
  const move = (step: number) =>
    select(images[(index + step + images.length) % images.length]!.src);
  return (
    <div className="cv-question-pictures">
      {(expanded ? images : images.slice(0, 2)).map(({ path, name, src }) => {
        const label = images.some((other) => other.path !== path && other.name === name)
          ? path
          : name;
        return (
          <button
            type="button"
            key={src}
            className="cv-question-picture"
            aria-label={`Preview ${label}`}
            aria-haspopup="dialog"
            title={path}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              select(src);
            }}
          >
            <span>
              <Thumbnail src={src} name={name} />
            </span>
            <span>
              <MiddleCutName name={label} />
              <Maximize2 size={12} aria-hidden />
            </span>
          </button>
        );
      })}
      {images.length > 2 && (
        <GhostButton
          className="col-span-full justify-self-start"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          {expanded ? "Show fewer images" : `Show all ${images.length} images`}
        </GhostButton>
      )}
      {current && (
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
                  images.length < 2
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
                move(event.key === "ArrowLeft" ? -1 : 1);
              },
            }}
          >
            <div className="flex items-center gap-2 border-b border-line p-2">
              <GhostButton size="toolbar" onClick={close}>
                <ArrowLeft size={15} aria-hidden />
                Back to question
              </GhostButton>
              <strong
                aria-live="polite"
                className="min-w-0 flex-1 truncate text-center text-sm"
                title={current.path}
              >
                {current.path}
              </strong>
              {images.length > 1 && (
                <>
                  <IconButton
                    aria-label="Previous image"
                    className="size-8"
                    onClick={() => move(-1)}
                  >
                    <ChevronLeft size={17} aria-hidden />
                  </IconButton>
                  <span className="text-xs tabular-nums text-muted">
                    {index + 1} / {images.length}
                  </span>
                  <IconButton aria-label="Next image" className="size-8" onClick={() => move(1)}>
                    <ChevronRight size={17} aria-hidden />
                  </IconButton>
                </>
              )}
            </div>
            <ImageView key={current.src} url={current.src} path={current.path} />
          </Overlay>
        </PortalOverlays.Provider>
      )}
    </div>
  );
}
