import { createContext, useContext } from "react";
import { assetUrl } from "../editor/imageSrc";

// The shell also follows paths with no file widget. Resolved links carry
// the revision that their path was verified against.
export const CanvasFileRevision = createContext<(path: string) => string>(() => "0");

export function BoardPicture({
  workspaceId,
  path,
  expectedObjectId,
  className,
  revision,
}: {
  workspaceId: string;
  path: string;
  expectedObjectId?: string;
  className?: string;
  revision?: string;
}) {
  const currentRevision = useContext(CanvasFileRevision);
  const src =
    assetUrl(workspaceId, path, expectedObjectId) +
    (expectedObjectId === undefined ? "?" : "&") +
    "v=" +
    (revision ?? currentRevision(path));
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
