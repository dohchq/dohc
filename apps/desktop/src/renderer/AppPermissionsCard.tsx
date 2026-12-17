import { useEffect, useId, useRef, useState } from "react";
import {
  CalendarDays,
  Check,
  Eye,
  Globe,
  Info,
  KeyRound,
  Link as LinkIcon,
  Lock,
  Monitor,
  Pencil,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Table2,
  Trash2,
  TriangleAlert,
  User,
  Users,
  Bot,
  LogIn,
} from "lucide-react";
import type { AddressedDatasetDescription } from "@dohc/cli/dataset";
import type { AppDatasetCapability, DatasetRevision } from "@dohc/security-contract/dataset";
import { hasGeneratedDatasetOperations } from "@dohc/security-contract/dataset-operations";
import type { AppExternalOperation } from "@dohc/security-contract/app-external";
import type { AppCollectionCapability } from "@dohc/security-contract/app-publication";
import { collectionsRefusalError } from "../ipc/errorWords";
import { bridge } from "./bridge";
import { Pill, RetryRow, SectionLabel } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { SwitchControl } from "./settings/SettingRow";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";

export type AppCapability = AppDatasetCapability | AppCollectionCapability;
export type ReportPermissionError = (
  fallback: string,
  error: unknown,
  retry: (() => void) | null,
) => void;

type Operation = AppDatasetCapability["operations"][number];
type Kind = NonNullable<Operation["display"]>["kind"];
type Mark = { text: string; added: boolean };
type Row = {
  key: string;
  kind: Kind | null;
  label: string;
  fields: Mark[];
  added: boolean;
  name?: string;
};
type Access = {
  key: string;
  name: string;
  alias?: string;
  path?: string;
  reads: Row[];
  changes: Row[];
};

const kindIcons = { read: Eye, create: Plus, edit: Pencil, delete: Trash2, action: Play } as const;

function labelOf({ display }: Operation): string {
  if (!display) return "Records";
  const prefix = display.table ? `${display.table}: ` : "";
  switch (display.kind) {
    case "read":
      return `${prefix}Reads records`;
    case "create":
      return `${prefix}Adds records`;
    case "edit":
      return `${prefix}Edits records`;
    case "delete":
      return `${prefix}Deletes records`;
    case "action":
      return `${prefix}Runs "${display.label}"`;
  }
}

const unmarked = (fields: readonly string[]): Mark[] =>
  fields.map((text) => ({ text, added: false }));

function createFieldsWidened(
  capability: AppDatasetCapability,
  approved: AppDatasetCapability,
  operationId: string,
): boolean {
  const prior = approved.createFields?.find((entry) => entry.operationId === operationId);
  if (!prior) return false;
  const next = capability.createFields?.find((entry) => entry.operationId === operationId);
  if (!next) return true;
  return next.fieldIds.some((fieldId) => !prior.fieldIds.includes(fieldId));
}

function operationRow(
  operation: Operation,
  capability: AppDatasetCapability,
  same: AppDatasetCapability | undefined,
): Row {
  const display = operation.display;
  const fields = display?.fields ?? [];
  const base = {
    key: operation.operationId,
    kind: display?.kind ?? null,
    label: labelOf(operation),
  };
  const prior = same?.operations.find((entry) => entry.operationId === operation.operationId);
  if (!same || !prior) {
    return {
      ...base,
      fields: unmarked(fields),
      added: !!same && !same.operationIds.includes(operation.operationId),
    };
  }
  const priorDisplay = prior.display;
  const isNew = (field: string) => !!priorDisplay && !priorDisplay.fields.includes(field);
  if (
    display &&
    priorDisplay &&
    display.kind === priorDisplay.kind &&
    (display.kind === "read" || display.kind === "create" || display.kind === "edit") &&
    fields.length > 0 &&
    priorDisplay.fields.length > 0 &&
    fields.some(isNew)
  ) {
    return { ...base, fields: fields.map((text) => ({ text, added: isNew(text) })), added: false };
  }
  const expanded =
    createFieldsWidened(capability, same, operation.operationId) ||
    (display !== undefined &&
      priorDisplay !== undefined &&
      (display.kind !== priorDisplay.kind ||
        display.label !== priorDisplay.label ||
        fields.some(isNew)));
  return { ...base, fields: unmarked(fields), added: expanded };
}

function mergedRows(rows: Row[]): Row[] {
  const byGroup = new Map<string, Row>();
  for (const row of rows) {
    const group =
      row.kind === "action"
        ? `action ${row.key}`
        : JSON.stringify([row.label, row.fields.map((field) => field.text)]);
    const seen = byGroup.get(group);
    if (!seen) {
      byGroup.set(group, { ...row, fields: row.fields.map((field) => ({ ...field })) });
      continue;
    }
    seen.added ||= row.added;
    row.fields.forEach((field, index) => {
      seen.fields[index]!.added ||= field.added;
    });
  }
  return [...byGroup.values()];
}

