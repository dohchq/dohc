import { activityAffectsFiles, ISLAND_APP_ROOT } from "../ipc/bridgeConstants";
import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  AppWindow,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Database,
  EyeOff,
  History,
  Link as LinkIcon,
  LogIn,
  Smartphone,
  Table2,
  TriangleAlert,
  Unlink,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { sharingWords } from "@dohc/interface-words/sharing";
import type { AddressedDatasetDescription } from "@dohc/cli/dataset";
import type { AppDatasetCapability } from "@dohc/security-contract/dataset";
import { secretPrefixLabel } from "@dohc/security-contract/secret-prefix";
import type { RelayShareLinkRow, SyncStatusResult } from "../ipc/bridgeContract";

import { createActivityCoalescer } from "./workspaceActivityCoalescer";
import {
  OwnerAppPublicationResult,
  type OwnerAppPublicationRequest,
} from "../ipc/ownerAppPublicationContract";
import {
  AppAccessSummary,
  CollectionPermissionCard,
  DatasetPermissionCard,
  useAppDataset,
  ExternalCallsCard,
  ExternalNetworkCard,
  SignInRow,
  type AppCapability,
  type LinkReadChoice,
  type ReportPermissionError,
} from "./AppPermissionsCard";
import {
  AppReviewCollectionContext,
  appLinkUrl,
  type AppReviewCollectionTarget,
} from "./appReviewCollectionContext";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { Overlay } from "./Overlay";
import { OwnerAppResponses } from "./OwnerAppResponses";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { CopyButton } from "./ui/CopyButton";
import { GhostButton, IconButton, Pill, PrimaryButton, SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { formatDayClock } from "./time";
import { syncNamesServer } from "./workbench/WorkspaceSyncStatus";
import { accessReasonForLane, serverName, type AccessContext } from "./workbench/accessReason";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";

type Prepared = Extract<OwnerAppPublicationResult, { kind: "prepared" }>;
type OwnPublication = Extract<Publication, { manifestUnavailable: false }>;
type PrepareInput = Extract<OwnerAppPublicationRequest, { action: "prepare" }>;
type StagedProposal = Extract<OwnerAppPublicationResult, { kind: "staged" }>["stage"];
const collectionKey = (approvalId: string, datasetId: string) => `${approvalId}\0${datasetId}`;
type Publication = Extract<OwnerAppPublicationResult, { kind: "listed" }>["publications"][number];
type LocalPublication = Extract<
  OwnerAppPublicationResult,
  { kind: "localListed" }
>["publications"][number];
type LocalHistoryEntry = NonNullable<
  Extract<OwnerAppPublicationResult, { kind: "localListed" }>["history"]
>[number];
type ActiveLink = RelayShareLinkRow & { selector: NonNullable<RelayShareLinkRow["selector"]> };

const responses = (count: number) => `${count} ${count === 1 ? "response" : "responses"}`;
const unconfirmedResponses = (count: number) => `${responses(count)} not yet confirmed`;
const unconfirmedRemoval = (count: number) =>
  `dohc removed this app's approval but has not confirmed whether ${responses(count)} ${count === 1 ? "was" : "were"} saved.`;

const MEMBERS = "workspace";
const MEMBERS_LABEL = "Workspace members";
const APP_LINK_SECRET = {
  what: "the app link",
  again: "Open Review app to copy it again.",
} as const;

export { appLinkUrl };

/** The local launcher answers with a loopback address only. Anything else never reaches the browser. */
export function localLaunchUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    url.port !== "" &&
    url.username === "" &&
    url.password === ""
    ? url.toString()
    : null;
}

/** Starts an approved app on this device and hands its loopback address to the browser. False when the caller went stale first. */
export async function openLocalApp(
  api: ReturnType<typeof bridge>,
  workspaceId: string,
  publicationId: string,
  current: () => boolean,
): Promise<boolean> {
  const result = await api.publishOwnerApp({ action: "launchLocal", workspaceId, publicationId });
  if (!current()) return false;
  if (result.kind !== "localLaunched" || result.publicationId !== publicationId)
    throw new Error("dohc could not confirm which app started.");
  const url = localLaunchUrl(result.url);
  if (!url) throw new Error("The app address is not on this device. dohc did not open it.");
  await api.openExternalUrl({ url });
  return current();
}

function verifiedPrepared(result: OwnerAppPublicationResult): Prepared {
  const checked = OwnerAppPublicationResult.safeParse(result);
  if (!checked.success || checked.data.kind !== "prepared")
    throw new Error("dohc could not verify this app's data access. Prepare the app again.");
  return checked.data;
}

type Checked = Extract<OwnerAppPublicationResult, { kind: "localChecked" }>;
const checkFailed = "dohc could not check whether this app is approved on this device.";
const nameWords = (name: string) =>
  name
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[-_.\s]+/g, " ")
    .trim();
const sourceCheckFailed =
  "dohc could not check whether this app's source changed since you approved it.";

/** An approval of an app that reaches no workspace data has no capability. */
const approvedCapabilities = (row: LocalPublication): AppCapability[] =>
  "datasetCapabilities" in row
    ? row.datasetCapabilities
    : "datasetCapability" in row
      ? [row.datasetCapability]
      : "collectionCapability" in row
        ? [row.collectionCapability]
        : [];
