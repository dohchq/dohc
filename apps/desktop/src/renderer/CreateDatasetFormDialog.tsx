import { CreationPartialError } from "@dohc/cli/creation";
import { nameSlug, isPortableNamePath } from "@dohc/workspace-contracts/names";
import { useEffect, useId, useRef, useState } from "react";
import { useCollectionTask } from "./useCollectionRequest";
import {
  DATASET_MAX_FIELDS,
  datasetColumnFields,
  type DatasetColumnField,
  type DatasetDescription,
} from "@dohc/security-contract/dataset";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { APP_BACKEND_OPERATION_FILES } from "@dohc/security-contract/app-backend";
import { FileCode2, LockKeyhole, Store } from "lucide-react";
import { DatasetFormPreview } from "./collections/CreationPreview";
import { formFields } from "./collections/formFields";
import { FieldTypeIcon } from "@dohc/collection-views/values";
import { dialogPanel, Overlay } from "./Overlay";
import { PrimaryButton, SecondaryButton } from "./ui/controls";
import { inputClass, selectClass } from "./collections/FieldForm";
import {
  CollectionMigrationReviewDialog,
  type CollectionMigrationReviewDialogProps,
} from "./CollectionMigrationReviewDialog";
import type { DatasetMigrationPreparation } from "@dohc/cli/dataset";
import { isFormCreate } from "./transactionalCollectionModel";

export interface CreateDatasetFormInput {
  datasetId: string;
  revision: number;
  revisionSha256: string;
  tableId: string;
  createOperationId: string;
  appRoot: string;
  title: string;
  fieldIds: string[];
  relationChoices?: Array<{ fieldId: string; operationId: string; labelFieldId: string }>;
}
export interface CreateDatasetFormDialogProps {
  workspaceId: string;
  dataset: DatasetDescription;
  tableId: string;
  onClose(): void;
  onCreate(input: CreateDatasetFormInput, signal: AbortSignal): Promise<void>;
  onLoadSource?(signal: AbortSignal): Promise<{ path: string; source: string; sha256: string }>;
  onPrepareChoices?(
    input: { fieldId: string; labelFieldId: string },
    signal: AbortSignal,
  ): Promise<DatasetMigrationPreparation>;
  onApproveChoices?: CollectionMigrationReviewDialogProps["onApprove"];
  onDiscardChoices?: CollectionMigrationReviewDialogProps["onDiscard"];
  onLoadPreview?: CollectionMigrationReviewDialogProps["onLoadPreview"];
  onError(fallback: string, error: unknown, retry: (() => void) | null): void;
}

export function CreateDatasetFormDialog(props: CreateDatasetFormDialogProps) {
  return (
    <ScopedCreateForm
      key={JSON.stringify([props.workspaceId, props.dataset, props.tableId])}
      {...props}
    />
  );
}

