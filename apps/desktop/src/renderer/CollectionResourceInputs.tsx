import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useCollectionRequest, useCollectionTask } from "./useCollectionRequest";
import { isComposingKey } from "./ui/keys";
import {
  APP_BACKEND_UPLOAD_BYTES,
  type AppBackendFile,
  type AppBackendJson,
} from "@dohc/security-contract/app-backend";
import type { TransactionalField } from "./transactionalCollectionModel";
import { inputClass } from "./collections/FieldForm";
import { FieldError, SecondaryButton } from "./ui/controls";
import {
  downloadCollectionFile,
  type CollectionResourceScope,
  type CollectionResources,
  type CollectionResourceError,
  type CollectionRelationOption,
  type CollectionUploadRequest,
} from "./transactionalCollectionResources";

interface InputProps {
  scope: CollectionResourceScope;
  field: TransactionalField;
  value: AppBackendJson;
  onChange(value: AppBackendJson): void;
  onError: CollectionResourceError;
}

/** Marks a field whose value is wrong and points it at its error. */
export const invalidField = (describedBy: string | undefined) =>
  describedBy === undefined
    ? {}
    : ({ "aria-invalid": true, "aria-describedby": describedBy } as const);

export function CollectionAttachmentInput(
  props: InputProps & {
    upload: NonNullable<CollectionResources["uploadFile"]>;
    onBusy(busy: boolean): void;
  },
) {
  const errorId = useId();
  const [file, setFile] = useState<AppBackendFile | null>(null),
    [pending, setPending] = useState(false),
    [invalid, setInvalid] = useState<string | null>(null);
  const { alive, active } = useCollectionRequest();
  const locked = useRef(false);
  async function upload(request: CollectionUploadRequest): Promise<void> {
    if (!alive.current || locked.current) return;
    locked.current = true;
    const abort = new AbortController();
    active.current = abort;
    setPending(true);
    props.onBusy(true);
    setInvalid(null);
    try {
      const uploaded = await props.upload(request, abort.signal);
      if (!alive.current || abort.signal.aborted) return;
      if (uploaded.name !== request.file.name || uploaded.byteLength !== request.file.size)
        throw new Error("The Collection returned a different file.");
      setFile(uploaded);
      props.onChange(uploaded.fileId);
    } catch (cause) {
      if (alive.current && !abort.signal.aborted)
        props.onError(`dohc could not upload ${request.file.name}.`, cause, () => {
          if (alive.current) void upload(request);
        });
      // An upload ends its busy state even when its input closed first, as when a record's panel closes, so the page unlocks.
    } finally {
      if (alive.current) {
        locked.current = false;
        setPending(false);
      }
      props.onBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <input
        type="file"
        aria-label={props.field.name}
        {...invalidField(invalid ? errorId : undefined)}
        disabled={pending}
        className={`${inputClass} cursor-pointer py-1 text-[12px] text-muted file:mr-2.5 file:cursor-pointer file:rounded-md file:border file:border-line file:bg-panel-2 file:px-2.5 file:py-1 file:text-[12px] file:font-medium file:text-ink hover:file:bg-hover disabled:cursor-not-allowed`}
        onChange={(event) => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (!selected) return;
          if (selected.size < 1) {
            setInvalid("Choose a non-empty file.");
            return;
          }
          if (selected.size > APP_BACKEND_UPLOAD_BYTES) {
            setInvalid(
              `File exceeded the ${APP_BACKEND_UPLOAD_BYTES} bytes (${Math.round(APP_BACKEND_UPLOAD_BYTES / 1024 / 1024)} MiB) limit. It used ${selected.size} bytes.`,
            );
            return;
          }
          void upload({
            ...props.scope,
            fieldId: props.field.fieldId,
            file: selected,
            idempotencyKey: crypto.randomUUID(),
          });
        }}
      />
      {pending ? (
        <span role="status" className="text-[12px] text-muted">
          Uploading…
        </span>
      ) : props.value ? (
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-muted">
            {file?.fileId === props.value
              ? `${file.name} · ${file.byteLength} bytes · Save to attach`
              : "Attached file"}
          </span>
          <SecondaryButton
            onClick={() => {
              setFile(null);
              setInvalid(null);
              props.onChange(null);
            }}
          >
            Remove file
          </SecondaryButton>
        </div>
      ) : (
        <span className="text-[12px] text-subtle">
          Up to {Math.round(APP_BACKEND_UPLOAD_BYTES / 1024 / 1024)} MiB
        </span>
      )}
      {invalid ? <FieldError id={errorId}>{invalid}</FieldError> : null}
    </div>
  );
}

