import { WorkRef } from "./workReferences";
import { Play, X } from "lucide-react";
import { useState } from "react";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { assetUrl } from "../editor/imageSrc";
import { basenameOf, dirnameOf } from "../path";
import { KindGlyph } from "../ui/KindGlyph";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import { chatFileLook } from "./chatFileLook";
import type { ComposerFile as AddedFile } from "@dohc/workspace-contracts/chat-draft";

export function ComposerFiles(props: {
  testIdPrefix: string;
  files: readonly AddedFile[];
  readPath: (path: string) => string;
  disabled: boolean;
  onRemove: (index: number) => void;
  className: string;
}) {
  const workspaceId = useShownWorkspaceId();
  return (
    <ul
      className={`flex max-h-30 flex-wrap gap-2 overflow-y-auto ${props.className}`}
      aria-label={
        props.files.some((file) => "reference" in file) ? "Added links and files" : "Added files"
      }
    >
      {props.files.map((file, index) => {
        const key = `${file.text}:${props.files.slice(0, index).filter((other) => other.text === file.text).length}`;
        if ("reference" in file)
          return (
            <li
              key={key}
              data-testid={`${props.testIdPrefix}-added-link`}
              className="flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-line bg-panel-2 px-1.5 py-1"
            >
              <WorkRef reference={file.reference} interactive testId={props.testIdPrefix} />
              <button
                type="button"
                aria-label="Remove link"
                title="Remove link"
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-ink"
                disabled={props.disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => props.onRemove(index)}
              >
                <X size={13} aria-hidden />
              </button>
            </li>
          );
        return (
          <ComposerFile
            key={key}
            testIdPrefix={props.testIdPrefix}
            path={file.path}
            src={workspaceId ? assetUrl(workspaceId, props.readPath(file.path)) : null}
            disabled={props.disabled}
            onRemove={() => props.onRemove(index)}
          />
        );
      })}
    </ul>
  );
}

const REMOVE =
  "absolute right-1 top-1 flex size-[18px] items-center justify-center rounded-full bg-ink/75 text-bg opacity-80 transition-opacity duration-75 hover:bg-ink hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 disabled:hidden";

function ComposerFile(props: {
  testIdPrefix: string;
  path: string;
  src: string | null;
  disabled: boolean;
  onRemove: () => void;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const name = basenameOf(props.path);
  const look = chatFileLook(props.path);
  const picture = props.src !== null && failed !== props.src && look === "image";
  const folder = dirnameOf(props.path);
  const detail = `${look === "video" ? "Video" : fileKindForPath(props.path).name}${folder ? ` · ${folder}` : ""}`;
  const removeIcon = <X size={12} strokeWidth={2.6} aria-hidden />;
  return (
    <li
      title={props.path}
      data-testid={`${props.testIdPrefix}-added-file`}
      data-path={props.path}
      data-look={look}
      className={`group relative flex h-14 shrink-0 overflow-hidden rounded-lg border border-line bg-panel-2 ${
        picture ? "w-14" : "w-52 max-w-full items-center gap-2.5 pl-2 pr-7"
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
          {look === "video" ? (
            <span className="grid size-10 shrink-0 place-items-center rounded-md bg-ink text-bg">
              <Play size={15} aria-hidden fill="currentColor" strokeWidth={0} />
            </span>
          ) : (
            <span className="grid size-10 shrink-0 place-items-center rounded-md border border-line bg-bg text-muted">
              <KindGlyph kind={fileKindForPath(props.path)} size={16} />
            </span>
          )}
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-[12px] font-medium leading-4 text-ink">{name}</span>
            <span className="truncate text-[11px] leading-[14px] text-muted">{detail}</span>
          </span>
        </>
      )}
      <button
        type="button"
        data-testid={`${props.testIdPrefix}-added-file-remove`}
        aria-label={`Remove ${name}`}
        title="Remove from message and keep the workspace copy"
        disabled={props.disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onRemove}
        className={REMOVE}
      >
        {removeIcon}
      </button>
    </li>
  );
}