function ScopedCreateForm(props: CreateDatasetFormDialogProps) {
  const { dataset, tableId } = props;
  const table = dataset.tables.find((candidate) => candidate.tableId === tableId);
  const operations = dataset.operations.filter(
    (operation) => operation.tableId === tableId && isFormCreate(operation),
  );
  const [operationId, setOperationId] = useState(operations[0]?.operationId ?? "");
  const create = operations.find((operation) => operation.operationId === operationId);
  const [selection, setSelection] = useState<string[] | null>(null);
  const {
    allowed,
    required,
    unavailable,
    fieldIds: selected,
    preview,
  } = formFields(table, create, selection);
  const hasRelated = preview.some((field) => field.type === "relation");
  const [guestOnly, setGuestOnly] = useState(false);
  const maker = useId();
  const edits = useRef(0);
  const [relationChoices, setRelationChoices] = useState<
    NonNullable<CreateDatasetFormInput["relationChoices"]>
  >([]);
  function choiceActions(field: Omit<DatasetColumnField, "sqlColumn">) {
    const relation = field.relation;
    if (!relation || relation.datasetId !== dataset.datasetId) return [];
    const target = dataset.tables.find((candidate) => candidate.tableId === relation.tableId);
    return dataset.operations
      .filter(
        (action) =>
          action.kind === "read" &&
          action.readOnly &&
          action.access === "link" &&
          action.rowFilter?.equals !== "caller.id" &&
          action.tableId === relation.tableId &&
          action.fieldIds.includes(relation.fieldId),
      )
      .flatMap((action) =>
        (target ? datasetColumnFields(target) : [])
          .filter(
            (label) =>
              ["text", "number", "select"].includes(label.type) &&
              action.fieldIds.includes(label.fieldId) &&
              action.fieldIds.every((id) => id === relation.fieldId || id === label.fieldId),
          )
          .map((label) => ({ action, label })),
      );
  }
  const [appRoot, setAppRoot] = useState(`${nameSlug(dataset.name) || "collection"}-form`);
  const [title, setTitle] = useState(() => {
    const suggested = `${dataset.name} form`;
    return suggested.length <= 200 && !/\bform$/iu.test(dataset.name) ? suggested : dataset.name;
  });
  const [pending, setPending] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [source, setSource] = useState<{ path: string; source: string; sha256: string } | null>(
    null,
  );
  const [loadingSource, setLoadingSource] = useState(false);
  const [publicLabels, setPublicLabels] = useState<Record<string, string>>({});
  const [review, setReview] = useState<{
    preparation: DatasetMigrationPreparation;
    input: { fieldId: string; labelFieldId: string };
  } | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const returnFocus = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  function close() {
    props.onClose();
    if (returnFocus.current?.isConnected) returnFocus.current.focus();
  }
  const sourceFolder = useRef<HTMLDetailsElement>(null);
  const { locked, run } = useCollectionTask();
  useEffect(() => {
    first.current?.focus();
  }, []);

  function loadSource() {
    const load = props.onLoadSource;
    if (!load) return;
    return run(
      setLoadingSource,
      async (signal) => {
        const result = await load(signal);
        if (!signal.aborted) setSource(result);
      },
      (error, retry) =>
        props.onError("dohc could not load the approved action source.", error, retry),
    );
  }
  function prepareChoices(input: { fieldId: string; labelFieldId: string }) {
    const prepare = props.onPrepareChoices;
    if (!prepare) return;
    return run(
      setPending,
      async (signal) => {
        const preparation = await prepare(input, signal);
        if (signal.aborted) return;
        if (
          preparation.expected.workspaceId !== props.workspaceId ||
          preparation.revision.datasetId !== dataset.datasetId ||
          preparation.previousRevision.revisionSha256 !== dataset.revisionSha256
        ) {
          throw Error(
            "This review belongs to another Collection revision. Refresh the Collection.",
          );
        }
        setReview({ preparation, input });
      },
      (error, retry) => props.onError("dohc could not prepare public choices.", error, retry),
    );
  }

  function execute(input: CreateDatasetFormInput) {
    const submitted = edits.current;
    return run(
      setPending,
      async (signal) => {
        // A notice can retry a failed write long after a field was taken off the form.
        if (submitted !== edits.current) {
          setInvalid("The form changed. Review the fields and choose Create form again.");
          return;
        }
        setInvalid(null);
        await props.onCreate(input, signal);
      },
      (cause, retry) =>
        props.onError(
          "dohc could not create this form.",
          cause,
          cause instanceof CreationPartialError && cause.partial.retry.mode === "remove-and-retry"
            ? null
            : retry,
        ),
    );
  }
  if (
    review &&
    props.onPrepareChoices &&
    props.onApproveChoices &&
    props.onDiscardChoices &&
    props.onLoadPreview
  ) {
    return (
      <CollectionMigrationReviewDialog
        workspaceId={props.workspaceId}
        datasetId={dataset.datasetId}
        initialPreparation={review.preparation}
        generatedChange
        onPrepare={(_input, signal) => props.onPrepareChoices!(review.input, signal)}
        onApprove={props.onApproveChoices}
        onDiscard={props.onDiscardChoices}
        onLoadPreview={props.onLoadPreview}
        onError={props.onError}
        onClose={close}
      />
    );
  }
  function submit(): void {
    if (!create || locked.current || guestOnly) return;
    const root = appRoot.trim(),
      formTitle = title.trim();
    if (!isShareablePath(root) || !isPortableNamePath(root, 900)) {
      if (sourceFolder.current) {
        sourceFolder.current.open = true;
        sourceFolder.current.querySelector("input")?.focus();
      }
      setInvalid("Choose a workspace folder for the form.");
      return;
    }
    if (!formTitle || formTitle.length > 200 || /[\u0000-\u001f\u007f]/u.test(formTitle)) {
      setInvalid("Use a form title with 1 to 200 characters.");
      return;
    }
    if (!selected.length || selected.length > DATASET_MAX_FIELDS) {
      setInvalid(`Show 1 to ${DATASET_MAX_FIELDS} fields on the form.`);
      return;
    }
    const fields = allowed.filter((field) => selected.includes(field.fieldId));
    if (
      required.filter((field) => field.type === "attachment").length > APP_BACKEND_OPERATION_FILES
    ) {
      setInvalid(
        `A response can include ${APP_BACKEND_OPERATION_FILES} files. Make additional file fields optional before creating this form.`,
      );
      return;
    }
    if (
      fields.some(
        (field) =>
          field.type === "relation" &&
          !relationChoices.some(
            (choice) =>
              choice.fieldId === field.fieldId &&
              choiceActions(field).some(
                (candidate) =>
                  candidate.action.operationId === choice.operationId &&
                  candidate.label.fieldId === choice.labelFieldId,
              ),
          ),
      )
    ) {
      setInvalid("Choose an approved public read action for each related-record field.");
      return;
    }
    const choices = relationChoices.filter((choice) => selected.includes(choice.fieldId));
    void execute({
      datasetId: dataset.datasetId,
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      tableId,
      createOperationId: create.operationId,
      appRoot: root,
      title: formTitle,
      fieldIds: selected,
      ...(choices.length ? { relationChoices: choices } : {}),
    });
  }
  if (!table || !create)
    return (
      <Overlay onClose={close} panelProps={dialogPanel("Create form")}>
        <div className="dohc-elevated w-130 max-w-[85vw] rounded-xl border border-line bg-panel p-5">
          <h2 className="m-0 text-base font-semibold text-ink">Create form</h2>
          <p className="mt-2 text-[13px] text-muted">
            This Collection has no approved public create action.
          </p>
          <SecondaryButton className="mt-3" onClick={close}>
            Close
          </SecondaryButton>
        </div>
      </Overlay>
    );
  return (
    <Overlay
      onClose={pending ? undefined : guestOnly ? () => setGuestOnly(false) : close}
      panelProps={
        guestOnly
          ? {
              ...dialogPanel("Local guest preview"),
              className:
                "fixed inset-0 bg-panel-2 pt-[env(titlebar-area-height,40px)] pb-[var(--dohc-toast-room,0px)]",
            }
          : dialogPanel("Create form")
      }
    >
      <div
        data-testid="create-dataset-form-dialog"
        className={
          guestOnly
            ? "h-full"
            : "dohc-elevated flex h-[min(720px,85vh)] max-h-[max(240px,calc(100dvh_-_7rem_-_var(--dohc-toast-room,0px)))] w-[980px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-line bg-panel"
        }
      >
        <div
          className={
            guestOnly
              ? "h-full"
              : "min-h-0 flex-1 overflow-y-auto min-[800px]:grid min-[800px]:grid-cols-[minmax(0,0.85fr)_minmax(0,1fr)] min-[800px]:overflow-hidden"
          }
        >
          <form
            id={maker}
            hidden={guestOnly}
            onChangeCapture={() => {
              edits.current++;
            }}
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
            className={
              guestOnly ? "hidden" : "flex min-w-0 flex-col gap-4 p-5 min-[800px]:overflow-y-auto"
            }
          >
            <header>
              <h2 className="m-0 flex items-center gap-2 text-base font-semibold text-ink">
                <Store size={18} aria-hidden />
                Create form
              </h2>
              <p className="m-0 mt-1 wrap-anywhere text-[13px] text-muted">
                Choose what guests can submit to{" "}
                <strong className="font-medium text-ink">
                  {dataset.name}
                  {dataset.name !== table.name ? ` · ${table.name}` : ""}
                </strong>
                .
              </p>
            </header>
            <label className="text-[12px] text-muted">
              Form title
              <input
                ref={first}
                aria-label="Form title"
                value={title}
                maxLength={200}
                disabled={pending}
                className={`${inputClass} mt-1`}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>

            {operations.length > 1 ? (
              <label className="text-[12px] text-muted">
                Create action
                <select
                  aria-label="Create action"
                  value={operationId}
                  disabled={pending}
                  className={`${selectClass} mt-1`}
                  onChange={(event) => {
                    setOperationId(event.target.value);
                    setSelection(null);
                    setRelationChoices([]);
                    setInvalid(null);
                  }}
                >
                  {operations.map((operation) => (
                    <option key={operation.operationId} value={operation.operationId}>
                      {operation.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <fieldset disabled={pending} className="m-0 flex flex-col border-0 p-0">
              <legend className="mb-2 w-full text-[12px] font-medium text-ink">
                List fields
                <span className="float-right tabular-nums text-muted" aria-live="polite">
                  {selected.length} of {allowed.length + unavailable.length} on form
                </span>
              </legend>
              {allowed.map((field) => (
                <div key={field.fieldId} className="mb-1">
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2.5 text-[13px] text-ink transition-colors hover:bg-hover has-checked:bg-bg has-disabled:cursor-default">
                    <input
                      aria-label={field.name}
                      type="checkbox"
                      checked={selected.includes(field.fieldId)}
                      disabled={required.includes(field)}
                      className="accent-accent"
                      onChange={(event) => {
                        setInvalid(null);
                        if (field.type === "relation" && !event.target.checked)
                          setRelationChoices((current) =>
                            current.filter((choice) => choice.fieldId !== field.fieldId),
                          );
                        setSelection(
                          event.target.checked
                            ? [...selected, field.fieldId]
                            : selected.filter((id) => id !== field.fieldId),
                        );
                      }}
                    />
                    <FieldTypeIcon type={field.type} />
                    <span className="min-w-0 flex-1 break-words">{field.name}</span>
                    {selected.includes(field.fieldId) ? (
                      <span className="text-[12px] font-medium text-success">
                        {required.includes(field) ? "Required" : "On form"}
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-[12px] text-muted">
                        <LockKeyhole size={12} aria-hidden />
                        Off form
                      </span>
                    )}
                  </label>
                  {field.type === "relation" && selected.includes(field.fieldId) ? (
                    <div className="ml-6 mt-2 flex flex-col gap-1">
                      <label className="text-[12px] text-muted">
                        Public choices
                        <select
                          aria-label={`Public choices for ${field.name}`}
                          className={selectClass}
                          value={(() => {
                            const choice = relationChoices.find(
                              (choice) => choice.fieldId === field.fieldId,
                            );
                            return choice ? `${choice.operationId}:${choice.labelFieldId}` : "";
                          })()}
                          onChange={(event) => {
                            const [operationId, labelFieldId] = event.target.value.split(":");
                            setRelationChoices((current) => [
                              ...current.filter((choice) => choice.fieldId !== field.fieldId),
                              ...(operationId && labelFieldId
                                ? [{ fieldId: field.fieldId, operationId, labelFieldId }]
                                : []),
                            ]);
                          }}
                        >
                          <option value="">Choose a public read action</option>
                          {choiceActions(field).map(({ action, label }) => (
                            <option
                              key={`${action.operationId}:${label.fieldId}`}
                              value={`${action.operationId}:${label.fieldId}`}
                            >
                              {action.label} · {label.name} ({action.name})
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="m-0 text-[12px] text-muted">
                        Anyone with this form can call the selected action and read its complete
                        output. Review its source before sharing.
                      </p>
                      {props.onPrepareChoices && field.relation?.datasetId === dataset.datasetId ? (
                        <details>
                          <summary className="cursor-pointer text-[12px] text-ink">
                            Create public choices
                          </summary>
                          <p className="text-[12px] text-muted">
                            The new action exposes every related record's ID and selected label.
                            Choose a label safe to share.
                          </p>
                          <label className="text-[12px] text-muted">
                            Public label
                            <select
                              aria-label={`Public label for ${field.name}`}
                              className={selectClass}
                              value={publicLabels[field.fieldId] ?? ""}
                              onChange={(event) =>
                                setPublicLabels((current) => ({
                                  ...current,
                                  [field.fieldId]: event.target.value,
                                }))
                              }
                            >
                              <option value="">Choose a label</option>
                              {dataset.tables
                                .find((table) => table.tableId === field.relation?.tableId)
                                ?.fields.filter((label) =>
                                  // Row rules give choices a generated read: it searches text and select, and needs a label.
                                  dataset.operations.some(
                                    (operation) => operation.rowFilter || operation.rowStamp,
                                  )
                                    ? (label.type === "text" || label.type === "select") &&
                                      label.required
                                    : ["text", "number", "select"].includes(label.type),
                                )
                                .map((label) => (
                                  <option key={label.fieldId} value={label.fieldId}>
                                    {label.name}
                                  </option>
                                ))}
                            </select>
                          </label>
                          <p className="text-[12px] text-muted">
                            This changes the Collection's rules. Existing apps need review before
                            using the new revision.
                          </p>
                          <p className="text-[12px] text-muted">
                            After approving, open Create form again and choose the new public
                            action.
                          </p>
                          <SecondaryButton
                            disabled={pending || !publicLabels[field.fieldId]}
                            onClick={() =>
                              void prepareChoices({
                                fieldId: field.fieldId,
                                labelFieldId: publicLabels[field.fieldId]!,
                              })
                            }
                          >
                            Review public choices
                          </SecondaryButton>
                        </details>
                      ) : choiceActions(field).length === 0 ? (
                        <p className="m-0 text-[12px] text-muted">
                          Approve a public read action for the related ID and label in this
                          Collection, then reopen this form.
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
              {unavailable.length > 0 && (
                <p className="mt-2 flex items-start gap-2 text-[12px] text-muted">
                  <LockKeyhole size={14} className="mt-0.5 shrink-0" aria-hidden />
                  <span className="wrap-anywhere">
                    This form can’t ask for {unavailable.map((field) => field.name).join(", ")}.
                  </span>
                </p>
              )}
            </fieldset>
            <p className="m-0 flex items-start gap-2 text-[12px] text-muted">
              <LockKeyhole size={14} className="mt-0.5 shrink-0" aria-hidden />
              {hasRelated
                ? "Related choices use a separate read action. Your Room stays out of the form."
                : "Only checked fields can be submitted. Existing records and Room stay out of the form."}
            </p>
            {hasRelated && props.onLoadSource ? (
              <div className="flex flex-col gap-2">
                <SecondaryButton
                  disabled={pending || loadingSource}
                  onClick={() => void loadSource()}
                >
                  {loadingSource ? "Loading source…" : "Review action source"}
                </SecondaryButton>
                {source ? (
                  <details open>
                    <summary className="text-[12px] text-ink">Approved action source</summary>
                    <p className="break-all text-[12px] text-muted">
                      {source.path}
                      <br />
                      <span className="font-mono">{source.sha256}</span>
                    </p>
                    <pre className="max-h-60 overflow-auto rounded-md border border-line bg-bg p-2 text-[12px] text-ink">
                      {source.source}
                    </pre>
                  </details>
                ) : null}
              </div>
            ) : null}
            <details ref={sourceFolder} className="text-[12px] text-muted">
              <summary className="cursor-pointer text-ink">
                <FileCode2
                  size={14}
                  strokeWidth={1.9}
                  aria-hidden="true"
                  className="mr-1.5 inline-block"
                />
                Source folder{" "}
                <span className="ml-2 break-all text-[12px] text-muted">{appRoot}</span>
              </summary>
              <div className="mt-2">
                <p className="mb-2 mt-0">The app source stays in this workspace folder.</p>
                <label className="text-[12px] text-muted">
                  App folder
                  <input
                    aria-label="App folder"
                    value={appRoot}
                    disabled={pending}
                    className={`${inputClass} mt-1`}
                    onChange={(event) => setAppRoot(event.target.value)}
                  />
                </label>
              </div>
            </details>
          </form>
          <DatasetFormPreview
            key={operationId}
            title={title}
            fields={preview}
            guestOnly={guestOnly}
            onToggleGuest={() => {
              edits.current++;
              setGuestOnly(!guestOnly);
            }}
            pending={pending}
          />
        </div>
        <div
          hidden={guestOnly}
          className={
            guestOnly ? "hidden" : "flex shrink-0 flex-col gap-3 border-t border-line px-5 py-4"
          }
        >
          {invalid ? (
            <p role="alert" className="m-0 text-[12px] text-danger">
              {invalid}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p className="m-0 mr-auto text-[12px] text-muted">
              Review access before the app runs. Creating a form doesn’t publish it.
            </p>
            <SecondaryButton disabled={pending} onClick={close}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit" form={maker} disabled={pending || !selected.length}>
              {pending ? "Creating…" : "Create form"}
            </PrimaryButton>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
