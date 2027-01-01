import { createContext, useContext } from "react";
import { assetUrl } from "../editor/imageSrc";

// The shell already follows saves to paths with no file widget. Only the
// pictures need to listen, not every list and every row on the canvas.
export const CanvasFileRevision = createContext<(path: string) => string>(() => "0");

export function BoardPicture({
  workspaceId,
  path,
  expectedObjectId,
  className,
}: {
  workspaceId: string;
  path: string;
  expectedObjectId?: string;
  className?: string;
}) {
  const revision = useContext(CanvasFileRevision)(path);
  const src =
    assetUrl(workspaceId, path, expectedObjectId) +
    (expectedObjectId === undefined ? "?" : "&") +
    "v=" +
    revision;
  return (
    <img
      key={src}
      src={src}
      loading="lazy"
      decoding="async"
      draggable={false}
      alt=""
      className={className}
      onError={(event) => {
        event.currentTarget.hidden = true;
      }}
    />
  );
}
