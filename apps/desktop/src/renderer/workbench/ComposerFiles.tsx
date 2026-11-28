import { FileText, X } from "lucide-react";
import { useState } from "react";
import type { ChatFileReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { assetUrl } from "../editor/imageSrc";
import { basenameOf } from "../path";
import { useShownWorkspaceId } from "../workspace/workspaceSession";

// The files added to a draft, as previews above its words: a picture for an
// image, and the name for anything else.
export function ComposerFiles(props: {
  testIdPrefix: string;
  files: readonly ChatFileReferenceToken[];
  // Where this workspace keeps a linked file, when that differs from its link.
  readPath: (path: string) => string;
  disabled: boolean;
  onRemove: (index: number) => void;
  className: string;
}) {
  const workspaceId = useShownWorkspaceId();
  return (
    <ul className={`flex flex-wrap gap-2 ${props.className}`} aria-label="Added files">
      {props.files.map((file, index) => (
        <ComposerFile
          // Not the position: removing one file must not reload the others.
          key={`${file.text}:${props.files.slice(0, index).filter((other) => other.text === file.text).length}`}
          testIdPrefix={props.testIdPrefix}
          path={file.path}
          src={workspaceId ? assetUrl(workspaceId, props.readPath(file.path)) : null}
          disabled={props.disabled}
          onRemove={() => props.onRemove(index)}
        />
      ))}
    </ul>
  );
}

function ComposerFile(props: {
  testIdPrefix: string;
  path: string;
  src: string | null;
  disabled: boolean;
  onRemove: () => void;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const name = basenameOf(props.path);
  const picture =
    props.src !== null &&
    failed !== props.src &&
    fileKindForPath(props.path).displayKind === "image";
  return (
    <li
      title={props.path}
      data-testid={`${props.testIdPrefix}-added-file`}
      data-path={props.path}
      className={`group relative flex h-14 shrink-0 overflow-hidden rounded-lg border border-line bg-panel-2 ${
        picture ? "w-14" : "max-w-48 items-center gap-2 pl-2.5 pr-7"
      }`}
    >
      {picture ? (
        <img
          src={props.src ?? undefined}
          alt={name}
          decoding="async"
          draggable={false}
          onError={() => setFailed(props.src)}
          className="size-full object-cover"
        />
      ) : (
        <>
          <FileText size={16} aria-hidden className="shrink-0 text-muted" />
          <span className="min-w-0 truncate text-[12px] font-medium text-ink">{name}</span>
        </>
      )}
      <button
        type="button"
        data-testid={`${props.testIdPrefix}-added-file-remove`}
        aria-label={`Remove ${name}`}
        title="Remove"
        disabled={props.disabled}
        // The text box keeps focus, so typing carries on.
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onRemove}
        className="absolute right-1 top-1 flex size-[18px] items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity duration-75 group-hover:opacity-100 focus-visible:opacity-100 disabled:hidden"
      >
        <X size={12} strokeWidth={2.6} aria-hidden />
      </button>
    </li>
  );
}