function StateLine({
  icon: Icon,
  tone,
  text,
  children,
}: {
  icon: LucideIcon;
  tone: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <div data-testid="app-review-state" className="flex items-start gap-2 text-[13px] text-ink">
      <Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${tone}`} />
      <div className="min-w-0">
        <p className="m-0">{text}</p>
        {children}
      </div>
    </div>
  );
}
const More = ({ children }: { children: ReactNode }) => (
  <p className="m-0 mt-1 text-[12px] text-muted">{children}</p>
);

// onLocalChange runs after anything that may change this device's approvals, so other views read them again.
// localApproval says how an app approved here opens: in its tab, in the browser, or not at all when it has no app.publish.json.
// access: the shell's workspace server connection, and that server's address, so a signed-out Publish box can say so.
// forMembers prepares the app for Workspace members as soon as it can, as after Promote.
type PublicationProps = {
  workspaceId: string;
  appRoot: string;
  title?: string;
  localApproval?: "tab" | "browser" | null;
  publishOnly?: boolean;
  forMembers?: boolean;
  reportError?: ReportPermissionError;
  onLocalChange?: () => void;
  onLocalApproval?: () => void;
  onCollectionsChange?: () => void;
  onActiveShareUrl?: (url: string | null) => void;
  access?: { context: AccessContext; server: string | null };
  version?: { id: string; name: string } | null;
};

export interface AppRecords {
  datasets: readonly AddressedDatasetDescription[];
  onOpen(datasetPath: string, tableId: string): void;
}

type ControlProps = PublicationProps & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
  triggerLabel?: string;
  disabled?: boolean;
  hideTrigger?: boolean;
  showStatus?: boolean;
  dataButton?: { publicationId: string | null } & Partial<AppRecords>;
};

/** Lists app source files that hold a likely secret token. It never blocks the review. */
export function LikelySecretsWarning(props: { secrets: Prepared["likelySecrets"] }) {
  const count = props.secrets.length;
  return (
    <div
      data-testid="app-publication-likely-secrets"
      className="mt-2 flex items-start gap-2 rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-[12px] text-muted"
    >
      <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
      <div className="min-w-0 space-y-1">
        <p className="m-0 text-ink">
          {count === 1 ? "1 file holds" : `${count} files hold`} a likely secret token. Remove each
          token from the app's source.
        </p>
        <ul className="m-0 list-none p-0">
          {props.secrets.map(({ path, prefix }) => (
            <li key={path} className="break-all">
              {path} has {secretPrefixLabel(prefix)}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Review app: the person's one way to see what the app can reach, and to approve or publish it. */
export function OwnerAppPublication(props: ControlProps) {
  return (
    <PublicationControl
      key={`${props.workspaceId}\0${props.version?.id ?? "main"}\0${props.appRoot}`}
      {...props}
    />
  );
}

type ReviewStatus = { status: "approved" | "changed"; approval: LocalPublication | null } | null;

// A form can read choices from another table. Only the approved create action
// identifies where its answers go. Leave other bindings to the full review.
function useFormRecords(
  { workspaceId, dataButton: data }: ControlProps,
  approval: LocalPublication | null,
) {
  const [binding, more] =
    data?.onOpen && approval && approval.publicationId === data.publicationId
      ? approvedCapabilities(approval)
      : [];
  const form =
    !more && binding?.kind === "dataset" && binding.createFields?.length === 1 ? binding : null;
  const listed = data?.datasets?.find((entry) => entry.datasetId === form?.datasetId);
  // A refresh returns the sidebar to page one. The form may still write to a later page.
  const missing = listed ? undefined : form?.datasetId;
  const { value, retry, error, pending } = useAppDataset(workspaceId, missing, {
    key: JSON.stringify([workspaceId, missing, form?.revisionSha256]),
    manual: true,
  });
  useEffect(() => {
    if (!missing) return;
    void retry();
    // A move or second copy on a later page can leave page one unchanged.
    const refresh = createActivityCoalescer(() => void retry());
    const stop = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      if (activityAffectsFiles(event)) refresh.schedule();
    });
    return () => {
      stop();
      refresh.cancel();
    };
  }, [missing, retry, workspaceId]);
  const dataset = listed ?? (error ? null : value);
  if (!form) return null;
  if (
    !dataset?.datasetPath ||
    dataset.archived ||
    (dataset.datasetAddressStatus && dataset.datasetAddressStatus !== "available")
  )
    return null;
  const operationId = form.createFields![0]!.operationId;
  const create = dataset.operations.find(
    (op) => op.operationId === operationId && op.kind === "create",
  );
  if (!create) return null;
  return { datasetPath: dataset.datasetPath, tableId: create.tableId, name: dataset.name, pending };
}

// checkLocal captures waiting edits before it reads an approved app's source, so a burst of saves in the app's folder,
// as an agent's edit makes, runs one check once the folder settles.
const REVIEW_STATUS_SETTLE_MS = 1000;
export function useReviewStatus(
  workspaceId: string,
  appRoot: string,
  enabled: boolean,
  versionId = "main",
): ReviewStatus {
  const { value, retry } = useWorkspaceQuery<ReviewStatus>(useWorkspaceSession(), {
    key: `app-review-status:${workspaceId}:${versionId}:${appRoot}`,
    manual: true,
    // A failed check shows no status until a later check answers.
    load: async () => {
      try {
        const checked = await bridge().publishOwnerApp({
          action: "checkLocal",
          workspaceId,
          appRoot,
          versionId,
          sourceIfApproved: true,
        });
        if (checked.kind !== "localChecked") return null;
        if (checked.staged || checked.review === "changed")
          return { status: "changed", approval: checked.approval };
        return checked.review === "approved"
          ? { status: "approved", approval: checked.approval }
          : null;
      } catch {
        return null;
      }
    },
  });
  useEffect(() => {
    if (!enabled) return;
    void retry();
    const onFocus = () => void retry();
    window.addEventListener("focus", onFocus);
    const stop = bridge().onLocalAppsChanged((event) => {
      if (event.workspaceId === workspaceId) void retry();
    });
    let settling: ReturnType<typeof setTimeout> | undefined;
    const stopActivity = bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      if (!activityAffectsFiles(event)) return;
      if (event.paths && !event.paths.some((path) => path.startsWith(`${appRoot}/`))) return;
      clearTimeout(settling);
      settling = setTimeout(() => void retry(), REVIEW_STATUS_SETTLE_MS);
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      stop();
      stopActivity();
      clearTimeout(settling);
    };
  }, [enabled, retry, workspaceId, appRoot]);
  return value ?? null;
}

export function OwnerAppReviewDialog(
  props: PublicationProps & {
    visible: boolean;
    onOpenCollection?: (target: AppReviewCollectionTarget) => void;
    onClose: () => void;
    onReopen: () => void;
  },
) {
  return <PublicationDialog {...props} />;
}

function PublicationControl(props: ControlProps) {
  const statusQuery = useReviewStatus(
    props.workspaceId,
    props.appRoot,
    !!props.showStatus && !props.hideTrigger && !props.open && !props.disabled,
    props.version?.id,
  );
  const review = props.showStatus ? statusQuery : null;
  const status = review?.status;
  const records = useFormRecords(props, review?.approval ?? null);
  const reviewHost = useContext(AppReviewCollectionContext);
  const closeDialog = () => {
    props.onOpenChange(false);
  };
  return (
    <>
      {props.hideTrigger ? null : (
        <SecondaryButton
          size="compact"
          data-testid={props.testId}
          data-status={status ?? "review"}
          title={status ? "Review app" : undefined}
          className={
            status === "changed"
              ? "inline-flex items-center gap-1 border-warning/40! bg-warning/10! font-medium text-warning! enabled:hover:bg-warning/20! enabled:hover:text-warning!"
              : "inline-flex items-center gap-1"
          }
          disabled={props.disabled}
          onClick={() => props.onOpenChange(true)}
        >
          {status === "approved" ? (
            <>
              <CircleCheck size={12} aria-hidden className="shrink-0 text-success" />
              Approved
            </>
          ) : status === "changed" ? (
            <>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
              Source changed · Review
            </>
          ) : (
            (props.triggerLabel ?? "Review app")
          )}
        </SecondaryButton>
      )}
      {props.dataButton ? (
        <SecondaryButton
          size="compact"
          data-testid="app-view-data"
          data-app-records=""
          disabled={props.disabled || records?.pending}
          title={records ? `Open ${records.name}` : "See which data this app can use"}
          onClick={() =>
            records
              ? props.dataButton?.onOpen?.(records.datasetPath, records.tableId)
              : props.onOpenChange(true)
          }
          className="inline-flex items-center gap-1"
        >
          <Database size={12} aria-hidden className="shrink-0" />
          {records ? "View records" : "Data"}
        </SecondaryButton>
      ) : null}
      {!reviewHost && props.open && !props.disabled ? (
        <PublicationDialog
          {...props}
          visible={props.open}
          onClose={closeDialog}
          onReopen={() => props.onOpenChange(true)}
        />
      ) : null}
    </>
  );
}

function PublishedDatasetDetails({
  capability,
  workspaceId,
  reportError,
  open,
  onOpenChange,
  onOpenCollection,
  openCollectionDisabled = false,
}: {
  capability: AppDatasetCapability;
  workspaceId: string;
  reportError: ReportPermissionError;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenCollection?: (target: AppReviewCollectionTarget) => void;
  openCollectionDisabled?: boolean;
}) {
  return (
    <details
      className="mt-1"
      open={open}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
    >
      <summary className="cursor-pointer">Approved Collection access</summary>
      {open ? (
        <div className="mt-2 space-y-2">
          <DatasetPermissionCard
            reportError={reportError}
            workspaceId={workspaceId}
            capability={capability}
            onOpenCollection={onOpenCollection}
            openCollectionDisabled={openCollectionDisabled}
            narrow
            loadDisplay
          />
          {onOpenCollection ? null : (
            <p className="m-0">Open the Collection to view and manage its records.</p>
          )}
        </div>
      ) : null}
    </details>
  );
}

function linkBaseLabel(link: ActiveLink, fullPaths = false) {
  const access = link.access === "view" ? "View" : link.access === "comment" ? "Comment" : "Edit";
  const paths = link.selector.paths;
  const target =
    paths.length === 0
      ? "Whole workspace"
      : fullPaths
        ? paths.join(", ")
        : paths.map((path) => path.split("/").pop() || path).join(", ");
  const version = link.selector.versionId ? ` · Version ${link.selector.versionId}` : "";
  return paths.length === 0
    ? `${target} ${access.toLowerCase()} link${version}`
    : `${access} link to ${target}${version}`;
}

function linkLabel(link: ActiveLink, allLinks: readonly ActiveLink[] = []) {
  const short = linkBaseLabel(link, false);
  const shortMatches = allLinks.filter((candidate) => linkBaseLabel(candidate, false) === short);
  const needsFull =
    shortMatches.length > 1 &&
    shortMatches.some(
      (candidate) => candidate.selector.paths.join("\0") !== link.selector.paths.join("\0"),
    );
  const base = needsFull ? linkBaseLabel(link, true) : short;
  const same = allLinks.filter((candidate) => linkBaseLabel(candidate, needsFull) === base);
  if (same.length <= 1) return base;
  const index = same.findIndex((candidate) => candidate.grantId === link.grantId);
  return index > 0 ? `${base} (${index + 1})` : base;
}

function stagedStateHeading(staged: StagedProposal): string {
  const created = staged.collections.filter((entry) => entry.action === "create").length;
  const updated = staged.collections.filter((entry) => entry.action === "migrate").length;
  const parts: string[] = [];
  // Apps are reviewed on a canvas, where a Collection is a list.
  if (created > 0) parts.push(`${created} new ${created === 1 ? "list" : "lists"}`);
  if (updated > 0) parts.push(`${updated} updated ${updated === 1 ? "list" : "lists"}`);
  if (parts.length === 0) return "Approve this staged version on this device.";
  return `Review ${parts.join(" and ")} and approve this app.`;
}

function StagedCollectionsBox({ collections }: { collections: StagedProposal["collections"] }) {
  const id = useId();
  if (collections.length === 0) return null;
  return (
    <section aria-labelledby={id} data-testid="staged-app-collections">
      <h3 id={id} className="m-0 mb-2 text-[13px] font-medium text-ink">
        Collections
      </h3>
      <div className="divide-y divide-line rounded-lg border border-line bg-bg">
        {collections.map((collection) => (
          <div key={collection.datasetId} className="flex flex-col gap-1.5 px-3 py-3">
            <div className="flex items-center gap-2">
              <Table2 size={14} aria-hidden className="shrink-0 text-muted" />
              <span className="min-w-0 truncate text-[13px] font-medium text-ink">
                {collection.name}
              </span>
              {collection.alias ? (
                <span className="shrink-0 font-mono text-[11px] text-muted">
                  {collection.alias}
                </span>
              ) : null}
              <span className="flex-1" />
              {collection.action === "create" ? (
                <Pill tone={collection.applied ? "success" : "warning"}>
                  {collection.applied ? "Created" : "New"}
                </Pill>
              ) : collection.action === "migrate" ? (
                <Pill tone={collection.applied ? "success" : "warning"}>
                  {collection.applied ? "Updated" : "Update"}
                </Pill>
              ) : (
                <Pill>Existing</Pill>
              )}
            </div>
            {collection.action === "create" && collection.tables?.length ? (
              <ul className="m-0 list-none space-y-1 pl-5 text-[12px] text-muted">
                {collection.tables.map((table) => (
                  <li key={table.name}>
                    <span className="font-medium text-ink">{table.name}</span>
                    {table.fields.length ? `: ${table.fields.join(", ")}` : ""}
                  </li>
                ))}
              </ul>
            ) : collection.action === "migrate" && collection.changes?.length ? (
              <ul className="m-0 list-none space-y-1 pl-5 text-[12px] text-muted">
                {collection.changes.map((change, index) => (
                  <li key={`${change.kind}-${index}`}>{change.summary}</li>
                ))}
              </ul>
            ) : collection.action === "unchanged" ? (
              <p className="m-0 pl-5 text-[12px] text-muted">No rule changes.</p>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

type RowState = { status: { text: string; published: boolean | null }; actions: ReactNode };

/** One audience on the Publish box: who can open the app, whether it is live for them, and what to do next. */
function AudienceRow(props: RowState & { icon: LucideIcon; testId: string; label: string }) {
  const Icon = props.icon;
  const { text, published } = props.status;
  const Mark = published === true ? CircleCheck : published === false ? TriangleAlert : null;
  return (
    <li data-testid={props.testId} className="flex items-center gap-2 px-3 py-2 text-[13px]">
      <Icon size={14} aria-hidden className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="m-0 truncate text-ink">{props.label}</p>
        <p
          data-testid={`${props.testId}-state`}
          className={`m-0 flex items-center gap-1 text-[12px] ${published === false ? "text-warning" : "text-muted"}`}
        >
          {Mark ? <Mark size={12} aria-hidden className={published ? "text-success" : ""} /> : null}
          <span className="truncate">{text}</span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{props.actions}</div>
    </li>
  );
}

type Phones = { kind: "off" } | { kind: "failed"; appRoot: string | null; reason: string } | null;

type LocalReview = { status: "loading" } | { status: "failed" } | (Checked & { status: "ready" });

function PublicationDialog(
  props: PublicationProps & {
    visible: boolean;
    onOpenCollection?: (target: AppReviewCollectionTarget) => void;
    onClose: () => void;
    onReopen: () => void;
  },
) {
  const versionId = props.version?.id ?? "main";
  const [view, setView] = useState<"local" | "links">(props.localApproval ? "local" : "links");
  const [openDatasetDetails, setOpenDatasetDetails] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [links, setLinks] = useState<ActiveLink[]>([]);
  const previousLinksRef = useRef<ActiveLink[]>([]);
  const hasChosenLinkRef = useRef(false);
  const [selected, setSelected] = useState(MEMBERS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [reactivating, setReactivating] = useState(false);
  const [linkReads, setLinkReads] = useState<NonNullable<AppDatasetCapability["linkReads"]>>([]);
  const [preparedLink, setPreparedLink] = useState("");
  const [preparedGrantId, setPreparedGrantId] = useState<string | null>(null);
  const [preparedLinkAccess, setPreparedLinkAccess] = useState<ActiveLink["access"] | null>(null);
  const [preparedForMembers, setPreparedForMembers] = useState(false);
  const [busy, setBusy] = useState<
    "prepare" | "approve" | "withdraw" | "revokeCollection" | "open" | "preview" | null
  >(null);
  const [busyPublicationId, setBusyPublicationId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [publications, setPublications] = useState<Publication[]>([]);
  const [pendingWithdraw, setPendingWithdraw] = useState<Publication[] | null>(null);
  // The versions Publish changes replaces. The server ends them once the new one is live, and their links open it.
  const [supersedes, setSupersedes] = useState<Publication[]>([]);
  // A link made here, with its URL from createLink, until the link list reads it back.
  const [createdLink, setCreatedLink] = useState<{ grantId: string; url: string } | null>(null);
  const [preparedNote, setPreparedNote] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<Publication | null>(null);
  const [publicationsLoading, setPublicationsLoading] = useState(true);
  const [responseRequests, setResponseRequests] = useState<ReadonlySet<string>>(new Set());
  const responsesBusy = responseRequests.size > 0;
  const responseBusyChanged = useCallback((grantId: string, active: boolean) => {
    setResponseRequests((previous) => {
      if (previous.has(grantId) === active) return previous;
      const next = new Set(previous);
      if (active) next.add(grantId);
      else next.delete(grantId);
      return next;
    });
  }, []);
  const [publicationsError, setPublicationsError] = useState<string | null>(null);
  const [publicationsReload, setPublicationsReload] = useState(0);
  // Share links stays hidden when the server does not publish apps here, or when the sync status already says it is unreachable.
  const [linksHidden, setLinksHidden] = useState(false);
  const [listUnavailable, setListUnavailable] = useState(false);
  // The server failed to return this app's links. Share links then keeps its label with one line and Try again.
  const [linksFailed, setLinksFailed] = useState(false);
  // Local approvals need no host, so they load and fail independently of links and shared publications.
  const [localReview, setLocalReview] = useState<LocalReview>({ status: "loading" });
  const [localReload, setLocalReload] = useState(0);
  // The candidate the person approves here. It stays on screen while a replacement prepares.
  const [localCandidate, setLocalCandidate] = useState<Prepared | null>(null);
  const [candidateState, setCandidateState] = useState<"idle" | "loading" | "failed">("idle");
  const [localFailure, setLocalFailure] = useState<string | null>(null);
  const localNotice = useRef<{ fallback: string; cause: unknown } | null>(null);
  const failLocal = (
    fallback: string,
    cause: unknown,
    shown = ipcErrorMessage(cause, fallback),
  ) => {
    localNotice.current = { fallback, cause };
    setLocalFailure(shown);
  };
  const clearLocal = () => {
    localNotice.current = null;
    setLocalFailure(null);
    setPreviewFailed(null);
    setPreviewNotes([]);
  };
  const [approveFailed, setApproveFailed] = useState<string | null>(null);
  const [workSummaryBusy, setWorkSummaryBusy] = useState(false);
  // Opening an approved app in the browser failed. It shows here while the dialog is open, and goes to Notices when it closes.
  const [openFailed, setOpenFailed] = useState<string | null>(null);
  const openFailure = useRef<{ publicationId: string; cause: unknown } | null>(null);
  const [previewFailed, setPreviewFailed] = useState<string | null>(null);
  const [exampleData, setExampleData] = useState(false);
  const [previewNotes, setPreviewNotes] = useState<string[]>([]);
  // The preview this dialog opened. It closes with the dialog or its candidate, so it never outlives the review.
  const previewId = useRef<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  // Links and publications need this workspace synced; approval for this device does not. A failed check counts as
  // synced for link loaders so they report their own errors, while external-call cards distinguish pending/failed host checks.
  const [cloudHost, setCloudHost] = useState<"pending" | "local" | "server" | "failed">("pending");
  const [cloudHostReload, setCloudHostReload] = useState(0);
  const synced = cloudHost === "pending" ? null : cloudHost !== "local";
  const externalRunHost =
    cloudHost === "server"
      ? true
      : cloudHost === "local"
        ? false
        : cloudHost === "pending"
          ? ("checking" as const)
          : ("failed" as const);
  const membersPrepared = useRef(!props.forMembers);
  const alive = useRef(true);
  const request = useRef(0);
  const preparing = useRef(0);
  const candidate = useRef<Prepared | null>(null);
  const localCandidateRef = useRef<Prepared | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const filesId = useId();
  const api = useRef(bridge()).current;
  const selectedLink = links.find((link) => link.grantId === selected);
  const linkName = (grantId: string) => {
    const found = links.find((link) => link.grantId === grantId);
    return found ? linkLabel(found, links) : "Share link";
  };
  const committing =
    busy === "approve" || busy === "withdraw" || busy === "revokeCollection" || responsesBusy;
  const committingRef = useRef(committing);
  committingRef.current = committing;
  const openCollection = props.onOpenCollection
    ? (target: AppReviewCollectionTarget) => {
        if (committingRef.current) return;
        props.onOpenCollection?.(target);
      }
    : undefined;
  // Backend data errors go to the shell's Notices when root passes reportShellError; otherwise this dialog's own alert line.
  const reportError: ReportPermissionError =
    props.reportError ?? ((fallback, cause) => setError(ipcErrorMessage(cause, fallback)));
  const report = useRef(reportError);
  report.current = reportError;
  const reopen = useRef(props.onReopen);
  reopen.current = props.onReopen;
  const localChanged = () => {
    setLocalReload((value) => value + 1);
    props.onLocalChange?.();
  };
  const folder = props.appRoot.split("/").pop() || props.appRoot;
  const title = props.title || folder;
  const closePreview = () => {
    const shown = previewId.current;
    setPreviewNotes([]);
    if (!shown) return;
    previewId.current = null;
    void api
      .appPreview({ action: "close", workspaceId: props.workspaceId, previewId: shown })
      .catch(() => undefined);
  };
  const closePreviewRef = useRef(closePreview);
  closePreviewRef.current = closePreview;

  useEffect(() => {
    if (!props.visible) return;
    (prepared ? reviewHeading.current : heading.current)?.focus();
  }, [prepared, props.visible, view]);

  const cancel = (value: Prepared | null) => {
    if (value)
      void api
        .publishOwnerApp({
          action: "cancel",
          workspaceId: props.workspaceId,
          approvalId: value.approvalId,
        })
        .catch(() => undefined);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current += 1;
      cancel(candidate.current);
      cancel(localCandidateRef.current);
      const failure = openFailure.current;
      if (failure) openAgain.current(failure.publicationId, failure.cause);
      const notice = localNotice.current;
      if (notice) report.current(notice.fallback, notice.cause, reopen.current);
    };
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      const rows: ActiveLink[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await api.listRelayShareLinks({
          workspaceId: props.workspaceId,
          ...(cursor ? { cursor } : {}),
        });
        if (!current) return;
        for (const row of page.links) {
          if (
            row.status === "active" &&
            row.revokedAtMs === null &&
            row.selector !== null &&
            (row.selector.paths.length === 0 ||
              row.selector.paths.some(
                (path) => props.appRoot === path || props.appRoot.startsWith(path + "/"),
              )) &&
            !rows.some((link) => link.grantId === row.grantId)
          )
            rows.push(row as ActiveLink);
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw new Error("The link list changed. Reload the links.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (current) {
        const previous = previousLinksRef.current;
        previousLinksRef.current = rows;
        setLinks(rows);
        setSelected((value) => {
          if (value === MEMBERS && hasChosenLinkRef.current) return MEMBERS;
          if (value !== MEMBERS) {
            const match = rows.find((link) => link.grantId === value);
            const prev = previous.find((link) => link.grantId === value);
            if (match && (!prev || prev.access === match.access)) return value;
            hasChosenLinkRef.current = false;
          }
          const exactFolderView = rows.find(
            (link) =>
              link.access === "view" &&
              link.selector.versionId === null &&
              link.selector.paths.length === 1 &&
              link.selector.paths[0] === props.appRoot,
          );
          const anyView = rows.find((link) => link.access === "view");
          return exactFolderView?.grantId ?? anyView?.grantId ?? MEMBERS;
        });
      }
    })()
      .catch((error) => {
        if (current) {
          setLoadError(ipcErrorMessage(error, "dohc could not load the links."));
          setSelected((value) =>
            value === MEMBERS || previousLinksRef.current.some((link) => link.grantId === value)
              ? value
              : MEMBERS,
          );
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [api, props.workspaceId, props.appRoot, reload]);
  useEffect(
    () =>
      api.onLocalAppsChanged((event) => {
        if (event.workspaceId !== props.workspaceId) return;
        setReload((value) => value + 1);
        setPublicationsReload((value) => value + 1);
      }),
    [api, props.workspaceId],
  );

  // Signed out of the workspace's server: Share links offers Connect server instead of reading the list.
  // The links view keeps its own errors, so only the review on this device skips the list.
  const linksSignedOut =
    !!props.localApproval &&
    !!props.access &&
    accessReasonForLane(props.access.context.facts, "granted") === "signed-out";
  useEffect(() => {
    let current = true;
    setPublicationsLoading(true);
    setPublicationsError(null);
    setLinksHidden(false);
    setListUnavailable(false);
    if (linksSignedOut) {
      setPublications([]);
      setLinksFailed(false);
      setPublicationsLoading(false);
      return;
    }
    void (async () => {
      const rows: Publication[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await api.publishOwnerApp({
          action: "list",
          workspaceId: props.workspaceId,
          appRoot: props.appRoot,
          ...(cursor ? { cursor } : {}),
        });
        if (!current) return;
        if (page.kind === "listUnavailable") {
          setPublications([]);
          setListUnavailable(true);
          setLinksHidden(true);
          setLinksFailed(false);
          return;
        }
        if (page.kind !== "listed") throw new Error("dohc could not load app publications.");
        for (const row of page.publications) {
          if (
            (row.manifestUnavailable ||
              ((row.movedToRoot ?? row.appRoot) === props.appRoot &&
                !(row.movedToRoot && row.successorPublicationId))) &&
            !rows.some((value) => value.publicationId === row.publicationId)
          )
            rows.push(row);
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error("The publication list changed. Try again.");
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (current) {
        setPublications(rows);
        setLinksFailed(false);
      }
    })()
      .catch(async (error) => {
        if (!current) return;
        // Offline, or stopped until one side updates: the title bar already
        // reports it, so Share links adds nothing of its own.
        let status: SyncStatusResult | null = null;
        try {
          status = await api.getSyncStatus({ workspaceId: props.workspaceId });
        } catch {
          /* Without a status, the line shows. */
        }
        if (!current) return;
        setPublicationsError(ipcErrorMessage(error, "dohc could not load app publications."));
        const offline = syncNamesServer(status) || status?.updateRequired !== undefined;
        setLinksHidden(offline);
        setLinksFailed(!offline);
      })
      .finally(() => {
        if (current) setPublicationsLoading(false);
      });
    return () => {
      current = false;
    };
  }, [api, props.workspaceId, props.appRoot, publicationsReload, linksSignedOut]);

  useEffect(() => {
    let current = true;
    setCloudHost("pending");
    void (async () => {
      const status = await api.cloudStatus({ workspaceId: props.workspaceId });
      if (current) setCloudHost(status.workspaceSynced !== false ? "server" : "local");
    })().catch(() => {
      if (current) setCloudHost("failed");
    });
    return () => {
      current = false;
    };
  }, [api, props.workspaceId, cloudHostReload]);

  const [phones, setPhones] = useState<Phones>(null);
  const [phonesReload, setPhonesReload] = useState(0);
  useEffect(() => {
    if (!props.localApproval || props.version) return;
    let current = true;
    void (async () => {
      const settings = await api.getUserSettings();
      if (!current) return;
      if (!settings.settings.apps.sendToPhones) return setPhones({ kind: "off" });
      const status = await api.getSyncStatus({ workspaceId: props.workspaceId });
      if (!current) return;
      const failure = status.appsNotSent?.find(
        (row) => row.appRoot === props.appRoot || row.appRoot === null,
      );
      setPhones(failure ? { kind: "failed", ...failure } : null);
    })().catch(() => {
      if (current) setPhones(null);
    });
    return () => {
      current = false;
    };
  }, [api, props.workspaceId, props.appRoot, props.localApproval, props.version, phonesReload]);
  const retryPhones = async (appRoot: string | null) => {
    try {
      await api.retryPhoneApp({ workspaceId: props.workspaceId, appRoot });
    } catch (cause) {
      reportError(
        "dohc could not send this app to your phones.",
        cause,
        () => void retryPhones(appRoot),
      );
    }
    if (alive.current) setPhonesReload((value) => value + 1);
  };

  // The approval here, whether the source still matches it, and any staged review. Nothing here compiles the app.
  useEffect(() => {
    if (!props.localApproval) return;
    let current = true;
    setLocalReview({ status: "loading" });
    clearLocal();
    setCandidateState((value) => (value === "failed" ? "idle" : value));
    void (async () => {
      const checked = await api.publishOwnerApp({
        action: "checkLocal",
        workspaceId: props.workspaceId,
        appRoot: props.appRoot,
        versionId,
      });
      if (!current) return;
      if (checked.kind !== "localChecked") throw new Error(checkFailed);
      // The dialog keeps a known approval when its source can't be read, and treats the source as unchanged.
      // Without an approval, preparation reports the problem.
      if (checked.approval && checked.sourceError && !props.publishOnly)
        failLocal(sourceCheckFailed, new Error(checked.sourceError));
      setLocalReview({ ...checked, status: "ready" });
    })().catch((error) => {
      if (!current) return;
      setLocalReview({ status: "failed" });
      if (!props.publishOnly) failLocal(checkFailed, error);
    });
    return () => {
      current = false;
    };
  }, [
    api,
    props.workspaceId,
    props.appRoot,
    props.localApproval,
    props.publishOnly,
    localReload,
    versionId,
  ]);

  const review = localReview.status === "ready" ? localReview : null;
  const approval = review?.approval ?? null;
  const staged = review?.staged ?? null;
  useEffect(
    () => () => closePreviewRef.current(),
    [localCandidate, staged?.stageId, staged?.reviewDigest],
  );
  const changed = review?.review === "changed";
  // Only a first review stages the island, which creates its Collections. A changed source prepares like any app, so an
  // island that now calls outside services can still be approved here.
  const stageIsland = props.appRoot === ISLAND_APP_ROOT && versionId === "main" && !approval;
  const needsCandidate = !!review && !staged && (!approval || changed);

  // A first review or changed source shows the exact candidate, so approval binds what the person read.
  const prepareLocalCandidate = async () => {
    const mine = ++request.current;
    preparing.current = mine;
    setCandidateState("loading");
    try {
      // An app whose Collection is new answers prepareLocal with a staged review, which creates the Collection.
      const result = await api.publishOwnerApp(
        stageIsland
          ? { action: "stage", workspaceId: props.workspaceId, appRoot: props.appRoot }
          : {
              action: "prepareLocal",
              workspaceId: props.workspaceId,
              appRoot: props.appRoot,
              versionId,
            },
      );
      if (result.kind === "staged" && result.stage.appRoot === props.appRoot) {
        if (!alive.current || mine !== request.current) return;
        // One render shows the staged review, so this effect never stages twice.
        setLocalReview((value) =>
          value.status === "ready" ? { ...value, staged: result.stage } : value,
        );
        setCandidateState("idle");
        return;
      }
      const fresh = alive.current && mine === request.current;
      if (
        !fresh ||
        result.kind !== "prepared" ||
        result.appRoot !== props.appRoot ||
        result.local !== true
      ) {
        if (result.kind === "prepared") cancel(result);
        if (!fresh) return;
        throw new Error("dohc could not prepare this app.");
      }
      let verified: Prepared;
      try {
        verified = verifiedPrepared(result);
      } catch (cause) {
        cancel(result);
        throw cause;
      }
      cancel(localCandidateRef.current);
      localCandidateRef.current = verified;
      setLocalCandidate(verified);
      setCandidateState("idle");
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      cancel(localCandidateRef.current);
      localCandidateRef.current = null;
      setLocalCandidate(null);
      setCandidateState("failed");
      const words = ipcErrorMessage(cause, "");
      failLocal(
        "dohc could not prepare this app.",
        new Error(words),
        `dohc could not prepare this app.${words ? ` ${words}` : ""}`,
      );
    } finally {
      // Another action took over, so a later render prepares again if the review still needs it.
      if (alive.current && mine !== request.current && preparing.current === mine)
        setCandidateState("idle");
    }
  };
  useEffect(() => {
    if (
      !props.publishOnly &&
      view === "local" &&
      !prepared &&
      needsCandidate &&
      !localCandidate &&
      candidateState === "idle" &&
      !busy
    )
      void prepareLocalCandidate();
  });
  // A retry waits in this effect for any running action, so it never takes over an approval or a removal.
  const retryPreparation = () => {
    clearLocal();
    setCandidateState((value) => (value === "failed" ? "idle" : value));
  };

  // Once the dialog has closed, Try again in Notices opens the app itself, as the person asked.
  const openFailedNotice = (publicationId: string, cause: unknown) =>
    report.current(
      "dohc could not open this app in your browser.",
      cause,
      () => void openApproved(publicationId, () => true),
    );
  const openAgain = useRef(openFailedNotice);
  openAgain.current = openFailedNotice;
  const openApproved = async (publicationId: string, current = () => alive.current) => {
    try {
      await openLocalApp(api, props.workspaceId, publicationId, current);
    } catch (cause) {
      openFailedNotice(publicationId, cause);
    }
  };
  // Open in browser while the dialog is open: a failure stays in place above the button that retries.
  const openInBrowser = async (publicationId: string) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("open");
    setOpenFailed(null);
    setError(null);
    openFailure.current = null;
    try {
      await openLocalApp(
        api,
        props.workspaceId,
        publicationId,
        () => alive.current && mine === request.current,
      );
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      openFailure.current = { publicationId, cause };
      setOpenFailed(ipcErrorMessage(cause, "dohc could not open this app in your browser."));
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };

  const openPreview = async (
    target:
      | { action: "openLocal"; approvalId: string; candidateDigest: string }
      | { action: "openStaged"; stageId: string; reviewDigest: string },
  ) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("preview");
    setPreviewFailed(null);
    setPreviewNotes([]);
    const id = previewId.current ?? (previewId.current = crypto.randomUUID());
    // A window title is one line of at most 200 characters.
    const line = Array.from(title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim())
      .slice(0, 200)
      .join("");
    try {
      const { notes } = await api.appPreview({
        ...target,
        workspaceId: props.workspaceId,
        previewId: id,
        ...(line ? { title: line } : {}),
        ...(exampleData ? { exampleData: true } : {}),
      });
      if (alive.current && mine === request.current) setPreviewNotes(notes ?? []);
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      setPreviewFailed(ipcErrorMessage(cause, "dohc could not open a preview of this app."));
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };
  const exampleDataBox = (
    <label className="flex items-center gap-2 text-[13px] text-ink">
      <input
        type="checkbox"
        data-testid="app-publication-preview-example-data"
        checked={exampleData}
        disabled={!!busy || responsesBusy}
        onChange={(event) => setExampleData(event.target.checked)}
      />
      With example data
    </label>
  );
  const previewButton = (target: Parameters<typeof openPreview>[0] | null, disabled: boolean) => (
    <SecondaryButton
      data-testid="app-publication-preview"
      aria-busy={busy === "preview"}
      disabled={!target || disabled || !!busy || responsesBusy}
      onClick={() => target && void openPreview(target)}
    >
      {busy === "preview" ? "Opening…" : "Preview"}
    </SecondaryButton>
  );

  const previewFailure = previewFailed !== null && (
    <p role="alert" title={previewFailed} className="m-0 text-right text-[13px] text-danger">
      {previewFailed}
    </p>
  );
  // Why the preview's example data left some out.
  const previewNote = previewNotes.length > 0 && (
    <p role="status" className="m-0 text-right text-[13px] text-warning">
      {previewNotes.join(" ")}
    </p>
  );

  const approveStaged = async (proposal: StagedProposal) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("approve");
    setApproveFailed(null);
    setError(null);
    try {
      const result = await api.publishOwnerApp({
        action: "approveStaged",
        workspaceId: props.workspaceId,
        stageId: proposal.stageId,
        reviewDigest: proposal.reviewDigest,
      });
      if (!alive.current || mine !== request.current) return;
      if (result.kind !== "stagedApproved")
        throw new Error("dohc could not confirm this approval.");
      closePreview();
      localChanged();
      if (result.collectionsApplied.length > 0) props.onCollectionsChange?.();
      if (props.localApproval === "browser") await openApproved(result.publicationId);
      if (alive.current && mine === request.current) props.onClose();
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      setApproveFailed(ipcErrorMessage(cause, "dohc could not approve this staged review."));
      setLocalReload((value) => value + 1);
      props.onCollectionsChange?.();
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };

  const discardStaged = async (proposal: StagedProposal) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("withdraw");
    setApproveFailed(null);
    setError(null);
    try {
      const result = await api.publishOwnerApp({
        action: "discardStaged",
        workspaceId: props.workspaceId,
        stageId: proposal.stageId,
      });
      if (!alive.current || mine !== request.current) return;
      if (result.kind !== "stagedDiscarded")
        throw new Error("dohc could not discard this staged review.");
      closePreview();
      localChanged();
      // A review that creates a Collection would only stage again, so discarding it closes the dialog.
      if (stageIsland || proposal.collections.some((collection) => collection.action === "create"))
        props.onClose();
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      setError(ipcErrorMessage(cause, "dohc could not discard this staged review."));
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };

  const approveLocal = async () => {
    const value = localCandidate;
    if (!value || busy || responsesBusy || candidateState !== "idle") return;
    const mine = ++request.current;
    setBusy("approve");
    setApproveFailed(null);
    setError(null);
    try {
      const result = await api.publishOwnerApp({
        action: "approve",
        workspaceId: props.workspaceId,
        approvalId: value.approvalId,
        candidateDigest: value.candidateDigest,
      });
      if (!alive.current || mine !== request.current) return;
      if (result.kind !== "published" || result.local !== true)
        throw new Error("dohc could not confirm this approval.");
      closePreview();
      localCandidateRef.current = null;
      setLocalCandidate(null);
      localChanged();
      props.onLocalApproval?.();
      // An app in a tab reopens there on its own once approved.
      if (props.localApproval === "browser") await openApproved(result.publicationId);
      if (alive.current && mine === request.current) props.onClose();
    } catch (cause) {
      if (!alive.current || mine !== request.current) return;
      // Every attempt spends its candidate, so Try again approves a new one. The old one stays on screen until it arrives.
      localCandidateRef.current = null;
      setApproveFailed(ipcErrorMessage(cause, "dohc could not approve this app."));
      setBusy(null);
      void prepareLocalCandidate();
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };

  // A function input makes the link first. Its Try again calls the same function, so a retry keeps that link's operationId.
  const prepareWith = async (
    input: PrepareInput | (() => Promise<PrepareInput>),
    link: string,
    replaces: Publication[] = [],
    note: string | null = null,
  ) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("prepare");
    setError(null);
    setNotice(null);
    try {
      const initialGrant =
        typeof input !== "function" && input.audience !== "workspace"
          ? (input.grantId ?? null)
          : null;
      const initialAccess = initialGrant
        ? (previousLinksRef.current.find((row) => row.grantId === initialGrant)?.access ?? null)
        : typeof input === "function"
          ? "view"
          : null;
      const selection = typeof input === "function" ? await input() : input;
      if (!alive.current || mine !== request.current) return;
      const result = await api.publishOwnerApp(selection);
      if (!alive.current || mine !== request.current) {
        if (result.kind === "prepared") cancel(result);
        return;
      }
      if (result.kind !== "prepared" || result.appRoot !== props.appRoot || result.local === true) {
        if (result.kind === "prepared") cancel(result);
        throw new Error("dohc could not prepare this app.");
      }
      candidate.current = result;
      const verified = verifiedPrepared(result);
      setPrepared(verified);
      setReactivating(false);
      setLinkReads([]);
      const preparedGrant = selection.audience === "workspace" ? null : (selection.grantId ?? null);
      const currentLink = preparedGrant
        ? previousLinksRef.current.find((row) => row.grantId === preparedGrant)
        : undefined;
      setPreparedGrantId(preparedGrant);
      setPreparedLinkAccess(initialAccess);
      setPreparedLink(currentLink ? linkLabel(currentLink, previousLinksRef.current) : link);
      setPreparedNote(note);
      setSupersedes(replaces);
      setPreparedForMembers(selection.audience === "workspace");
    } catch (cause) {
      if (alive.current && mine === request.current) {
        cancel(candidate.current);
        candidate.current = null;
        // After the dialog closes, Try again reopens it so the owner can prepare the app again.
        reportError(
          "dohc could not prepare this app.",
          new Error(ipcErrorMessage(cause, "")),
          () => {
            if (alive.current) void prepareWith(input, link, replaces, note);
            else props.onReopen();
          },
        );
      }
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };
  const prepare = () =>
    selected === MEMBERS
      ? prepareWith(
          {
            action: "prepare",
            workspaceId: props.workspaceId,
            appRoot: props.appRoot,
            audience: "workspace",
          },
          MEMBERS_LABEL,
        )
      : selectedLink
        ? prepareWith(
            {
              action: "prepare",
              workspaceId: props.workspaceId,
              appRoot: props.appRoot,
              shareId: selectedLink.shareId,
              grantId: selectedLink.grantId,
            },
            linkLabel(selectedLink, links),
          )
        : undefined;

  const reviewReactivation = async (
    publication: Publication | LocalHistoryEntry,
    replaces: Publication[] = [],
    note: string | null = null,
  ) => {
    const localHistory = !("audience" in publication);
    if (
      busy ||
      responsesBusy ||
      (localHistory
        ? candidateState === "loading"
        : publication.manifestUnavailable || publication.active || !publication.linkCurrent)
    )
      return;
    const mine = ++request.current;
    if (localHistory) {
      cancel(localCandidateRef.current);
      localCandidateRef.current = null;
      setLocalCandidate(null);
    }
    setBusy("prepare");
    setBusyPublicationId(publication.publicationId);
    setError(null);
    setNotice(null);
    const loadError = localHistory
      ? "dohc could not load this earlier version."
      : "dohc could not load this publication.";
    const targetGrant =
      !localHistory && publication.audience !== "workspace" ? (publication.grantId ?? null) : null;
    const targetAccess = targetGrant
      ? (previousLinksRef.current.find((row) => row.grantId === targetGrant)?.access ?? null)
      : null;
    try {
      const result = await api.publishOwnerApp({
        action: "reviewReactivation",
        workspaceId: props.workspaceId,
        publicationId: publication.publicationId,
      });
      if (!alive.current || mine !== request.current) {
        if (result.kind === "prepared") cancel(result);
        return;
      }
      if (
        result.kind !== "prepared" ||
        result.appRoot !== props.appRoot ||
        Boolean(result.local) !== localHistory
      ) {
        if (result.kind === "prepared") cancel(result);
        throw new Error(loadError);
      }
      candidate.current = result;
      setPrepared(verifiedPrepared(result));
      setReactivating(true);
      setSupersedes(localHistory ? [] : replaces);
      setPreparedNote(localHistory ? null : note);
      setPreparedForMembers(!localHistory && publication.audience === "workspace");
      setPreparedGrantId(targetGrant);
      setPreparedLinkAccess(targetAccess);
      setPreparedLink(
        localHistory
          ? ""
          : publication.audience === "workspace"
            ? MEMBERS_LABEL
            : targetGrant
              ? linkName(targetGrant)
              : "Share link",
      );
    } catch (cause) {
      if (alive.current && mine === request.current) {
        cancel(candidate.current);
        candidate.current = null;
        setError(ipcErrorMessage(cause, loadError));
        if (localHistory) setLocalReload((value) => value + 1);
        else setPublicationsReload((value) => value + 1);
      }
    } finally {
      if (alive.current && mine === request.current) {
        setBusy(null);
        setBusyPublicationId(null);
      }
    }
  };

  const clearPrepared = () => {
    setPrepared(null);
    setPreparedGrantId(null);
    setPreparedLinkAccess(null);
  };

  const approve = async () => {
    if (busy || responsesBusy || !prepared) return;
    const mine = ++request.current;
    setBusy("approve");
    setError(null);
    try {
      const localRestore = prepared.local === true;
      const result = await api.publishOwnerApp({
        action: "approve",
        workspaceId: props.workspaceId,
        approvalId: prepared.approvalId,
        candidateDigest: prepared.candidateDigest,
        ...(!localRestore &&
        !reactivating &&
        !preparedForMembers &&
        prepared.capabilities.some((value) => value.kind === "dataset")
          ? { linkReads }
          : {}),
      });
      if (!alive.current || mine !== request.current) return;
      if (localRestore) {
        if (result.kind !== "published" || result.local !== true)
          throw new Error("dohc could not confirm this approval.");
        candidate.current = null;
        clearLocal();
        clearPrepared();
        localChanged();
        if (props.localApproval === "browser") await openApproved(result.publicationId);
        if (alive.current && mine === request.current) props.onClose();
        return;
      }
      if (result.kind !== "published" || result.local === true)
        throw new Error("dohc could not confirm this publication.");
      candidate.current = null;
      localChanged();
      setPublicationsReload((value) => value + 1);
      clearPrepared();
      setNotice(
        reactivating
          ? "App republished."
          : supersedes.length > 0
            ? "Changes published."
            : preparedForMembers
              ? "App published for workspace members."
              : "App published. Anyone with the link can open it.",
      );
    } catch (cause) {
      if (alive.current && mine === request.current) {
        cancel(prepared);
        candidate.current = null;
        clearPrepared();
        localChanged();
        setPublicationsReload((value) => value + 1);
        setError(ipcErrorMessage(cause, "dohc could not confirm this publication."));
      }
    } finally {
      if (alive.current && mine === request.current) setBusy(null);
    }
  };

  const withdraw = async (
    publication: Publication | LocalPublication,
    local = false,
  ): Promise<boolean> => {
    if (busy || responsesBusy) return false;
    const mine = ++request.current;
    setBusy("withdraw");
    setBusyPublicationId(publication.publicationId);
    setError(null);
    setApproveFailed(null);
    setOpenFailed(null);
    openFailure.current = null;
    try {
      const result = await api.publishOwnerApp({
        action: "withdraw",
        workspaceId: props.workspaceId,
        publicationId: publication.publicationId,
        expectedAuthorityRevision: publication.authorityRevision,
      });
      if (!alive.current || mine !== request.current) return false;
      if (
        local &&
        result.kind === "withdrawalUnconfirmed" &&
        result.publicationId === publication.publicationId
      ) {
        // Access ended. Trying again at the ending revision confirms responses the app sent before it.
        localChanged();
        reportError(unconfirmedRemoval(result.unresolvedCreates), undefined, () => {
          if (alive.current)
            void withdraw({ ...publication, authorityRevision: result.authorityRevision }, true);
        });
        return false;
      }
      if (result.kind !== "withdrawn")
        throw new Error("dohc could not confirm that this publication ended. Try again.");
      // The review shows the removed approval itself, so only a link says what changed.
      if (local) localChanged();
      else {
        setPublicationsReload((value) => value + 1);
        setNotice(
          "audience" in publication && publication.audience === "workspace"
            ? "App unpublished for workspace members."
            : "App unpublished. The share link still works for its other shared content.",
        );
      }
      return true;
    } catch (cause) {
      if (alive.current && mine === request.current) {
        setError(ipcErrorMessage(cause, "dohc could not end app access. Try again."));
        if (local) localChanged();
        else setPublicationsReload((value) => value + 1);
      }
      return false;
    } finally {
      if (alive.current && mine === request.current) {
        setBusy(null);
        setBusyPublicationId(null);
      }
    }
  };
  const revokeCollection = async (publication: Publication) => {
    if (busy || responsesBusy) return;
    const mine = ++request.current;
    setBusy("revokeCollection");
    setBusyPublicationId(publication.publicationId);
    setError(null);
    try {
      const result = await api.publishOwnerApp({
        action: "revokeCollection",
        workspaceId: props.workspaceId,
        publicationId: publication.publicationId,
        expectedAuthorityRevision: publication.authorityRevision,
      });
      if (!alive.current || mine !== request.current) return;
      if (
        result.kind !== "collectionRevoked" ||
        result.publicationId !== publication.publicationId ||
        result.authorityRevision !== publication.authorityRevision + 1
      )
        throw new Error("dohc could not confirm Collection access was revoked.");
      setPublicationsReload((value) => value + 1);
      setNotice(
        "App Collection access revoked. Prepare the app again to review and restore access.",
      );
    } catch (cause) {
      if (alive.current && mine === request.current) {
        setError(
          ipcErrorMessage(cause, "dohc could not confirm that Collection access was revoked."),
        );
        setPublicationsReload((value) => value + 1);
      }
    } finally {
      if (alive.current && mine === request.current) {
        setBusy(null);
        setBusyPublicationId(null);
      }
    }
  };

  const back = () => {
    cancel(candidate.current);
    candidate.current = null;
    clearPrepared();
    setSupersedes([]);
    setError(null);
  };

  const base = {
    action: "prepare",
    workspaceId: props.workspaceId,
    appRoot: props.appRoot,
  } as const;
  // createLink with an operationId made once per click, so that click's Try again gets the same link back.
  const newAppLink = () => {
    const operationId = crypto.randomUUID();
    return async (): Promise<PrepareInput> => {
      const result = await api.publishOwnerApp({
        action: "createLink",
        workspaceId: props.workspaceId,
        appRoot: props.appRoot,
        access: "view",
        operationId,
      });
      if (result.kind !== "linkCreated" && result.kind !== "urlUnavailable")
        throw new Error("dohc could not confirm the new link.");
      if (alive.current) {
        if (result.kind === "linkCreated")
          setCreatedLink({ grantId: result.grantId, url: result.url });
        setReload((value) => value + 1);
      }
      return { ...base, shareId: result.shareId, grantId: result.grantId };
    };
  };
  const firstWithdraw = pendingWithdraw?.[0];
  const closeWithdrawal = () => {
    setPendingWithdraw(null);
    heading.current?.focus();
  };
  const closeRevocation = () => {
    setPendingRevoke(null);
    heading.current?.focus();
  };

  const preparedOperationIds = (prepared?.capabilities ?? []).flatMap((capability) =>
    capability.kind === "dataset" ? capability.operationIds : [],
  );
  const linkReadChoice: LinkReadChoice = {
    selected: new Set(linkReads.map((read) => read.operationId)),
    shared: new Set(
      preparedOperationIds.filter((id, index) => preparedOperationIds.indexOf(id) !== index),
    ),
    disabled: !!busy,
    onChange: (operation, checked) =>
      setLinkReads((previous) =>
        checked
          ? [
              ...previous,
              {
                operationId: operation.operationId,
                fieldIds: operation.fields!.map((field) => field.fieldId),
              },
            ]
          : previous.filter((read) => read.operationId !== operation.operationId),
      ),
  };

  const localView = view === "local" && !prepared;
  // A candidate under review lists the files Approve changes binds; the source check's list is the fallback.
  const paths = localView
    ? (staged?.sourcePaths ??
      (needsCandidate ? localCandidate?.sourcePaths : undefined) ??
      review?.source?.sourcePaths)
    : undefined;
  const shown = (path: string) =>
    path.startsWith(`${props.appRoot}/`) ? path.slice(props.appRoot.length + 1) : path;
  const boxCapabilities = !review
    ? null
    : staged
      ? staged.capabilities
      : (!needsCandidate || props.publishOnly) && approval
        ? approvedCapabilities(approval)
        : (localCandidate?.capabilities ?? null);
  const boxExternal = staged
    ? null
    : !needsCandidate && approval
      ? (approval.external ?? null)
      : (localCandidate?.external ?? null);
  const boxWorkSummary = staged
    ? !!staged.workSummary
    : !needsCandidate && approval
      ? !!approval.workSummary
      : !!localCandidate?.workSummary;
  const boxAgent = staged
    ? !!staged.agent
    : !needsCandidate && approval
      ? !!approval.agent
      : !!localCandidate?.agent;
  const boxSignIn = staged
    ? !!staged.signIn
    : !needsCandidate && approval
      ? !!approval.signIn
      : !!localCandidate?.signIn;
  // The approved build keeps its access while changed source waits, so its switch stays too.
  const shownSummary = versionId === "main" ? approval?.workSummary : undefined;
  // Turning it on grants access, so the switch moves only once main confirms.
  const workSummarySwitch = shownSummary
    ? {
        on: shownSummary.on,
        busy: workSummaryBusy,
        onChange: (on: boolean) => {
          setWorkSummaryBusy(true);
          void api
            .setAppWorkSummary({ workspaceId: props.workspaceId, appRoot: props.appRoot, on })
            .then(
              () =>
                setLocalReview((value) =>
                  value.status === "ready" && value.approval
                    ? { ...value, approval: { ...value.approval, workSummary: { on } } }
                    : value,
                ),
              (error) => failLocal("dohc could not change the work summary. Try again.", error),
            )
            .finally(() => alive.current && setWorkSummaryBusy(false));
        },
      }
    : null;
  const approving = busy === "approve" || candidateState === "loading";
  const canApprove =
    !!localCandidate && candidateState === "idle" && synced !== null && !busy && !responsesBusy;
  // Share links show once the server returns this app's publications. It stays hidden when the workspace is not synced,
  // the server does not publish apps here, or the sync status reports the server unreachable. Any other failure keeps
  // the label with one line and Try again, which stays while it reloads. Publishing on a link never needs approval here.
  const activeVersionId = props.version?.id ?? "main";
  const publicationAppUrl = (publication: Publication, matchVersionId?: string): string | null => {
    if (
      publication.manifestUnavailable ||
      publication.appRoot !== props.appRoot ||
      !publication.active ||
      publication.operatorTakedown ||
      !publication.linkCurrent
    )
      return null;
    const match = links.find(
      (link) =>
        link.shareId === publication.shareId &&
        link.grantId === publication.grantId &&
        (matchVersionId === undefined || (link.selector.versionId ?? "main") === matchVersionId),
    );
    const created =
      createdLink?.grantId === publication.grantId &&
      (matchVersionId === undefined || matchVersionId === "main")
        ? createdLink.url
        : null;
    return appLinkUrl(match?.url ?? created, publication.publicationId);
  };
  const showLinks =
    (props.publishOnly || !!review) &&
    synced === true &&
    !linksHidden &&
    (!publicationsLoading || linksFailed);
  // The two audiences on the first screen. A row reads this app's live publications for its audience.
  const own = publications.filter(
    (publication): publication is OwnPublication =>
      !publication.manifestUnavailable && publication.appRoot === props.appRoot,
  );
  const live = (members: boolean) =>
    own.filter(
      (publication) =>
        publication.active &&
        publication.linkCurrent &&
        !publication.operatorTakedown &&
        (publication.audience === "workspace") === members,
    );
  const onActiveShareUrlRef = useRef(props.onActiveShareUrl);
  onActiveShareUrlRef.current = props.onActiveShareUrl;
  const resolvedShareUrl =
    !loading &&
    !publicationsLoading &&
    !loadError &&
    !publicationsError &&
    !linksFailed &&
    !linksHidden
      ? (live(false)
          .map((publication) => publicationAppUrl(publication, activeVersionId))
          .find((url): url is string => url !== null) ?? null)
      : undefined;
  useEffect(() => {
    if (props.visible && resolvedShareUrl !== undefined) {
      onActiveShareUrlRef.current?.(resolvedShareUrl);
    }
  }, [props.visible, resolvedShareUrl]);
  const sourceRevision = review?.source?.sourceRevision ?? null;
  // Unknown source counts as current, so a failed check never claims changes.
  const current = (rows: OwnPublication[]) =>
    sourceRevision === null || rows.some((row) => row.sourceRevision === sourceRevision);
  const folderLabel = props.appRoot.split("/").pop() || props.appRoot;
  const newLinkNote = `dohc made a view link to ${folderLabel}. Only you have it until you copy it.`;
  // A link made for this folder alone. The quick path reuses it instead of making another.
  const folderLink =
    links
      .filter(
        (link) =>
          link.access === "view" &&
          link.selector.versionId === null &&
          link.selector.paths.length === 1 &&
          link.selector.paths[0] === props.appRoot,
      )
      .sort((a, b) => Number(!a.url) - Number(!b.url))[0] ?? null;
  // A link to the app folder alone cannot carry files outside it, so those apps choose a wider link.
  const outsideFolder = !!review?.source?.sourcePaths.some(
    (path) => !path.startsWith(`${props.appRoot}/`),
  );
  const filesCollection = !!boxCapabilities?.some(
    (capability) => capability.kind === "collection-create",
  );
  const rowBusy = !!busy || responsesBusy || candidateState === "loading";
  // The relay keeps one record per revision, so the source it once published returns through its stored review.
  const withdrawn = (members: boolean, grantId: string | null) =>
    own.find(
      (publication) =>
        !publication.active &&
        !publication.operatorTakedown &&
        publication.linkCurrent &&
        (publication.audience === "workspace") === members &&
        (members || publication.grantId === grantId) &&
        sourceRevision !== null &&
        publication.sourceRevision === sourceRevision,
    );
  const publishOnLink = (replaces: Publication[]) => {
    const old = replaces[0] ?? folderLink;
    if (!old?.shareId || !old.grantId)
      return void prepareWith(newAppLink(), `New view link to ${folderLabel}`, [], newLinkNote);
    const note =
      replaces.length > 0
        ? "People who open the link, or an app link copied before, get the new version."
        : `Uses your existing view link to ${folderLabel}. Anyone who has it can open the app.`;
    const stored = withdrawn(false, old.grantId);
    if (stored) return void reviewReactivation(stored, replaces, note);
    void prepareWith(
      { ...base, shareId: old.shareId, grantId: old.grantId },
      linkName(old.grantId),
      replaces,
      note,
    );
  };
  const reviewMovedLink = (publication: OwnPublication) => {
    if (!publication.grantId) return;
    const link = links.find((row) => row.grantId === publication.grantId);
    void prepareWith(
      { ...base, shareId: publication.shareId, grantId: publication.grantId },
      link ? linkLabel(link, links) : linkName(publication.grantId),
    );
  };
  const publishForMembers = (replaces: Publication[]) => {
    const stored = withdrawn(true, null);
    if (stored) return void reviewReactivation(stored, replaces);
    void prepareWith({ ...base, audience: "workspace" }, MEMBERS_LABEL, replaces);
  };
  useEffect(() => {
    if (membersPrepared.current || synced !== true || busy || publicationsLoading) return;
    membersPrepared.current = true;
    if (!filesCollection && live(true).length === 0) publishForMembers([]);
  });
  const manage = () => {
    setError(null);
    setNotice(null);
    setView("links");
  };
  const rowButton = (label: string, onClick: () => void = manage) => (
    <SecondaryButton size="row" disabled={rowBusy} onClick={onClick}>
      {label}
    </SecondaryButton>
  );
  const rowState = (text: string, published: boolean | null, actions: ReactNode): RowState => ({
    status: { text, published },
    actions,
  });
  const publishedActions = (
    rows: OwnPublication[],
    audience: string,
    copyUrl: string | null,
    publishChanges: (() => void) | null,
  ) => (
    <>
      {copyUrl ? (
        <CopyButton
          key={copyUrl}
          size="row"
          label="Copy app link"
          sensitive={APP_LINK_SECRET}
          disabled={rowBusy}
          getText={() => copyUrl}
        />
      ) : null}
      {current(rows)
        ? null
        : publishChanges
          ? rowButton("Publish changes", publishChanges)
          : rowButton("Choose a link")}
      <SecondaryButton
        size="row"
        disabled={rowBusy}
        aria-label={`Unpublish for ${audience}`}
        onClick={() => setPendingWithdraw(rows)}
      >
        Unpublish
      </SecondaryButton>
    </>
  );
  const publishedStatus = (rows: OwnPublication[]) =>
    current(rows)
      ? { text: "Published", published: true }
      : { text: "Changes not published", published: false };
  // A publication the operator disabled, or whose link changed, stays visible until the owner handles it.
  const stopped = (members: boolean): RowState | null => {
    const row = own.find(
      (publication) =>
        (publication.audience === "workspace") === members &&
        (publication.operatorTakedown || (publication.active && !publication.linkCurrent)),
    );
    if (!row) return null;
    const text = row.operatorTakedown ? "Disabled by server operator" : "Link changed";
    return rowState(text, false, rowButton("Manage"));
  };
  const linkRowState = (): RowState => {
    const rows = live(false);
    const grants = new Set(rows.map((row) => row.grantId));
    const link = links.find(
      (item) => item.shareId === rows[0]?.shareId && item.grantId === rows[0]?.grantId,
    );
    // The link this dialog just made is a Main view link before the list reloads with it.
    const mainView =
      createdLink?.grantId === rows[0]?.grantId ||
      (link?.access === "view" && link.selector.versionId === null);
    if (grants.size > 1 || (rows.length > 0 && !mainView))
      return { status: publishedStatus(rows), actions: rowButton("Manage") };
    if (rows.length > 0) {
      const shown = rows.find((row) => row.sourceRevision === sourceRevision) ?? rows[0]!;
      return {
        status: publishedStatus(rows),
        actions: publishedActions(
          rows,
          "anyone with the link",
          publicationAppUrl(shown),
          outsideFolder && link?.selector.paths.join() === props.appRoot
            ? null
            : () => publishOnLink(rows),
        ),
      };
    }
    const moved = publications.find(
      (row): row is OwnPublication =>
        !row.manifestUnavailable &&
        row.movedToRoot === props.appRoot &&
        row.linkCurrent &&
        !row.operatorTakedown,
    );
    if (moved)
      return rowState(
        sharingWords.appLinkPaused,
        false,
        rowButton(sharingWords.approveAppAgain, () => reviewMovedLink(moved)),
      );
    const problem = stopped(false);
    if (problem) return problem;
    if (outsideFolder)
      return rowState("Uses files outside its folder", null, rowButton("Choose a link"));
    if (loadError)
      return rowState(
        "dohc could not load your links",
        false,
        rowButton("Try again", () => setReload((value) => value + 1)),
      );
    return rowState(
      "Not published",
      null,
      <SecondaryButton size="row" disabled={rowBusy || loading} onClick={() => publishOnLink([])}>
        {folderLink ? "Publish" : "Create link"}
      </SecondaryButton>,
    );
  };
  const membersRowState = (): RowState => {
    const rows = live(true);
    if (rows.length > 0)
      return {
        status: publishedStatus(rows),
        actions: publishedActions(
          rows,
          "workspace members",
          null,
          filesCollection ? null : () => publishForMembers(rows),
        ),
      };
    const problem = stopped(true);
    if (problem) return problem;
    if (filesCollection) return rowState("Only on a link, since it saves files", null, null);
    return rowState(
      "Not published",
      null,
      rowButton("Publish", () => publishForMembers([])),
    );
  };
  const phonesRow = phones ? (
    <AudienceRow
      icon={Smartphone}
      testId="app-publish-phones"
      label="Your phones"
      {...(phones.kind === "off"
        ? rowState("Off in Settings", null, null)
        : rowState(
            phones.reason,
            false,
            rowButton("Try again", () => void retryPhones(phones.appRoot)),
          ))}
    />
  ) : null;
  const connect = props.access?.context.connect;
  const server = props.access?.server ?? null;
  const status = (
    <>
      {responsesBusy ? (
        <p role="status" className="m-0 text-[13px] text-muted">
          Updating responses. Wait before closing.
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="m-0 text-[13px] text-ink">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 text-[13px] text-danger">
          {error}
        </p>
      ) : null}
    </>
  );

  if (!props.visible) return null;

  return (
    <>
      <Overlay onClose={committing ? undefined : props.onClose}>
        <section
          role="dialog"
          aria-modal="true"
          aria-labelledby="app-publication-title"
          data-testid="app-publication-dialog"
          className="dohc-elevated flex max-h-[calc(100vh-128px)] w-[min(520px,calc(100vw-32px))] flex-col gap-6 overflow-y-auto rounded-xl border border-line bg-panel p-6 text-left"
        >
          {/* The title, then Close, then the files toggle, so Tab follows the header the way it reads. */}
          <header className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3">
            <span className="row-span-2 grid size-9 place-items-center rounded-lg bg-panel-2 text-muted">
              <AppWindow size={18} aria-hidden />
            </span>
            <h2
              ref={heading}
              tabIndex={-1}
              id="app-publication-title"
              className="m-0 truncate text-base font-semibold text-ink"
              title={title}
            >
              {title}
            </h2>
            <IconButton
              aria-label="Close"
              title="Close"
              disabled={committing}
              onClick={props.onClose}
            >
              <X size={14} aria-hidden />
            </IconButton>
            <div className="col-span-2 col-start-2 mt-1 flex min-w-0 items-center gap-3 text-[12px] text-muted empty:hidden">
              {nameWords(title) !== nameWords(folder) ? (
                <span className="min-w-0 truncate" title={props.appRoot}>
                  {folder}
                </span>
              ) : null}
              {props.version ? (
                <>
                  <span
                    data-testid="app-publication-version"
                    className="min-w-0 truncate"
                    title={props.version.name}
                  >
                    {props.version.name}
                  </span>
                  <span data-testid="app-publication-read-only" className="shrink-0">
                    Read-only preview
                  </span>
                </>
              ) : null}
              {paths ? (
                <button
                  type="button"
                  aria-expanded={filesOpen}
                  aria-controls={filesId}
                  onClick={() => setFilesOpen((value) => !value)}
                  className="inline-flex shrink-0 items-center gap-1 rounded text-muted hover:text-ink"
                >
                  {paths.length === 1 ? "1 file" : `${paths.length} files`}
                  {filesOpen ? (
                    <ChevronDown size={12} aria-hidden />
                  ) : (
                    <ChevronRight size={12} aria-hidden />
                  )}
                </button>
              ) : null}
            </div>
            {paths && filesOpen ? (
              <ul
                id={filesId}
                data-testid="app-publication-source-paths"
                className="col-span-2 col-start-2 m-0 mt-2 flex list-none flex-col gap-1 p-0 text-[12px] text-muted"
              >
                {paths.map((path) => (
                  <li key={path} className="truncate" title={path}>
                    {shown(path)}
                  </li>
                ))}
              </ul>
            ) : null}
          </header>
          {localView && staged && !props.publishOnly ? (
            <div data-testid="staged-app-review-card" className="flex flex-col gap-4">
              <StateLine icon={CircleDashed} tone="text-muted" text={stagedStateHeading(staged)}>
                <More>Approving applies these Collection rules and approves this app.</More>
              </StateLine>
              <StagedCollectionsBox collections={staged.collections} />
              {staged.likelySecrets.length > 0 ? (
                <LikelySecretsWarning secrets={staged.likelySecrets} />
              ) : null}
              <AppAccessSummary
                capabilities={staged.capabilities}
                approved={approval ? approvedCapabilities(approval) : null}
                external={staged.external ?? null}
                approvedExternal={approval?.external ?? null}
                onServer={externalRunHost}
                workSummary={!!staged.workSummary}
                approvedWorkSummary={approval ? !!approval.workSummary : null}
                workSummarySwitch={workSummarySwitch}
                agent={!!staged.agent}
                approvedAgent={approval ? !!approval.agent : null}
                signIn={!!staged.signIn}
                approvedSignIn={approval ? !!approval.signIn : null}
                failed={false}
                onRetry={() => setLocalReload((value) => value + 1)}
              />
              {staged.external?.length && cloudHost === "failed" ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-[13px] text-danger"
                >
                  <span>
                    Could not verify whether this workspace runs on this computer or your server.
                  </span>
                  <SecondaryButton
                    size="row"
                    onClick={() => setCloudHostReload((value) => value + 1)}
                  >
                    Try again
                  </SecondaryButton>
                </div>
              ) : null}
              {status}
              <div className="sticky -bottom-6 -mx-6 -mb-6 flex flex-col gap-2 border-t border-line bg-panel px-6 py-4">
                {approveFailed !== null ? (
                  <p
                    role="alert"
                    title={approveFailed}
                    className="m-0 text-right text-[13px] text-danger"
                  >
                    {approveFailed}
                  </p>
                ) : null}
                {previewFailure}
                {previewNote}
                <footer className="flex items-center gap-2">
                  <SecondaryButton
                    data-testid="staged-app-discard"
                    disabled={!!busy || responsesBusy}
                    aria-busy={busy === "withdraw"}
                    onClick={() => void discardStaged(staged)}
                  >
                    {busy === "withdraw" ? "Discarding…" : "Discard"}
                  </SecondaryButton>
                  <span className="flex-1" />
                  {staged.capabilities.length > 0 && exampleDataBox}
                  {previewButton(
                    {
                      action: "openStaged",
                      stageId: staged.stageId,
                      reviewDigest: staged.reviewDigest,
                    },
                    false,
                  )}
                  <SecondaryButton disabled={committing} onClick={props.onClose}>
                    Cancel
                  </SecondaryButton>
                  <PrimaryButton
                    data-testid="staged-app-approve"
                    aria-busy={busy === "approve"}
                    disabled={
                      !!busy ||
                      responsesBusy ||
                      (!!staged.external?.length &&
                        (cloudHost === "pending" || cloudHost === "failed"))
                    }
                    onClick={() => void approveStaged(staged)}
                  >
                    {busy === "approve" ? "Approving…" : "Approve and open"}
                  </PrimaryButton>
                </footer>
              </div>
            </div>
          ) : localView ? (
            <>
              {props.publishOnly ? (
                synced === null || (synced === true && publicationsLoading && !linksFailed) ? (
                  <PendingState label="Checking published links…" />
                ) : synced === true && listUnavailable ? (
                  <p className="m-0 text-[13px] text-muted">
                    This server does not have app publishing enabled.
                  </p>
                ) : synced === true && linksHidden ? (
                  <div
                    data-testid="app-links-offline"
                    className="flex items-center gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-[13px]"
                  >
                    <TriangleAlert size={12} aria-hidden className="shrink-0 text-warning" />
                    <p
                      className="m-0 min-w-0 flex-1 text-ink"
                      title={publicationsError ?? undefined}
                    >
                      Can’t reach this workspace’s server right now.
                    </p>
                    <SecondaryButton
                      size="row"
                      aria-busy={publicationsLoading}
                      onClick={() => {
                        if (publicationsLoading) return;
                        setPublicationsReload((value) => value + 1);
                        setReload((value) => value + 1);
                      }}
                    >
                      Try again
                    </SecondaryButton>
                  </div>
                ) : null
              ) : (
                <>
                  {!review ? (
                    <div aria-hidden className="invisible text-[13px]">
                      <p className="m-0">.</p>
                    </div>
                  ) : approval && !changed ? (
                    <StateLine
                      icon={CircleCheck}
                      tone={approval.active ? "text-success" : "text-muted"}
                      text="Approved on this device"
                    >
                      {approval.active ? null : <More>Inactive on this device</More>}
                    </StateLine>
                  ) : approval ? (
                    <StateLine
                      icon={TriangleAlert}
                      tone="text-warning"
                      text="The app's source changed since you approved it."
                    >
                      <More>Changes that need new access wait for your permission.</More>
                    </StateLine>
                  ) : (
                    <StateLine
                      icon={CircleDashed}
                      tone="text-muted"
                      text="Approve this app to run it on this device."
                    >
                      <More>
                        In a private home, saved edits can appear here automatically with the same
                        access.
                      </More>
                    </StateLine>
                  )}
                  {review?.ended.map((row) =>
                    "pendingCreates" in row ? (
                      row.pendingCreates > 0 ? (
                        <div
                          key={row.publicationId}
                          className="flex items-center gap-2 text-[12px] text-warning"
                        >
                          <p className="m-0 flex-1">{unconfirmedResponses(row.pendingCreates)}</p>
                          <SecondaryButton
                            size="row"
                            disabled={!!busy || responsesBusy}
                            onClick={() => void withdraw(row, true)}
                          >
                            Try again
                          </SecondaryButton>
                        </div>
                      ) : null
                    ) : "datasetCapability" in row || "datasetCapabilities" in row ? (
                      <p key={row.publicationId} className="m-0 text-[12px] text-warning">
                        This app's data is not active here. If you moved it to a share link, open
                        that publication.
                      </p>
                    ) : null,
                  )}
                  {needsCandidate && localCandidate?.likelySecrets.length ? (
                    <LikelySecretsWarning secrets={localCandidate.likelySecrets} />
                  ) : null}
                  <AppAccessSummary
                    capabilities={boxCapabilities}
                    approved={changed && approval ? approvedCapabilities(approval) : null}
                    external={boxExternal}
                    approvedExternal={changed && approval ? (approval.external ?? null) : null}
                    onServer={externalRunHost}
                    workSummary={boxWorkSummary}
                    approvedWorkSummary={changed && approval ? !!approval.workSummary : null}
                    workSummarySwitch={workSummarySwitch}
                    agent={boxAgent}
                    approvedAgent={changed && approval ? !!approval.agent : null}
                    signIn={boxSignIn}
                    approvedSignIn={changed && approval ? !!approval.signIn : null}
                    failed={localReview.status === "failed" || candidateState === "failed"}
                    failure={localFailure}
                    onRetry={() =>
                      candidateState === "failed"
                        ? retryPreparation()
                        : setLocalReload((value) => value + 1)
                    }
                  />
                  {!props.version && review?.history?.length ? (
                    <section aria-labelledby="app-history-title" data-testid="app-earlier-versions">
                      <h3
                        id="app-history-title"
                        className="m-0 mb-2 text-[13px] font-medium text-ink"
                      >
                        Earlier versions
                      </h3>
                      <ul className="m-0 list-none divide-y divide-line rounded-lg border border-line bg-bg p-0">
                        {review.history.map((entry) => (
                          <li
                            key={entry.publicationId}
                            data-testid={`app-earlier-version-${entry.publicationId}`}
                            className="flex items-center gap-2 px-3 py-2 text-[13px]"
                          >
                            <History size={14} aria-hidden className="shrink-0 text-muted" />
                            <div className="min-w-0 flex-1">
                              <p className="m-0 truncate tabular-nums text-ink">
                                {`Saved ${formatDayClock(entry.savedAtMs)}`}
                              </p>
                              <p
                                className="m-0 truncate font-mono text-[12px] text-muted"
                                title={entry.sourceRevision}
                              >
                                {entry.sourceRevision.slice(0, 7)}
                              </p>
                            </div>
                            <SecondaryButton
                              size="row"
                              disabled={rowBusy}
                              aria-busy={
                                busy === "prepare" && busyPublicationId === entry.publicationId
                              }
                              onClick={() => void reviewReactivation(entry)}
                            >
                              {busy === "prepare" && busyPublicationId === entry.publicationId
                                ? "Loading…"
                                : "Review"}
                            </SecondaryButton>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                </>
              )}
              {showLinks ? (
                <section aria-labelledby="app-links-title">
                  <h3 id="app-links-title" className="m-0 mb-2 text-[13px] font-medium text-ink">
                    Publish
                  </h3>
                  {linksSignedOut && connect ? (
                    <div
                      data-testid="app-links-signed-out"
                      data-reason="signed-out"
                      className="flex items-center gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-[13px]"
                    >
                      <LogIn size={12} aria-hidden className="shrink-0 text-muted" />
                      <p className="m-0 min-w-0 flex-1 truncate text-ink">
                        Not connected to{" "}
                        {server === null ? (
                          "this workspace's server"
                        ) : (
                          <span className="font-medium" title={server}>
                            {serverName(server)}
                          </span>
                        )}
                      </p>
                      {/* Connect server opens its own place, so the dialog closes first. */}
                      <SecondaryButton
                        size="compact"
                        disabled={committing}
                        onClick={() => {
                          props.onClose();
                          connect();
                        }}
                      >
                        Connect server
                      </SecondaryButton>
                    </div>
                  ) : linksFailed ? (
                    <div
                      data-testid="app-links-failed"
                      className="flex items-center gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-[13px]"
                    >
                      <TriangleAlert size={12} aria-hidden className="shrink-0 text-danger" />
                      <p
                        className="m-0 min-w-0 flex-1 text-ink"
                        title={publicationsError ?? undefined}
                      >
                        The server did not return this app's links.
                      </p>
                      <SecondaryButton
                        size="row"
                        aria-busy={publicationsLoading}
                        onClick={() => {
                          if (publicationsLoading) return;
                          setPublicationsReload((value) => value + 1);
                          setReload((value) => value + 1);
                        }}
                      >
                        Try again
                      </SecondaryButton>
                    </div>
                  ) : (
                    <ul
                      data-testid="app-publish-rows"
                      className="m-0 list-none divide-y divide-line rounded-lg border border-line bg-bg p-0"
                    >
                      {props.version ? null : (
                        <>
                          <AudienceRow
                            icon={LinkIcon}
                            testId="app-publish-link"
                            label="Anyone with the link"
                            {...linkRowState()}
                          />
                          <AudienceRow
                            icon={Users}
                            testId="app-publish-members"
                            label={MEMBERS_LABEL}
                            {...membersRowState()}
                          />
                          {phonesRow}
                        </>
                      )}
                      <li className="flex items-center justify-end px-1.5 py-1">
                        <GhostButton disabled={rowBusy} onClick={manage}>
                          Manage publications
                        </GhostButton>
                      </li>
                    </ul>
                  )}
                  {phonesRow && ((linksSignedOut && connect) || linksFailed) ? (
                    <ul className="m-0 mt-2 list-none rounded-lg border border-line bg-bg p-0">
                      {phonesRow}
                    </ul>
                  ) : null}
                </section>
              ) : null}
              {busy === "prepare" ? (
                <p role="status" className="m-0 text-[13px] text-muted">
                  Preparing app…
                </p>
              ) : (props.publishOnly || review) && synced === false && !props.version ? (
                <p data-testid="app-publish-unsynced" className="m-0 text-[12px] text-muted">
                  Sync this workspace to publish it.
                </p>
              ) : null}
              {status}
              {props.publishOnly ? (
                <footer className="flex justify-end gap-2">
                  <PrimaryButton disabled={committing} onClick={props.onClose}>
                    Done
                  </PrimaryButton>
                </footer>
              ) : (
                /* A failed action shows right above the button that retries it, so the two stay one part. */
                <div className="flex flex-col gap-2">
                  {approveFailed !== null ? (
                    <p
                      role="alert"
                      title={approveFailed}
                      className="m-0 text-right text-[13px] text-danger"
                    >
                      dohc could not approve this app. Try again.
                    </p>
                  ) : null}
                  {openFailed !== null && approval?.active && !changed ? (
                    <p
                      role="alert"
                      title={openFailed}
                      className="m-0 text-right text-[13px] text-danger"
                    >
                      dohc could not open this app in your browser. Try again.
                    </p>
                  ) : null}
                  {previewFailure}
                  {previewNote}
                  <footer className="flex items-center gap-2">
                    {approval ? (
                      <SecondaryButton
                        disabled={!!busy || responsesBusy}
                        aria-busy={
                          busy === "withdraw" && busyPublicationId === approval.publicationId
                        }
                        onClick={() => void withdraw(approval, true)}
                      >
                        Remove approval
                      </SecondaryButton>
                    ) : null}
                    <span className="flex-1" />
                    {approval && !changed ? (
                      <>
                        {/* An inactive approval can only fail to open, and the state line already says it is inactive. */}
                        {approval.active ? (
                          <SecondaryButton
                            disabled={!!busy || responsesBusy}
                            aria-busy={busy === "open"}
                            onClick={() => void openInBrowser(approval.publicationId)}
                          >
                            Open in browser
                          </SecondaryButton>
                        ) : null}
                        <PrimaryButton disabled={committing} onClick={props.onClose}>
                          Done
                        </PrimaryButton>
                      </>
                    ) : (
                      <>
                        {!!localCandidate?.capabilities.length && exampleDataBox}
                        {previewButton(
                          localCandidate && {
                            action: "openLocal",
                            approvalId: localCandidate.approvalId,
                            candidateDigest: localCandidate.candidateDigest,
                          },
                          candidateState !== "idle",
                        )}
                        <SecondaryButton disabled={committing} onClick={props.onClose}>
                          Cancel
                        </SecondaryButton>
                        <PrimaryButton
                          data-testid="app-publication-approve"
                          aria-busy={localReview.status === "loading" || approving}
                          disabled={!review || !canApprove}
                          onClick={() => void approveLocal()}
                        >
                          {approval ? "Approve changes" : "Approve and open"}
                        </PrimaryButton>
                      </>
                    )}
                  </footer>
                </div>
              )}
            </>
          ) : prepared?.local ? (
            <>
              {status}
              <div className="flex flex-col gap-1">
                <h3
                  ref={reviewHeading}
                  tabIndex={-1}
                  className="m-0 text-[13px] font-medium text-ink"
                >
                  Restore earlier version
                </h3>
                <p className="m-0 text-[13px] text-muted">
                  Restores this previously approved version on this device. Files in your workspace
                  folder do not change.
                </p>
              </div>
              <AppAccessSummary
                capabilities={prepared.capabilities}
                approved={approval ? approvedCapabilities(approval) : null}
                external={prepared.external ?? null}
                approvedExternal={approval?.external ?? null}
                onServer={externalRunHost}
                workSummary={!!prepared.workSummary}
                approvedWorkSummary={approval ? !!approval.workSummary : null}
                agent={!!prepared.agent}
                approvedAgent={approval ? !!approval.agent : null}
                signIn={!!prepared.signIn}
                approvedSignIn={approval ? !!approval.signIn : null}
                failed={false}
                onRetry={() => undefined}
              />
              <details className="text-[12px] text-muted">
                <summary className="cursor-pointer">
                  {prepared.sourcePaths.length === 1
                    ? "1 file"
                    : `${prepared.sourcePaths.length} files`}{" "}
                  <span className="font-mono">{prepared.sourceRevision.slice(0, 7)}</span>
                </summary>
                <ul
                  data-testid="app-publication-source-paths"
                  className="mb-0 mt-2 max-h-40 list-none overflow-y-auto rounded-md border border-line bg-bg p-2 text-[12px] text-muted"
                >
                  {prepared.sourcePaths.map((path) => (
                    <li key={path} className="break-all">
                      {shown(path)}
                    </li>
                  ))}
                </ul>
              </details>
              <footer className="flex justify-end gap-2">
                <SecondaryButton disabled={!!busy || responsesBusy} onClick={back}>
                  Back
                </SecondaryButton>
                <PrimaryButton
                  data-testid="app-publication-approve"
                  disabled={!!busy || responsesBusy}
                  onClick={() => void approve()}
                >
                  {busy === "approve"
                    ? "Restoring…"
                    : props.localApproval === "browser"
                      ? "Restore and open"
                      : "Restore version"}
                </PrimaryButton>
              </footer>
            </>
          ) : prepared ? (
            <>
              {status}
              <h3
                ref={reviewHeading}
                tabIndex={-1}
                className="m-0 text-[13px] font-medium text-ink"
              >
                {reactivating
                  ? "Republish this revision"
                  : preparedForMembers
                    ? "Publish for workspace members"
                    : "Publish for anyone with the link"}
              </h3>
              <p className="m-0 text-[13px] text-ink">
                {reactivating
                  ? "Republish this stored revision. It does not include later source edits."
                  : "Publishes the app as it is now. Later edits wait until you publish changes."}
              </p>
              <div className="text-[12px] text-muted">
                <span className="font-medium text-ink">
                  {preparedForMembers ? "Who can open it" : "Link"}
                </span>
                <p className="m-0 break-words">
                  {(() => {
                    const liveLink =
                      !preparedForMembers && preparedGrantId
                        ? links.find((item) => item.grantId === preparedGrantId)
                        : undefined;
                    return liveLink ? linkLabel(liveLink, links) : preparedLink;
                  })()}
                </p>
                {preparedNote ? (
                  <p data-testid="app-publication-link-note" className="m-0 mt-1 text-ink">
                    {preparedNote}
                  </p>
                ) : null}
              </div>
              {prepared.likelySecrets.length > 0 ? (
                <LikelySecretsWarning secrets={prepared.likelySecrets} />
              ) : null}
              <details className="text-[12px] text-muted">
                <summary className="cursor-pointer">
                  {prepared.sourcePaths.length === 1
                    ? "1 file included"
                    : `${prepared.sourcePaths.length} files included`}
                </summary>
                <ul
                  data-testid="app-publication-source-paths"
                  className="mb-0 mt-2 max-h-40 list-none overflow-y-auto rounded-md border border-line bg-bg p-2 text-[12px] text-muted"
                >
                  {prepared.sourcePaths.map((path) => (
                    <li key={path} className="break-all">
                      {path}
                    </li>
                  ))}
                </ul>
              </details>
              <div className="flex flex-col gap-3 text-[13px] text-muted">
                <h3 className="m-0 text-[13px] font-medium text-ink">Workspace data access</h3>
                {prepared.capabilities.length === 0 ? (
                  <p className="m-0 rounded-lg border border-line bg-bg px-3 py-2 text-[13px] text-muted">
                    No workspace data
                  </p>
                ) : (
                  prepared.capabilities.map((capability) =>
                    capability.kind === "dataset" ? (
                      <DatasetPermissionCard
                        reportError={reportError}
                        workspaceId={props.workspaceId}
                        key={collectionKey(prepared.approvalId, capability.datasetId)}
                        capability={capability}
                        onOpenCollection={openCollection}
                        openCollectionDisabled={committing}
                        {...(reactivating || preparedForMembers ? {} : { linkReadChoice })}
                      />
                    ) : (
                      <CollectionPermissionCard
                        key={capability.collectionPath}
                        capability={capability}
                      />
                    ),
                  )
                )}
                {prepared.external ? <ExternalCallsCard operations={prepared.external} /> : null}
                {prepared.signIn ? (
                  <div className="rounded-lg border border-line bg-bg py-3">
                    <SignInRow />
                  </div>
                ) : null}
                <ExternalNetworkCard
                  sharedCollectionFiles={prepared.capabilities.some(
                    (capability) => capability.kind === "collection-create",
                  )}
                />
              </div>
              <details className="text-[12px] text-muted">
                <summary className="cursor-pointer">Publication revision</summary>
                <dl className="space-y-2 font-mono">
                  <div>
                    <dt>Version</dt>
                    <dd className="m-0 break-all">{prepared.versionId}</dd>
                  </div>
                  <div>
                    <dt>Source</dt>
                    <dd className="m-0 break-all">{prepared.sourceRevision}</dd>
                  </div>
                  <div>
                    <dt>Publication</dt>
                    <dd data-testid="app-publication-digest" className="m-0 break-all">
                      {prepared.candidateDigest}
                    </dd>
                  </div>
                </dl>
              </details>
              {(() => {
                const liveLink =
                  !preparedForMembers && preparedGrantId
                    ? links.find((item) => item.grantId === preparedGrantId)
                    : undefined;
                const accessChanged =
                  !!liveLink && !!preparedLinkAccess && liveLink.access !== preparedLinkAccess;
                const filesForMembers =
                  preparedForMembers &&
                  prepared.capabilities.some(
                    (capability) => capability.kind === "collection-create",
                  );
                return (
                  <>
                    {filesForMembers ? (
                      <p role="alert" className="m-0 text-[13px] text-warning">
                        Apps that save files to a Collection can only be published on a share link,
                        not for workspace members.
                      </p>
                    ) : null}
                    {accessChanged ? (
                      <p role="alert" className="m-0 text-[13px] text-warning">
                        This link’s access changed to {liveLink.access}. Go back and choose a link
                        again before publishing.
                      </p>
                    ) : null}
                    <footer className="flex justify-end gap-2">
                      <SecondaryButton disabled={!!busy || responsesBusy} onClick={back}>
                        Back
                      </SecondaryButton>
                      <PrimaryButton
                        data-testid="app-publication-approve"
                        disabled={!!busy || responsesBusy || filesForMembers || accessChanged}
                        onClick={() => void approve()}
                      >
                        {busy === "approve"
                          ? "Publishing…"
                          : reactivating
                            ? "Republish this revision"
                            : "Publish"}
                      </PrimaryButton>
                    </footer>
                  </>
                );
              })()}
            </>
          ) : (
            <>
              {status}
              {synced === false ? null : (
                <div className="border-b border-line pb-4">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="m-0 text-[13px] font-medium text-ink">Publications</h3>
                    <SecondaryButton
                      disabled={publicationsLoading || !!busy || responsesBusy}
                      onClick={() => setPublicationsReload((value) => value + 1)}
                    >
                      Reload publications
                    </SecondaryButton>
                  </div>
                  {publicationsLoading || synced === null ? (
                    <PendingState label="Loading publications…" className="mt-3" />
                  ) : publicationsError ? (
                    <p role="alert" className="mb-0 text-[13px] text-danger">
                      {publicationsError}
                    </p>
                  ) : publications.length === 0 ? (
                    <p className="mb-0 text-[12px] text-muted">No publications.</p>
                  ) : (
                    <ul className="m-0 mt-3 list-none space-y-3 p-0">
                      {publications.map((publication) => {
                        const directAppUrl = publicationAppUrl(publication);
                        const audience = publication.grantId
                          ? linkName(publication.grantId)
                          : MEMBERS_LABEL;
                        return (
                          <li
                            key={publication.publicationId}
                            className="flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0 text-[12px] text-muted">
                              <p className="m-0 break-words">
                                {audience} ·{" "}
                                {publication.operatorTakedown
                                  ? "Disabled by server operator"
                                  : !publication.linkCurrent
                                    ? "Link changed"
                                    : publication.active
                                      ? "Published"
                                      : !publication.manifestUnavailable && publication.movedToRoot
                                        ? sharingWords.appLinkPaused
                                        : !publication.manifestUnavailable &&
                                            publication.successorPublicationId
                                          ? "Replaced by a newer version"
                                          : "Unpublished"}
                              </p>
                              {publication.operatorTakedown ? (
                                <>
                                  <p className="m-0 break-words whitespace-pre-wrap text-warning">
                                    {publication.operatorTakedown.reason}
                                  </p>
                                  <p className="m-0">
                                    Contact the server operator about this publication.
                                  </p>
                                </>
                              ) : null}
                              {!publication.operatorTakedown && !publication.linkCurrent ? (
                                <p className="m-0 text-warning">
                                  This publication is unavailable. Choose a current link below and
                                  review the app again.
                                </p>
                              ) : null}
                              {publication.manifestUnavailable ? (
                                <>
                                  <p className="m-0 text-warning">
                                    Source details unavailable. This publication may belong to
                                    another app.
                                  </p>
                                  <p className="m-0 break-all font-mono">
                                    {publication.publicationId}
                                  </p>
                                </>
                              ) : (
                                <p className="m-0 flex min-w-0 gap-2">
                                  <span className="shrink-0 tabular-nums">
                                    {publication.createdAtMs
                                      ? `Published ${formatDayClock(publication.createdAtMs)}`
                                      : "Source"}
                                  </span>
                                  <span
                                    className="truncate font-mono"
                                    title={publication.sourceRevision}
                                  >
                                    {publication.sourceRevision.slice(0, 12)}
                                  </span>
                                </p>
                              )}
                              {publication.collectionCapability === "unavailable" ? (
                                <p className="mb-0 mt-1 text-warning">
                                  Collection access details unavailable. You can still revoke
                                  access.
                                </p>
                              ) : publication.collectionCapability ? (
                                <details className="mt-1">
                                  <summary className="cursor-pointer">
                                    Approved Collection access
                                  </summary>
                                  <div className="mt-2">
                                    <CollectionPermissionCard
                                      capability={publication.collectionCapability}
                                      compact
                                    />
                                  </div>
                                </details>
                              ) : publication.datasetCapabilities.length ? null : (
                                <p className="mb-0 mt-1">No Collection access</p>
                              )}
                              {publication.datasetCapabilities === "unavailable" ? (
                                <p className="mb-0 mt-1 text-warning">
                                  Collection access details unavailable.
                                </p>
                              ) : (
                                publication.datasetCapabilities.map((capability) => {
                                  const detailKey = collectionKey(
                                    publication.publicationId,
                                    capability.datasetId,
                                  );
                                  return (
                                    <PublishedDatasetDetails
                                      key={capability.datasetId}
                                      reportError={reportError}
                                      workspaceId={props.workspaceId}
                                      capability={capability}
                                      open={openDatasetDetails.has(detailKey)}
                                      onOpenChange={(nextOpen) =>
                                        setOpenDatasetDetails((current) => {
                                          if (current.has(detailKey) === nextOpen) return current;
                                          const next = new Set(current);
                                          if (nextOpen) next.add(detailKey);
                                          else next.delete(detailKey);
                                          return next;
                                        })
                                      }
                                      onOpenCollection={openCollection}
                                      openCollectionDisabled={committing}
                                    />
                                  );
                                })
                              )}
                            </div>
                            <div className="flex shrink-0 flex-col items-end gap-2">
                              {directAppUrl ? (
                                <CopyButton
                                  key={directAppUrl}
                                  size="row"
                                  label="Copy app link"
                                  sensitive={APP_LINK_SECRET}
                                  disabled={!!busy || responsesBusy}
                                  getText={() => directAppUrl}
                                />
                              ) : null}
                              {publication.collectionCapability ? (
                                <SecondaryButton
                                  disabled={!!busy || responsesBusy}
                                  aria-label={`Revoke Collection access for ${audience}`}
                                  onClick={() => setPendingRevoke(publication)}
                                >
                                  {busy === "revokeCollection" &&
                                  busyPublicationId === publication.publicationId
                                    ? "Revoking…"
                                    : "Revoke Collection access"}
                                </SecondaryButton>
                              ) : null}
                              {publication.active ? (
                                <SecondaryButton
                                  disabled={!!busy || responsesBusy}
                                  aria-label={`Unpublish for ${audience}`}
                                  onClick={() => setPendingWithdraw([publication])}
                                >
                                  {busy === "withdraw" &&
                                  busyPublicationId === publication.publicationId
                                    ? "Unpublishing…"
                                    : "Unpublish"}
                                </SecondaryButton>
                              ) : publication.operatorTakedown ||
                                !publication.linkCurrent ? null : publication.manifestUnavailable ? (
                                <span className="text-[12px] text-muted">Source unavailable</span>
                              ) : publication.movedToRoot ? (
                                rowButton(sharingWords.approveAppAgain, () =>
                                  reviewMovedLink(publication),
                                )
                              ) : (
                                <SecondaryButton
                                  disabled={!!busy || responsesBusy}
                                  onClick={() => void reviewReactivation(publication)}
                                >
                                  {busy === "prepare" &&
                                  busyPublicationId === publication.publicationId
                                    ? "Loading revision…"
                                    : "Review and republish"}
                                </SecondaryButton>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
              {[
                ...new Set(
                  publications
                    .filter(
                      (publication) =>
                        !publication.manifestUnavailable &&
                        publication.collectionCapability &&
                        publication.appRoot === props.appRoot,
                    )
                    .flatMap((publication) => publication.grantId ?? []),
                ),
              ].map((grantId) => (
                <div key={grantId}>
                  <p className="mb-2 mt-0 break-words text-[12px] text-muted">
                    {linkName(grantId)}
                  </p>
                  <OwnerAppResponses
                    workspaceId={props.workspaceId}
                    grantId={grantId}
                    disabled={publicationsLoading || !!busy}
                    onBusyChange={responseBusyChanged}
                  />
                </div>
              ))}
              <div>
                <h3 className="m-0 text-[13px] font-medium text-ink">Publish this app</h3>
                {synced === false ? (
                  <p className="mb-0 mt-1 text-[12px] text-muted">
                    Sync this workspace to publish this app. Opening on this device does not need
                    sync.
                  </p>
                ) : null}
              </div>
              {synced === false ? null : (
                <>
                  <label className="text-[13px] text-ink">
                    Who can open it
                    <select
                      aria-label="Publication share link"
                      disabled={loading || !!busy || responsesBusy}
                      value={selected}
                      onChange={(event) => {
                        hasChosenLinkRef.current = true;
                        setSelected(event.target.value);
                      }}
                      className="mt-2 w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] text-ink focus:border-ink"
                    >
                      <option value={MEMBERS}>{MEMBERS_LABEL}</option>
                      {links.map((link) => (
                        <option key={link.grantId} value={link.grantId}>
                          {linkLabel(link, links)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {loading || synced === null ? (
                    <PendingState label="Loading links…" />
                  ) : loadError ? (
                    <div>
                      <p role="alert" className="text-[13px] text-danger">
                        {loadError}
                      </p>
                      <SecondaryButton onClick={() => setReload((value) => value + 1)}>
                        Reload links
                      </SecondaryButton>
                    </div>
                  ) : links.length === 0 ? (
                    <p className="m-0 text-[13px] text-muted">
                      No active links include this app's source folder.
                    </p>
                  ) : null}
                </>
              )}
              {synced === false || props.version || folderLink || outsideFolder ? null : (
                <div className="flex items-center justify-between gap-3">
                  <p className="m-0 text-[12px] text-muted">
                    Make a view link to {folderLabel} and review the app on it.
                  </p>
                  <SecondaryButton
                    disabled={!!busy || responsesBusy || loading || !!loadError}
                    onClick={() =>
                      void prepareWith(
                        newAppLink(),
                        `New view link to ${folderLabel}`,
                        [],
                        newLinkNote,
                      )
                    }
                  >
                    Create view link
                  </SecondaryButton>
                </div>
              )}
              <footer className="flex justify-end gap-2">
                {props.localApproval ? (
                  <SecondaryButton
                    disabled={committing}
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setView("local");
                    }}
                  >
                    Back
                  </SecondaryButton>
                ) : (
                  <SecondaryButton disabled={committing} onClick={props.onClose}>
                    Cancel
                  </SecondaryButton>
                )}
                {synced === false ? null : (
                  <PrimaryButton
                    disabled={
                      !!busy ||
                      responsesBusy ||
                      (selected !== MEMBERS && (!selectedLink || loading || !!loadError))
                    }
                    onClick={() => void prepare()}
                  >
                    {busy === "prepare" && !busyPublicationId ? "Preparing app…" : "Prepare app"}
                  </PrimaryButton>
                )}
              </footer>
            </>
          )}
        </section>
      </Overlay>
      {pendingRevoke ? (
        <ConfirmDialog
          intent="danger"
          icon={Unlink}
          testId="app-collection-revoke-confirm"
          cancelTestId="app-collection-revoke-cancel"
          confirmTestId="app-collection-revoke-action"
          title="Revoke Collection access?"
          confirmLabel="Revoke access"
          onCancel={closeRevocation}
          onConfirm={() => {
            const value = pendingRevoke;
            closeRevocation();
            void revokeCollection(value);
          }}
        >
          <p>
            The app stays published, but it can no longer read the Collection or accept responses
            through dohc. Saved responses stay in your workspace, and copies already received cannot
            be removed.
          </p>
          {pendingRevoke.manifestUnavailable ? (
            <p className="text-warning">
              Source details are unavailable. This publication may belong to another app.
            </p>
          ) : null}
          <p className="break-all font-mono text-[12px]">{pendingRevoke.publicationId}</p>
        </ConfirmDialog>
      ) : null}
      {pendingWithdraw && firstWithdraw ? (
        <ConfirmDialog
          intent="danger"
          icon={EyeOff}
          testId="app-publication-withdraw-confirm"
          cancelTestId="app-publication-withdraw-cancel"
          confirmTestId="app-publication-withdraw-confirm-action"
          title="Unpublish this app?"
          confirmLabel="Unpublish app"
          onCancel={closeWithdrawal}
          onConfirm={() => {
            const value = pendingWithdraw;
            closeWithdrawal();
            void (async () => {
              for (const publication of value) if (!(await withdraw(publication))) break;
            })();
          }}
        >
          <p>This stops new access through dohc. It cannot remove copies sent elsewhere.</p>
          <p>
            {!firstWithdraw.linkCurrent
              ? "This publication belongs to a changed link. Choose a current link to publish the app again."
              : firstWithdraw.manifestUnavailable
                ? "Source details are unavailable. This publication may belong to another app and cannot be republished."
                : "You can review this stored revision and publish it again."}
          </p>
          <p
            className={`break-all text-[12px] ${firstWithdraw.manifestUnavailable ? "font-mono" : ""}`}
          >
            {firstWithdraw.manifestUnavailable
              ? firstWithdraw.publicationId
              : firstWithdraw.appRoot}
          </p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