function collectionRows(
  capability: AppCollectionCapability,
  marks: (fields: readonly string[], kind: "read" | "create") => Mark[],
): Pick<Access, "reads" | "changes"> {
  const row = (kind: "read" | "create", fields: readonly string[]): Row[] =>
    fields.length
      ? [
          {
            key: kind,
            kind,
            label: kind === "read" ? "Reads records" : "Adds records",
            fields: marks(fields, kind),
            added: false,
          },
        ]
      : [];
  return {
    reads: row("read", capability.readFields),
    changes: row("create", capability.allowedFields),
  };
}

function accessOf(capability: AppCapability, approved: readonly AppCapability[] | null): Access {
  if (capability.kind === "dataset") {
    const same = approved?.find(
      (value): value is AppDatasetCapability =>
        value.kind === "dataset" && value.datasetId === capability.datasetId,
    );
    const rows = (operations: Operation[]) =>
      mergedRows(
        operations.map((operation) => {
          const row = operationRow(operation, capability, same);
          return approved !== null && !same ? { ...row, added: true } : row;
        }),
      );
    return {
      key: capability.datasetId,
      name: capability.name,
      ...(capability.alias ? { alias: capability.alias } : {}),
      reads: rows(capability.operations.filter((operation) => operation.readOnly)),
      changes: rows(capability.operations.filter((operation) => !operation.readOnly)),
    };
  }
  const same = approved?.find(
    (value): value is AppCollectionCapability =>
      value.kind !== "dataset" && value.collectionPath === capability.collectionPath,
  );
  return {
    key: capability.collectionPath,
    name: capability.collectionPath.split("/").pop() || capability.collectionPath,
    path: capability.collectionPath,
    ...collectionRows(capability, (fields, kind) =>
      fields.map((text) => ({
        text,
        added:
          approved !== null &&
          !(kind === "read" ? same?.readFields : same?.allowedFields)?.includes(text),
      })),
    ),
  };
}

function boundaryLineFor(capabilities: readonly AppCapability[], workSummary: boolean): string {
  const line = boundaryFor(capabilities);
  if (!workSummary) return line;
  return `${capabilities.length ? line : "No workspace files."} It can see a daily work summary once approved. You can turn it off anytime.`;
}

function boundaryFor(capabilities: readonly AppCapability[]): string {
  const capability = capabilities[0];
  if (!capability) {
    return "Cannot read or change workspace files or Collections.";
  }
  if (capability.kind === "dataset") {
    return capabilities.length > 1
      ? "Uses only these Collections' approved actions. It cannot read other workspace files."
      : "Uses only this Collection's approved actions. It cannot read other workspace files.";
  }
  return "Cannot change or delete existing records, or read other workspace files.";
}

function NewMark() {
  return (
    <span className="ml-1 inline-block">
      <Pill tone="warning">New</Pill>
    </span>
  );
}

export type WorkSummarySwitch = { on: boolean; busy: boolean; onChange(on: boolean): void };

function WorkSummaryRow({
  added,
  ending,
  control,
}: {
  added: boolean;
  /** Only the approved version asks for it. */
  ending: boolean;
  control: WorkSummarySwitch | null;
}) {
  const id = useId();
  return (
    <div
      data-testid="app-access-work-summary"
      className="grid grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-x-2 px-3"
    >
      <CalendarDays size={14} aria-hidden className="mt-0.5 text-muted" />
      <span className="min-w-0 text-[13px]">
        <span id={id} className="font-medium text-ink">
          Work summary
        </span>
        {added ? <NewMark /> : null}
        <span className="block text-muted">
          {ending
            ? "Only the approved version asks for it. Approving the changes ends it."
            : "Each day, whether you or your agent worked on a page or an app. Never which one or what changed."}
        </span>
      </span>
      {control ? (
        <span className="flex items-center gap-2">
          <SwitchControl
            label="Work summary"
            labelledBy={id}
            checked={control.on}
            busy={control.busy}
            onChange={control.onChange}
          />
        </span>
      ) : null}
    </div>
  );
}

function AgentRow({ added }: { added: boolean }) {
  return (
    <div
      data-testid="app-access-agent"
      className="grid grid-cols-[14px_minmax(0,1fr)] items-start gap-x-2 px-3"
    >
      <Bot size={14} aria-hidden className="mt-0.5 text-muted" />
      <span className="min-w-0 text-[13px]">
        <span className="font-medium text-ink">Messages to your agent</span>
        {added ? <NewMark /> : null}
        <span className="block text-muted">
          Can send your agent a message that this app writes, when you press its buttons.
        </span>
      </span>
    </div>
  );
}