export function CollectionAttachmentCell(props: {
  scope: CollectionResourceScope;
  fieldName: string;
  fileId: string;
  read: NonNullable<CollectionResources["readFile"]>;
  onError: CollectionResourceError;
}) {
  const [pending, setPending] = useState(false);
  const { run } = useCollectionTask();
  function download() {
    return run(
      setPending,
      async (signal) => {
        const response = await props.read({ ...props.scope, fileId: props.fileId }, signal);
        if (!signal.aborted) downloadCollectionFile(props.fileId, response);
      },
      (cause, retry) => props.onError(`dohc could not download ${props.fieldName}.`, cause, retry),
    );
  }
  return (
    <SecondaryButton
      size="row"
      className="max-w-full truncate"
      title={`Download ${props.fieldName}`}
      disabled={pending}
      onClick={() => void download()}
    >
      {pending ? "Downloading…" : `Download ${props.fieldName}`}
    </SecondaryButton>
  );
}

export function CollectionRelationInput(
  props: InputProps & {
    resolve: NonNullable<CollectionResources["resolveRelation"]>;
    initialLabels?: ReadonlyMap<string, string>;
  },
) {
  const errorId = useId();
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState(""),
    [options, setOptions] = useState<CollectionRelationOption[]>([]),
    [pending, setPending] = useState(false),
    [hasMore, setHasMore] = useState(false),
    [invalid, setInvalid] = useState<string | null>(null);
  const { alive, active } = useCollectionRequest();
  const debounceTimer = useRef<number | null>(null);
  const cancelDebounce = () => {
    if (debounceTimer.current !== null) {
      window.clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
  };
  useLayoutEffect(() => cancelDebounce, []);
  const values =
    props.value === null ? [] : Array.isArray(props.value) ? props.value : [props.value];
  async function load(term: string): Promise<void> {
    if (!alive.current) return;
    active.current?.abort();
    const abort = new AbortController();
    active.current = abort;
    setFailed(false);
    setPending(true);
    try {
      const response = await props.resolve(
        { ...props.scope, fieldId: props.field.fieldId, search: term, limit: 20 },
        abort.signal,
      );
      if (abort.signal.aborted) return;
      if (new Set(response.options.map((option) => option.value)).size !== response.options.length)
        throw new Error("The Collection returned duplicate related records.");
      setOptions(response.options);
      setHasMore(response.hasMore);
    } catch (cause) {
      if (abort.signal.aborted) return;
      setFailed(true);
      props.onError(`dohc could not find records for ${props.field.name}.`, cause, () => {
        if (!abort.signal.aborted) void load(term);
      });
    } finally {
      if (!abort.signal.aborted) setPending(false);
    }
  }
  useEffect(() => {
    void load("");
  }, []);
  return (
    <fieldset aria-label={props.field.name} className="m-0 flex flex-col gap-2 border-0 p-0">
      <div className="flex gap-2">
        <input
          aria-label={`Search ${props.field.name}`}
          {...invalidField(invalid ? errorId : undefined)}
          type="search"
          maxLength={200}
          value={search}
          className={inputClass}
          onChange={(event) => {
            const next = event.target.value;
            active.current?.abort();
            setPending(true);
            setSearch(next);
            cancelDebounce();
            debounceTimer.current = window.setTimeout(() => {
              debounceTimer.current = null;
              void load(next);
            }, 200);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposingKey(event)) {
              event.preventDefault();
              cancelDebounce();
              void load(search);
            }
          }}
        />
        <SecondaryButton
          onClick={() => {
            cancelDebounce();
            void load(search);
          }}
        >
          Find records
        </SecondaryButton>
      </div>
      {values.map((value) => (
        <div key={JSON.stringify(value)} className="flex items-center gap-2 text-[12px] text-ink">
          <span>
            {options.find((option) => option.value === value)?.label ??
              props.initialLabels?.get(JSON.stringify(value)) ??
              String(value)}
          </span>
          <SecondaryButton
            aria-label={`Remove ${String(value)} from ${props.field.name}`}
            onClick={() => {
              setInvalid(null);
              props.onChange(
                props.field.relation?.many ? values.filter((entry) => entry !== value) : null,
              );
            }}
          >
            Remove
          </SecondaryButton>
        </div>
      ))}
      {pending ? (
        <span role="status" className="text-[12px] text-muted">
          Finding records…
        </span>
      ) : failed ? null : (
        <div className="flex max-h-40 flex-col gap-1 overflow-auto">
          {options
            .filter((option) => !values.includes(option.value))
            .map((option) => (
              <SecondaryButton
                key={JSON.stringify(option.value)}
                disabled={option.value === ""}
                onClick={() => {
                  if (props.field.relation?.many && values.length >= 100) {
                    setInvalid("Choose up to 100 related records.");
                    return;
                  }
                  setInvalid(null);
                  props.onChange(
                    props.field.relation?.many ? [...values, option.value] : option.value,
                  );
                }}
              >
                {option.value === "" ? `${option.label || "Record"} (empty key)` : option.label}
              </SecondaryButton>
            ))}
          {options.length === 0 ? (
            <span className="text-[12px] text-muted">No records match your search.</span>
          ) : null}
          {hasMore ? (
            <span className="text-[12px] text-muted">More records match. Narrow your search.</span>
          ) : null}
        </div>
      )}
      {invalid ? <FieldError id={errorId}>{invalid}</FieldError> : null}
    </fieldset>
  );
}
