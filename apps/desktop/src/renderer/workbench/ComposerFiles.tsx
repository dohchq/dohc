import { CanvasQuestions, WorkRef } from "./workReferences";
import { FileText, X } from "lucide-react";
import { useContext, useState } from "react";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { assetUrl } from "../editor/imageSrc";
import { basenameOf } from "../path";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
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
  const labels = useContext(CanvasQuestions)?.labels;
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
              <WorkRef
                reference={file.reference}
                recordLabel={labels?.get(file.reference)}
                interactive
                testId={props.testIdPrefix}
              />
              <button
                type="button"
                aria-label="Remove link"
                aria-description={labels?.get(file.reference)}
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
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onRemove}
        className="absolute right-1 top-1 flex size-[18px] items-center justify-center rounded-full bg-ink text-bg opacity-0 transition-opacity duration-75 group-hover:opacity-100 focus-visible:opacity-100 disabled:hidden"
      >
        <X size={12} strokeWidth={2.6} aria-hidden />
      </button>
    </li>
  );
}