/** A share link's visitors may sign in to the app. */
export function SignInRow({ added = false }: { added?: boolean }) {
  return (
    <div
      data-testid="app-access-sign-in"
      className="grid grid-cols-[14px_minmax(0,1fr)] items-start gap-x-2 px-3"
    >
      <LogIn size={14} aria-hidden className="mt-0.5 text-muted" />
      <span className="min-w-0 text-[13px]">
        <span className="font-medium text-ink">Visitor sign-in</span>
        {added ? <NewMark /> : null}
        <span className="block text-muted">
          People who open a share link can sign in with their email address. This app and you see
          the address.
        </span>
      </span>
    </div>
  );
}

function ActionCell({ row, changes }: { row: Row; changes: boolean }) {
  const Icon = row.kind ? kindIcons[row.kind] : Table2;
  return (
    <div className="flex min-w-0 items-start gap-2 text-[13px]">
      <span
        title={changes ? "Changes data" : "Reads only"}
        className={`grid size-5 shrink-0 place-items-center rounded ${changes ? "bg-selected text-ink" : "border border-line text-muted"}`}
      >
        <Icon size={12} aria-hidden />
      </span>
      <div className="min-w-0 wrap-anywhere">
        <span className="text-ink">{row.label}</span>
        {row.added ? <NewMark /> : null}
        {row.fields.length || row.name ? (
          <p className="m-0 text-[12px] text-muted">
            {row.fields.map((field, index) => (
              <span key={`${index}:${field.text}`}>
                {index ? ", " : ""}
                {field.text}
                {field.added ? <NewMark /> : null}
              </span>
            ))}
            {row.name ? (
              <>
                {row.fields.length ? " · " : ""}
                <span className="font-mono text-[11px]">{row.name}</span>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function groupsOf<T>(changes: T[], reads: T[]) {
  return [
    { label: "Changes data", items: changes, changes: true },
    { label: "Reads only", items: reads, changes: false },
  ].filter((group) => group.items.length);
}

function RowGroups({ changes, reads }: { changes: Row[]; reads: Row[] }) {
  return (
    <div className="flex flex-col gap-3">
      {groupsOf(changes, reads).map((group) => (
        <div key={group.label} className="flex flex-col gap-2">
          <SectionLabel as="p" className="m-0">
            {group.label}
          </SectionLabel>
          {group.items.map((row) => (
            <ActionCell key={row.key} row={row} changes={group.changes} />
          ))}
        </div>
      ))}
    </div>
  );
}

const COLLECTION_LINK_CLASS =
  "m-0 inline-block max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[13px] font-medium text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent disabled:cursor-wait disabled:opacity-60";

function AccessRows({ access }: { access: Access }) {
  return (
    <div className="grid grid-cols-[14px_minmax(0,1fr)] items-center gap-x-2 px-3">
      <Table2 size={14} aria-hidden className="text-muted" />
      <span className="truncate text-[13px] font-medium text-ink" title={access.path}>
        {access.name}
        {access.alias ? (
          <span className="ml-1.5 font-mono text-[11px] font-normal text-muted">
            {access.alias}
          </span>
        ) : null}
      </span>
      <div className="col-start-2 mt-2">
        <RowGroups changes={access.changes} reads={access.reads} />
      </div>
    </div>
  );
}

const kilobytes = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

export type ExternalRunHost = boolean | "checking" | "failed";

function ExternalRows({
  operation,
  approved,
  shared = false,
}: {
  operation: AppExternalOperation;
  approved: readonly AppExternalOperation[] | null;
  shared?: ExternalRunHost;
}) {
  const before = approved?.find((value) => value.name === operation.name);
  const mark =
    approved === null
      ? null
      : !before
        ? "New"
        : JSON.stringify(before) !== JSON.stringify(operation)
          ? "Changed"
          : null;
  const slots = (text: string) => text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, "{$1}");
  const query = Object.entries(operation.query)
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const details = [
    ...Object.entries(operation.params).map(
      ([name, param]) =>
        `{${name}}: ${
          param.type === "integer"
            ? `whole number ${param.min}–${param.max}`
            : param.type === "enum"
              ? `one of ${param.values.map((value) => JSON.stringify(value)).join(", ")}`
              : param.type === "boolean"
                ? "true or false"
                : `text up to ${param.maxLength} characters`
        }${param.optional ? ", optional" : ""}`,
    ),
    ...[
      ...Object.entries(operation.headers).map(([key, value]) => `${key}: ${value}`),
      ...(operation.body === null
        ? []
        : operation.bodyFormat === "form"
          ? Object.entries(operation.body as Record<string, unknown>).map(
              ([key, value]) => `${key}=${String(value)}`,
            )
          : [JSON.stringify(operation.body, null, 2)]),
    ].map(slots),
  ];
  return (
    <div
      data-testid="app-access-external"
      data-operation={operation.name}
      className="grid grid-cols-[14px_minmax(0,1fr)] items-center gap-x-2 px-3"
    >
      <Globe size={14} aria-hidden className="text-muted" />
      <span className="truncate text-[13px] font-medium text-ink">
        {operation.host}
        <span className="ml-1.5 font-mono text-[11px] font-normal text-muted">
          {operation.name}
        </span>
        {mark ? (
          <span className="ml-1.5 inline-block">
            <Pill tone="warning">{mark}</Pill>
          </span>
        ) : null}
      </span>
      <dl className="col-start-2 m-0 mt-2 grid grid-cols-[88px_minmax(0,1fr)] gap-x-2 gap-y-1 text-[13px]">
        <dt className="flex items-center gap-2 self-start text-muted">
          <Send size={12} aria-hidden />
          Sends
        </dt>
        <dd className="m-0 min-w-0 break-all font-mono text-[12px] text-ink">
          {operation.method} {slots(operation.path)}
          {query ? `?${slots(query)}` : ""}
          {details.length ? (
            <pre className="m-0 mt-1 whitespace-pre-wrap text-[11px] text-muted">
              {details.join("\n")}
            </pre>
          ) : null}
        </dd>
        <dt className="flex items-center gap-2 self-start text-muted">
          <KeyRound size={12} aria-hidden />
          Secret
        </dt>
        <dd className="m-0 min-w-0 break-all font-mono text-[12px] text-ink">
          {operation.secret.name}
        </dd>
        <dt className="flex items-center gap-2 self-start text-muted">
          <Eye size={12} aria-hidden />
          Returns
        </dt>
        <dd className="m-0 min-w-0 text-ink">
          The service's JSON answer, up to {kilobytes(operation.response.maxBytes)}
        </dd>
        <dt className="flex items-center gap-2 self-start text-muted">
          <User size={12} aria-hidden />
          Who
        </dt>
        <dd className="m-0 min-w-0 text-ink">
          {operation.access === "owner" ? "Only you" : "Anyone who can open the app"}
        </dd>
        <dt className="flex items-center gap-2 self-start text-muted">
          <Monitor size={12} aria-hidden />
          Runs on
        </dt>
        <dd className="m-0 min-w-0 text-ink">
          {shared === true
            ? "Your dohc server"
            : shared === "checking"
              ? "Checking where this workspace runs…"
              : shared === "failed"
                ? "Could not check where this workspace runs"
                : "This computer"}
        </dd>
      </dl>
      {operation.method !== "GET" ? (
        <p className="col-start-2 m-0 mt-1 flex items-start gap-2 text-[12px] text-warning">
          <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
          <span className="min-w-0">It can change your data on {operation.host}.</span>
        </p>
      ) : null}
    </div>
  );
}

/** The outside calls a shared app makes from the server, as the owner reviews them before sharing. */
export function ExternalCallsCard({ operations }: { operations: readonly AppExternalOperation[] }) {
  return (
    <div
      data-testid="app-publication-external"
      className="flex flex-col gap-4 rounded-lg border border-line bg-bg py-3"
    >
      {operations.map((operation) => (
        <ExternalRows key={operation.name} operation={operation} approved={null} shared />
      ))}
    </div>
  );
}

export function AppAccessSummary({
  capabilities,
  approved,
  external = null,
  approvedExternal = null,
  onServer = false,
  workSummary = false,
  approvedWorkSummary = null,
  workSummarySwitch = null,
  agent = false,
  approvedAgent = null,
  signIn = false,
  approvedSignIn = null,
  failed,
  failure = null,
  onRetry,
}: {
  capabilities: readonly AppCapability[] | null;
  approved: readonly AppCapability[] | null;
  external?: readonly AppExternalOperation[] | null;
  approvedExternal?: readonly AppExternalOperation[] | null;
  onServer?: ExternalRunHost;
  /** The app asks for the daily work summary. */
  workSummary?: boolean;
  /** Whether the approval it is compared with asked for it, or null with nothing to compare. */
  approvedWorkSummary?: boolean | null;
  /** The approved app's switch. Only the window shows it. */
  workSummarySwitch?: WorkSummarySwitch | null;
  /** The app may message its owner's agent. */
  agent?: boolean;
  /** Whether the approval it is compared with allowed it, or null with nothing to compare. */
  approvedAgent?: boolean | null;
  /** A share link's visitors may sign in to the app. */
  signIn?: boolean;
  /** Whether the approval it is compared with allowed it, or null with nothing to compare. */
  approvedSignIn?: boolean | null;
  failed: boolean;
  failure?: string | null;
  onRetry(): void;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="m-0 mb-2 text-[13px] font-medium text-ink">
        What it can reach
      </h3>
      <div data-testid="app-access" className="rounded-lg border border-line bg-bg">
        {capabilities ? (
          <>
            <div className="flex flex-col gap-4 py-3">
              {capabilities.length ? (
                capabilities.map((capability) => {
                  const access = accessOf(capability, approved);
                  return <AccessRows key={access.key} access={access} />;
                })
              ) : workSummary || workSummarySwitch ? null : (
                <div className="grid grid-cols-[14px_minmax(0,1fr)] items-center gap-x-2 px-3">
                  <Table2 size={14} aria-hidden className="text-muted" />
                  <span className="text-[13px] text-muted">No workspace data</span>
                </div>
              )}
              {external?.map((operation) => (
                <ExternalRows
                  key={operation.name}
                  operation={operation}
                  approved={approved === null ? null : (approvedExternal ?? [])}
                  shared={onServer}
                />
              ))}
              {workSummary || workSummarySwitch ? (
                <WorkSummaryRow
                  added={approvedWorkSummary === false}
                  ending={!workSummary}
                  control={workSummarySwitch}
                />
              ) : null}
              {agent ? <AgentRow added={approvedAgent === false} /> : null}
              {signIn ? <SignInRow added={approvedSignIn === false} /> : null}
            </div>
            <p
              data-testid="app-access-boundary"
              className="m-0 flex items-start gap-2 border-t border-line px-3 py-2 text-[12px] text-muted"
            >
              <ShieldCheck size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
              <span className="min-w-0">{boundaryLineFor(capabilities, workSummary)}</span>
            </p>
            <p className="m-0 flex items-start gap-2 border-t border-line px-3 py-2 text-[12px] text-muted">
              <Globe size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
              <span className="min-w-0">
                {external?.length
                  ? "It can send what it receives, including what these services return, to other websites."
                  : "It can send what it receives to other websites."}
              </span>
            </p>
            {failure ? (
              <div role="alert" className="border-t border-line px-1">
                <RetryRow testId="app-access-retry" onRetry={onRetry}>
                  {failure}
                </RetryRow>
              </div>
            ) : null}
          </>
        ) : failed ? (
          <>
            {workSummarySwitch ? (
              <div className="border-b border-line py-3">
                <WorkSummaryRow added={false} ending={false} control={workSummarySwitch} />
              </div>
            ) : null}
            <div role={failure ? "alert" : undefined}>
              <RetryRow testId="app-access-retry" onRetry={onRetry}>
                {failure}
              </RetryRow>
            </div>
          </>
        ) : (
          <PendingState label="Loading what this app can reach…" className="p-3" />
        )}
      </div>
    </section>
  );
}

type DatasetAddress = {
  path: string | null;
  tableId: string | null;
  status: "missing" | "ambiguous" | "unreadable" | "failed" | "available";
};

function deriveOperationDisplays(
  capability: AppDatasetCapability,
  revision: DatasetRevision,
  operationSource: string,
  generatedSources: boolean | undefined,
): AppDatasetCapability["operations"] | null {
  if (
    revision.datasetId !== capability.datasetId ||
    revision.revision !== capability.revision ||
    revision.revisionSha256 !== capability.revisionSha256
  ) {
    return null;
  }
  const generated =
    generatedSources === true &&
    hasGeneratedDatasetOperations(operationSource, revision.definition);
  const multiTable = revision.definition.tables.length > 1;
  const operations: AppDatasetCapability["operations"] = [];
  for (const operation of capability.operations) {
    if (operation.display) {
      operations.push(operation);
      continue;
    }
    const declared = revision.definition.operations.find(
      (candidate) => candidate.operationId === operation.operationId,
    );
    const table = revision.definition.tables.find(
      (candidate) => candidate.tableId === declared?.tableId,
    );
    if (!declared || !table) return null;
    const tableDisplay = multiTable ? { table: table.name } : {};
    if (!generated) {
      operations.push({
        ...operation,
        display: { kind: "action", label: declared.label, fields: [], ...tableDisplay },
      });
      continue;
    }
    const fieldIds =
      capability.createFields?.find((entry) => entry.operationId === operation.operationId)
        ?.fieldIds ?? declared.fieldIds;
    operations.push({
      ...operation,
      display: {
        kind: declared.kind,
        label: declared.label,
        fields: table.fields
          .filter((field) => fieldIds.includes(field.fieldId))
          .map((field) => field.name),
        ...tableDisplay,
      },
    });
  }
  return operations;
}

export type LinkReadChoice = {
  selected: ReadonlySet<string>;
  shared: ReadonlySet<string>;
  disabled: boolean;
  onChange(operation: Operation, checked: boolean): void;
};

const audiences = [
  { label: "Link", title: "Anyone with the link", Icon: LinkIcon },
  { label: "Helpers", title: "People you gave access to this Collection", Icon: Users },
  { label: "You", title: "Only you", Icon: Lock },
] as const;

function Allowed({ yes }: { yes: boolean }) {
  return yes ? (
    <>
      <Check size={14} aria-hidden className="inline-block text-ink" />
      <span className="sr-only">Yes</span>
    </>
  ) : (
    <>
      <span aria-hidden className="inline-block size-1 rounded-full bg-subtle align-middle" />
      <span className="sr-only">No</span>
    </>
  );
}

function AudienceTable({
  operations,
  approvedReads,
  choice,
  narrow,
}: {
  operations: Operation[];
  approvedReads: ReadonlySet<string>;
  choice: LinkReadChoice | undefined;
  narrow: boolean;
}) {
  const items = operations.map((operation) => {
    const id = operation.operationId;
    const choosable = !!choice && operation.access === "helper" && operation.fields !== undefined;
    const exactFields =
      (choosable || approvedReads.has(id)) && operation.fields
        ? operation.fields.map((field) => field.name)
        : (operation.display?.fields ?? []);
    const row: Row = {
      key: id,
      kind: operation.display?.kind ?? null,
      label: operation.display ? labelOf(operation) : operation.name,
      fields: unmarked(exactFields),
      added: false,
      ...(operation.display ? { name: operation.name } : {}),
    };
    return {
      operation,
      row,
      choosable,
      onLink: operation.access === "link" || approvedReads.has(id),
    };
  });
  const reasonId = useId();
  const choosable = items.filter((item) => item.choosable);
  const blocked = choosable.filter((item) => choice!.shared.has(item.operation.operationId));
  const cell = `${narrow ? "w-8" : "w-14"} py-2 text-center align-top`;
  return (
    <>
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="p-0">
              <span className="sr-only">Action</span>
            </th>
            {audiences.map(({ label, title, Icon }) => (
              <th
                key={label}
                scope="col"
                title={title}
                className={`${narrow ? "w-8" : "w-14"} py-2 align-bottom text-[12px] font-normal text-muted`}
              >
                <span className="flex flex-col items-center gap-1">
                  <Icon size={14} aria-hidden />
                  <span className={narrow ? "sr-only" : undefined}>{label}</span>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        {groupsOf(
          items.filter((item) => !item.operation.readOnly),
          items.filter((item) => item.operation.readOnly),
        ).map((group) => (
          <tbody key={group.label}>
            <tr>
              <th scope="rowgroup" colSpan={4} className="px-3 pb-1 pt-3 text-left font-normal">
                <SectionLabel>{group.label}</SectionLabel>
              </th>
            </tr>
            {group.items.map(({ operation, row, choosable: canChoose, onLink }) => (
              <tr key={row.key}>
                <th scope="row" className="py-2 pl-3 pr-2 text-left align-top font-normal">
                  <ActionCell row={row} changes={group.changes} />
                </th>
                <td className={cell}>
                  {canChoose ? (
                    <input
                      type="checkbox"
                      aria-label={`Let anyone with the link use ${operation.name}`}
                      checked={choice!.selected.has(operation.operationId)}
                      disabled={choice!.disabled || choice!.shared.has(operation.operationId)}
                      {...(choice!.shared.has(operation.operationId)
                        ? { "aria-describedby": `${reasonId}-${operation.operationId}` }
                        : {})}
                      onChange={(event) => choice!.onChange(operation, event.target.checked)}
                    />
                  ) : (
                    <Allowed yes={onLink} />
                  )}
                </td>
                <td className={cell}>
                  <Allowed yes={operation.access !== "owner"} />
                </td>
                <td className={cell}>
                  <Allowed yes />
                </td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      {choosable.length > blocked.length ? (
        <p className="m-0 px-3 py-2 text-[12px] text-muted">
          Ticked reads show anyone with the link current records and later changes. Unpublish to
          withdraw access.
        </p>
      ) : null}
      {blocked.map(({ operation }) => (
        <p
          key={operation.operationId}
          id={`${reasonId}-${operation.operationId}`}
          className="m-0 px-3 py-2 text-[12px] text-muted"
        >
          dohc can't open {operation.name} to the link, because another of this app's Collections
          has an action with the same ID.
        </p>
      ))}
    </>
  );
}

export function useAppDataset(
  workspaceId: string,
  datasetId: string | undefined,
  options: { key: string; manual?: boolean },
) {
  return useWorkspaceQuery(useWorkspaceSession(), {
    ...options,
    load: async (signal) => {
      if (!datasetId) return null;
      let after: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await bridge().dataset({
          action: "list",
          workspaceId,
          after,
          includeArchived: true,
        });
        signal.throwIfAborted();
        if (page.kind === "collections-refused") throw collectionsRefusalError(page.refusal);
        if (page.kind !== "list") throw Error("dohc could not find this Collection.");
        const match = page.datasets.find((dataset) => dataset.datasetId === datasetId);
        if (match) return match;
        after = page.nextCursor ?? undefined;
        if (after && seen.has(after)) throw Error("The Collection list changed. Try again.");
        if (after) seen.add(after);
      } while (after);
      return null;
    },
  });
}

function permissionAddress(
  match: AddressedDatasetDescription | null | undefined,
  capability: AppDatasetCapability,
): DatasetAddress | undefined {
  if (match === undefined) return undefined;
  if (!match) return { path: null, tableId: null, status: "missing" };
  const approvedIds = new Set(capability.operationIds);
  const matchedTableIds = new Set(
    (match.operations ?? [])
      .filter((operation) => approvedIds.has(operation.operationId))
      .map((operation) => operation.tableId),
  );
  const tableId =
    match.tables?.find((table) => matchedTableIds.has(table.tableId))?.tableId ??
    match.tables?.[0]?.tableId ??
    null;
  return {
    path: match.datasetPath,
    tableId,
    status: match.datasetAddressStatus ?? (match.datasetPath ? "available" : "missing"),
  };
}

export function DatasetPermissionCard({
  capability,
  workspaceId,
  reportError,
  linkReadChoice,
  narrow = false,
  loadDisplay = false,
  onOpenCollection,
  openCollectionDisabled = false,
}: {
  capability: AppDatasetCapability;
  workspaceId: string;
  reportError: ReportPermissionError;
  linkReadChoice?: LinkReadChoice;
  narrow?: boolean;
  loadDisplay?: boolean;
  onOpenCollection?: (target: { datasetPath: string; tableId: string }) => void;
  openCollectionDisabled?: boolean;
}) {
  const { datasetId } = capability;
  const session = useWorkspaceSession();
  const addressKey = JSON.stringify([workspaceId, datasetId, capability.operationIds]);
  const {
    value: match,
    pending,
    error,
    retry,
  } = useAppDataset(workspaceId, datasetId, { key: addressKey });
  const value = permissionAddress(match, capability);
  const [opening, setOpening] = useState(false);
  const [openRequest, setOpenRequest] = useState(0);
  const openSeq = useRef(0);
  const handledOpen = useRef(0);
  const onOpenCollectionRef = useRef(onOpenCollection);
  onOpenCollectionRef.current = onOpenCollection;
  const openCollectionDisabledRef = useRef(openCollectionDisabled);
  openCollectionDisabledRef.current = openCollectionDisabled;
  useEffect(() => {
    setOpening(false);
    setOpenRequest(0);
    return () => {
      openSeq.current += 1;
    };
  }, [addressKey]);
  const report = useRef(reportError);
  report.current = reportError;
  const newestError = useRef<unknown>(null);
  useEffect(() => {
    newestError.current = error;
    if (error === null) return;
    report.current("dohc could not find this Collection.", error, () => {
      if (newestError.current !== error) return;
      newestError.current = null;
      void retry();
    });
  }, [error, retry]);
  useEffect(() => {
    if (openRequest === 0 || openRequest === handledOpen.current || pending) return;
    handledOpen.current = openRequest;
    if (
      !openCollectionDisabledRef.current &&
      error === null &&
      value?.status === "available" &&
      value.path !== null &&
      value.tableId !== null
    ) {
      onOpenCollectionRef.current?.({ datasetPath: value.path, tableId: value.tableId });
    }
  }, [error, openRequest, pending, value]);
  const found: DatasetAddress | null =
    error !== null ? { path: null, tableId: null, status: "failed" } : (value ?? null);
  const openCollection = async () => {
    if (!onOpenCollection || openCollectionDisabledRef.current) return;
    const seq = ++openSeq.current;
    setOpening(true);
    await retry();
    if (openSeq.current !== seq) return;
    setOpening(false);
    setOpenRequest(seq);
  };
  const needsDisplay = loadDisplay && capability.operations.some((operation) => !operation.display);
  const datasetPath = found?.path ?? null;
  const displayQuery = useWorkspaceQuery(session, {
    key: JSON.stringify([
      workspaceId,
      datasetId,
      capability.revisionSha256,
      capability.operationIds,
      capability.createFields ?? null,
      datasetPath ?? "",
      needsDisplay,
    ]),
    manual: !needsDisplay || !datasetPath,
    load: async (signal): Promise<AppDatasetCapability["operations"] | null> => {
      if (!datasetPath || !needsDisplay) return null;
      try {
        const result = await bridge().dataset({
          action: "historyRevision",
          workspaceId,
          datasetPath,
          revisionSha256: capability.revisionSha256,
        });
        signal.throwIfAborted();
        if (result.kind !== "history-revision") return null;
        return deriveOperationDisplays(
          capability,
          result.revision,
          result.operationSource,
          result.generatedSources,
        );
      } catch {
        return null;
      }
    },
  });
  const operations = displayQuery.value ?? capability.operations;
  const addressWarning =
    found !== null &&
    found.path === null &&
    (found.status === "ambiguous" || found.status === "unreadable" || found.status === "missing");

  return (
    <div
      data-testid="app-publication-capability"
      className="overflow-hidden rounded-lg border border-line bg-bg"
    >
      <div className="flex items-start gap-2 border-b border-line bg-panel-2 px-3 py-2">
        <Table2 size={14} aria-hidden className="mt-0.5 shrink-0 text-muted" />
        <div className="min-w-0 flex-1">
          {onOpenCollection &&
          found?.status === "available" &&
          found.path !== null &&
          found.tableId !== null ? (
            <button
              type="button"
              data-testid="app-review-open-collection"
              title={`Open ${found.path}`}
              disabled={opening || openCollectionDisabled}
              onClick={() => void openCollection()}
              className={COLLECTION_LINK_CLASS}
            >
              {capability.name}
            </button>
          ) : (
            <p className="m-0 truncate text-[13px] font-medium text-ink">{capability.name}</p>
          )}
          <p
            className={`m-0 flex items-start gap-1.5 break-all text-[12px] ${addressWarning ? "text-warning" : "text-muted"}`}
          >
            {addressWarning ? (
              <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0 text-warning" />
            ) : null}
            <span className="min-w-0">
              {!found
                ? "Finding Collection…"
                : (found.path ??
                  (found.status === "ambiguous"
                    ? "Multiple dataset.json files name this Collection. Remove the duplicate file."
                    : found.status === "unreadable"
                      ? "dohc can't read this Collection's dataset.json. Fix the file, or restore it from History."
                      : found.status === "missing"
                        ? "Collection source missing. Restore its dataset.json file."
                        : "Collection path unavailable"))}
            </span>
          </p>
        </div>
      </div>
      <div className="pb-1">
        <AudienceTable
          operations={operations}
          approvedReads={new Set(capability.linkReads?.map((read) => read.operationId))}
          choice={linkReadChoice}
          narrow={narrow}
        />
      </div>
      <p className="m-0 flex items-start gap-2 border-t border-line px-3 py-2 text-[12px] text-muted">
        <ShieldCheck size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
        <span className="min-w-0">
          This app uses only this Collection's approved actions. Its responses appear in the same
          Collection, and approving this app does not change the Collection's rules.
        </span>
      </p>
      <details className="border-t border-line px-3 py-2 text-[12px] text-muted">
        <summary className="cursor-pointer">Collection revision</summary>
        <p className="mb-1 mt-1.5 break-all font-mono">Revision {capability.revision}</p>
        <p className="m-0 break-all font-mono">{capability.revisionSha256}</p>
      </details>
    </div>
  );
}

export function CollectionPermissionCard({
  capability,
  compact = false,
}: {
  capability: AppCollectionCapability;
  compact?: boolean;
}) {
  const required = new Set(capability.requiredFields);
  const rows = collectionRows(capability, (fields, kind) =>
    unmarked(
      kind === "create"
        ? fields.map((field) => (required.has(field) ? `${field} (required)` : field))
        : fields,
    ),
  );
  return (
    <div
      data-testid="app-publication-capability"
      className="overflow-hidden rounded-lg border border-line bg-bg"
    >
      <div className="flex items-start gap-2 border-b border-line bg-panel-2 px-3 py-2">
        <Table2 size={14} aria-hidden className="mt-0.5 shrink-0 text-muted" />
        <p className="m-0 min-w-0 text-[13px] font-medium text-ink">
          Creates records only in <span className="break-all">{capability.collectionPath}</span>.
        </p>
      </div>
      <div className="p-3">
        <RowGroups {...rows} />
      </div>
      <div className="space-y-1.5 border-t border-line px-3 py-2 text-[12px] text-muted">
        <p className="m-0 flex items-start gap-2">
          <Info size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
          <span className="min-w-0">
            People with this share can read every response file and all its fields.
          </span>
        </p>
        <p className="m-0 flex items-start gap-2">
          <ShieldCheck size={12} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
          <span className="min-w-0">The app cannot change or delete existing records.</span>
        </p>
      </div>
      {!compact ? (
        <details className="border-t border-line px-3 py-2 text-[12px] text-muted">
          <summary className="cursor-pointer">Collection schema revision</summary>
          <p className="mb-0 mt-1.5 break-all font-mono">{capability.schemaSha256}</p>
        </details>
      ) : null}
    </div>
  );
}

export function ExternalNetworkCard({
  sharedCollectionFiles = false,
}: {
  sharedCollectionFiles?: boolean;
}) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-muted">
      <Globe size={14} aria-hidden className="mt-0.5 shrink-0 text-subtle" />
      <div className="min-w-0 space-y-1">
        <p className="m-0">The app can use external services and send them data it receives.</p>
        <p className="m-0">
          {sharedCollectionFiles
            ? "Unpublishing stops new access through this app. The share link still opens its response files. Copies sent elsewhere stay."
            : "Unpublishing stops new access through this app. It cannot remove copies sent elsewhere."}
        </p>
      </div>
    </div>
  );
}
