import { errorMessage } from "./workspaceError";
import { z } from "zod";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { isAppFolder, isSharedWithMePath, SITE_DISCOVERY_FILE_NAMES } from "@dohc/workspace-core";
import type { createOwnerAppPublicationHandler } from "../ipc/ownerAppPublicationIpc";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { CloudSyncSnapshot } from "./relaySyncEngine";
import { prepareOwnerAppPublication, readLocalAppSource } from "./ownerAppPublication";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { addedAppAccess } from "@dohc/security-contract/app-access";
import { stripAppGrants } from "@dohc/security-contract/app-grants";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import { asksFor, keptRule, unreadRules, type KeptRules } from "./appApproval";
import { resolveDatasetReferences } from "./datasetAddress";
import { validateUserWritePath } from "@dohc/workspace-core";

const SIGNALS = new Set(SITE_DISCOVERY_FILE_NAMES);

export function sendableRoots(paths: readonly string[]): string[] {
  const folders = new Map<string, Set<string>>();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    if (slash < 0 || !SIGNALS.has(path.slice(slash + 1))) continue;
    const root = path.slice(0, slash);
    folders.set(root, (folders.get(root) ?? new Set<string>()).add(path.slice(slash + 1)));
  }
  return [...folders].flatMap(([root, names]) =>
    !isSharedWithMePath(root) &&
    !root.split("/").some((part) => part.startsWith(".") || part === "node_modules") &&
    isAppFolder(root, names)
      ? [root]
      : [],
  );
}

export const atSyncedHead = (
  snapshot: CloudSyncSnapshot | null,
  status: { syncPause?: unknown; state: string },
) =>
  !!snapshot &&
  !snapshot.authExpired &&
  !snapshot.updateRequired &&
  !snapshot.syncFailure &&
  snapshot.pendingChangeCount === 0 &&
  snapshot.lastSyncedAtMs !== null &&
  !status.syncPause &&
  status.state !== "not-connected" &&
  status.state !== "account-unconfirmed";

const OwnerPage = z.object({
  publications: z.array(
    z.object({
      publicationId: z.string(),
      authorityRevision: z.number().int(),
      active: z.boolean(),
      appRoot: z.string().optional(),
      sourceRevision: z.string().optional(),
      ownerState: z.enum(["pending", "current"]).optional(),
      needsRefresh: z.boolean().optional(),
      datasetCapabilities: z
        .union([
          z.array(z.object({ datasetId: z.string(), revision: z.number().int() })),
          z.literal("unavailable"),
        ])
        .optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
type OwnerRow = z.infer<typeof OwnerPage>["publications"][number];
type Version = Pick<OwnerRow, "publicationId" | "authorityRevision" | "ownerState">;
type Versions = { current?: OwnerRow; pending?: OwnerRow };
type Seen = { publicationId: string; ownerState: "pending" | "current" } | null;
type Failure = {
  revision: string | null;
  epoch?: number;
  needsRefresh?: boolean;
  staleAttempts?: number;
  failedAtMs?: number;
  /** The approval the app was compared with, so a new one is tried at once. */
  approvalId?: string;
  /** Neither allowed on this computer nor on the phone. The app waits, and nothing went wrong. */
  unapproved?: true;
  reason: string;
  seen?: Seen;
};
type Unsent = { appRoot: string; newest: Seen };
type Watch = {
  timer?: ReturnType<typeof setTimeout>;
  pass?: AbortController;
  queued?: boolean;
  pulled?: boolean;
  parked?: boolean;
  rescheduled?: boolean;
  clearing?: boolean;
  reporting?: boolean;
  hasPublished?: boolean;
  checkedAtMs?: number;
  skippedKey?: string;
  forgotten: number;
  datasetEpoch: number;
  roots: string[];
  inputs: Set<string>;
  failures: Map<string, Failure>;
  unsent?: Unsent[];
  reported?: { key: string; atMs: number } | "unsupported";
};
const UNAPPROVED = "Allow it here first, and dohc sends it to your phone.";
const STOPPED =
  "This version isn't approved on this computer, so your phone keeps the version it has. Approve it in App access to send it.";
const UNREVIEWED =
  "Someone else can edit this app. Open it here and allow it, and dohc sends it to your phone.";
const REPORT_REFRESH_MS = 24 * 60 * 60_000;
const STALE_CHECK_MS = 5 * 60_000;
const STALE_RETRY_LIMIT = 3;
const REPORT_MAX_APPS = 50;
const REPORT_MAX_BYTES = 200_000;
const newest = (versions: Versions | undefined) => versions?.pending ?? versions?.current;
const seenOf = (version: Version | null | undefined): Seen =>
  version
    ? { publicationId: version.publicationId, ownerState: version.ownerState ?? "current" }
    : null;
/** The comparison with the approval couldn't run, which says nothing about the app. The next pass tries again. */
class RulesUnreadError extends Error {}
/**
 * Whether the owner approved the app for another list, or newer rules of one, than the phone's version has. A list
 * the app's source no longer `named` counts for nothing, as this computer can't send the app on it.
 */
const approvedNewerRules = (
  approved: AppPublicationCandidate,
  { datasetCapabilities }: OwnerRow,
  named: readonly (string | undefined)[],
) =>
  Array.isArray(datasetCapabilities) &&
  approved.capabilities.some(
    (cap) =>
      cap.kind === "dataset" &&
      named.includes(cap.datasetId) &&
      !datasetCapabilities.some(
        (sent) => sent.datasetId === cap.datasetId && sent.revision >= cap.revision,
      ),
  );
const reportable = (appRoot: string) => {
  const path = validateUserWritePath(appRoot);
  return (
    appRoot.length <= 4096 &&
    path.ok &&
    path.normalized === appRoot &&
    classifyEngineFilePath(appRoot).kind === "tracked"
  );
};
function unsentApps(failures: ReadonlyMap<string, Failure>): Unsent[] {
  const apps: Unsent[] = [];
  let bytes = 0;
  for (const appRoot of [...failures.keys()].filter(reportable).sort()) {
    const app: Unsent = { appRoot, newest: failures.get(appRoot)!.seen ?? null };
    bytes += Buffer.byteLength(JSON.stringify(app)) + 1;
    if (apps.length === REPORT_MAX_APPS || bytes > REPORT_MAX_BYTES) break;
    apps.push(app);
  }
  return apps;
}

type Publishing = Required<
  Pick<
    Parameters<typeof createOwnerAppPublicationHandler>[0],
    | "withAdapter"
    | "compile"
    | "resolveDatasetRevision"
    | "relayJson"
    | "relayJsonOrUnavailable"
    | "upload"
  >
>;

export interface PhoneAppApproval {
  publicationId: string;
  candidate: AppPublicationCandidate;
}

export interface PhoneAppSenderDependencies<
  Workspace extends { workspaceId: string },
> extends Publishing {
  /** Runs `work` while the workspace can send to phones, or with `clearing`, whatever the setting says. */
  open(
    workspaceId: string,
    work: (
      workspace: Workspace,
      signal: AbortSignal,
      credentials: CloudCredentials,
    ) => Promise<void>,
    clearing?: boolean,
  ): Promise<void>;
  installId: string;
  admitted(workspace: Workspace, credentials: CloudCredentials): Promise<boolean>;
  /**
   * The app's active approval on this computer, for Main. The phone opens an app its owner sends without a review,
   * so an app reaches it only with one, and only within it.
   */
  approval(workspace: Workspace, appRoot: string): Promise<PhoneAppApproval | null>;
  /** Whether nobody else could have written this source. Otherwise only the exact approved source is sent. */
  soleAuthor(
    workspace: Workspace,
    app: { appRoot: string; sourcePaths: readonly string[] },
  ): Promise<boolean>;
  /** Which lists changed rules without giving the app more reach, as `checkKeptRules` answers. */
  keptRules(
    workspace: Workspace,
    held: AppPublicationCandidate,
    next: AppPublicationCandidate,
    signal: AbortSignal,
  ): Promise<KeptRules>;
  sync(workspace: Workspace): Promise<boolean>;
  synced(workspace: Workspace): boolean;
  changed(workspaceId: string): void;
  delayMs?: number;
  timeoutMs?: number;
}

export function createPhoneAppSender<Workspace extends { workspaceId: string }>(
  deps: PhoneAppSenderDependencies<Workspace>,
) {
  const watches = new Map<string, Watch>();
  let sending = true;
  let running = Promise.resolve();
  const watch = (workspaceId: string) => {
    let entry = watches.get(workspaceId);
    if (!entry)
      watches.set(
        workspaceId,
        (entry = {
          roots: [],
          inputs: new Set(),
          failures: new Map(),
          forgotten: 0,
          datasetEpoch: 0,
        }),
      );
    return entry;
  };
  const settle = (workspaceId: string, appRoot: string, failure: Failure | null) => {
    const failures = watches.get(workspaceId)?.failures;
    if (!failures) return;
    const changed = failures.get(appRoot)?.reason !== failure?.reason;
    if (failure) failures.set(appRoot, failure);
    else failures.delete(appRoot);
    if (changed) deps.changed(workspaceId);
  };
  const forget = (workspaceId: string, entry: Watch) => {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.pass?.abort();
    const filed = entry.failures.size > 0;
    entry.failures.clear();
    entry.unsent = undefined;
    entry.reported = undefined;
    entry.clearing = false;
    entry.hasPublished = false;
    entry.checkedAtMs = undefined;
    entry.skippedKey = undefined;
    entry.forgotten++;
    if (filed) deps.changed(workspaceId);
  };
  const staleCheckDue = (entry: Watch) =>
    !!entry.hasPublished &&
    (entry.checkedAtMs === undefined || Date.now() - entry.checkedAtMs >= STALE_CHECK_MS);
  const reportDue = (entry: Watch) =>
    !!entry.unsent &&
    entry.reported !== "unsupported" &&
    (entry.reported?.key !== JSON.stringify(entry.unsent) ||
      (entry.unsent.length > 0 && Date.now() - entry.reported.atMs >= REPORT_REFRESH_MS));
  const report = async (
    workspaceId: string,
    entry: Watch,
    credentials: CloudCredentials,
    signal: AbortSignal,
  ) => {
    const apps = entry.unsent;
    if (!apps || !reportDue(entry)) return;
    entry.reported = undefined;
    const { clearing, forgotten } = entry;
    const answer = await deps
      .relayJsonOrUnavailable(
        credentials,
        `/sync/${encodeURIComponent(workspaceId)}/app-publications/unsent`,
        {
          method: "POST",
          signal: AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs ?? 120_000)]),
          body: JSON.stringify({ installId: deps.installId, apps }),
        },
      )
      .catch(() => null);
    signal.throwIfAborted();
    if (entry.forgotten !== forgotten) return;
    const key = JSON.stringify(apps);
    const skipped = answer?.kind === "success" && !!(answer.body as { skipped?: unknown }).skipped;
    if (answer?.kind === "unavailable") entry.reported = "unsupported";
    else if (skipped && entry.skippedKey !== key) {
      entry.skippedKey = key;
      later(workspaceId);
    } else if (answer) {
      entry.reported = { key, atMs: Date.now() };
      if (!skipped) entry.skippedKey = undefined;
    }
    if (answer && clearing) entry.clearing = false;
  };
  const reportOnly = (workspaceId: string) => {
    const entry = watch(workspaceId);
    if (entry.reporting) return;
    entry.reporting = true;
    running = running.then(() => {
      entry.reporting = false;
      return deps
        .open(
          workspaceId,
          (_workspace, signal, credentials) => report(workspaceId, entry, credentials, signal),
          entry.clearing,
        )
        .catch(() => undefined);
    });
  };
  const later = (workspaceId: string) => {
    if (!sending) return;
    const entry = watch(workspaceId);
    entry.rescheduled = true;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void run(workspaceId);
    }, deps.delayMs ?? 10_000);
    entry.timer.unref();
  };
  const run = (workspaceId: string): Promise<void> => {
    const entry = watch(workspaceId);
    if (entry.queued) return running;
    entry.queued = true;
    running = running.then(async () => {
      entry.queued = false;
      const controller = (entry.pass = new AbortController());
      try {
        await deps.open(workspaceId, (workspace, signal, credentials) =>
          pass(workspace, AbortSignal.any([signal, controller.signal]), credentials, entry),
        );
        settle(workspaceId, "", null);
      } catch (error) {
        if (!controller.signal.aborted && !(error instanceof Error && error.name === "AbortError"))
          settle(workspaceId, "", { revision: null, reason: errorMessage(error) });
      } finally {
        if (entry.pass === controller) entry.pass = undefined;
      }
    });
    return running;
  };

  async function pass(
    workspace: Workspace,
    signal: AbortSignal,
    credentials: CloudCredentials,
    entry: Watch,
  ) {
    const { workspaceId } = workspace;
    entry.rescheduled = false;
    const base = `/sync/${encodeURIComponent(workspaceId)}/app-publications`;
    const deadline = () =>
      AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs ?? 120_000)]);
    const assertCurrent = () => signal.throwIfAborted();
    const admit = async () => {
      signal.throwIfAborted();
      if (!(await deps.admitted(workspace, credentials))) entry.pass?.abort();
      signal.throwIfAborted();
    };
    const engine = async <Result>(work: (adapter: VersionedLiveAdapter) => Promise<Result>) => {
      const result = await deps.withAdapter(workspace, work);
      if (result === null) throw new Error("dohc could not read this workspace. Restart dohc.");
      return result;
    };
    /** With `ended`, asks it last, right before the request, and sends nothing when it says so. */
    const post = async (path: string, value: unknown, ended?: () => Promise<boolean>) => {
      await admit();
      if (await ended?.()) return null;
      const init = { method: "POST", signal: deadline(), body: JSON.stringify(value) };
      return (await deps.relayJson(credentials, path, init)) as Version;
    };
    const listed = async () => {
      const rows = new Map<string, Versions>();
      let cursor: string | null = null;
      do {
        const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
        const path = `${base}?audience=owner${query}`;
        const answer = await deps.relayJsonOrUnavailable(credentials, path, { signal: deadline() });
        if (answer.kind === "unavailable") return null;
        const page = OwnerPage.parse(answer.body);
        for (const row of page.publications) {
          if (!row.active || row.appRoot === undefined) continue;
          const versions = rows.get(row.appRoot) ?? {};
          versions[row.ownerState === "pending" ? "pending" : "current"] = row;
          rows.set(row.appRoot, versions);
        }
        cursor = page.nextCursor;
      } while (cursor);
      return rows;
    };
    const moved = async (appRoot: string, expected: string | null) => {
      signal.throwIfAborted();
      if ((newest((await listed())?.get(appRoot))?.publicationId ?? null) === expected)
        return false;
      later(workspaceId);
      return true;
    };
    const activate = (appRoot: string, row: Version, ended: () => Promise<boolean>) =>
      post(
        `${base}/${row.publicationId}/backend/activate`,
        { authorityRevision: row.authorityRevision },
        ended,
      ).catch(async (error: unknown) => {
        if (!(await moved(appRoot, row.publicationId))) throw error;
      });
    const send = async (
      appRoot: string,
      revision: string,
      expected: string | null,
      approval: PhoneAppApproval,
    ) => {
      const { candidate: prepared, files } = await engine((adapter) =>
        prepareOwnerAppPublication({ workspaceId, appRoot }, null, {
          adapter,
          signal,
          assertCurrent,
          compile: deps.compile,
          resolveDatasetRevision: (binding) =>
            deps.resolveDatasetRevision(workspace, binding, deadline()),
          deferredWrites: [],
        }),
      );
      if (prepared.sourceRevision !== revision || !deps.synced(workspace))
        return later(workspaceId);
      // Agent messages and the work summary stay on the owner's computer, and no one signs in on the phone: the phone
      // gets the app without them.
      const { signIn: _, ...candidate } = stripAppGrants("ownerPhone", prepared);
      const { kept, unread } = await deps.keptRules(
        workspace,
        approval.candidate,
        candidate,
        deadline(),
      );
      if (unread.length)
        throw new RulesUnreadError(`${unreadRules(unread)} Choose Try again to send it.`);
      const added = addedAppAccess(approval.candidate, candidate, (held, next) =>
        kept.has(keptRule(held, next)),
      );
      if (added.length)
        throw new Error(
          `It asks to ${asksFor(added)}, which you haven't approved. Approve it in App access, and dohc sends it to your phone.`,
        );
      await admit();
      for (const file of files) {
        signal.throwIfAborted();
        await deps.upload(credentials, workspaceId, file.sha256, file.bytes, deadline());
      }
      // Building, uploading and sending take a while, and the approval may have ended or changed meanwhile.
      const ended = async () => {
        if ((await deps.approval(workspace, appRoot))?.publicationId === approval.publicationId)
          return false;
        later(workspaceId);
        return true;
      };
      const request = { audience: "owner", candidate, expectedCurrentPublicationId: expected };
      const row = await post(base, request, ended).catch(async (error: unknown) => {
        if (!(await moved(appRoot, expected))) throw error;
        return null;
      });
      if (!row) return;
      seen = seenOf(row);
      activePublished.add(appRoot);
      if (row.ownerState === "pending") await activate(appRoot, row, ended);
    };

    await admit();
    if (!(await deps.sync(workspace))) return void (entry.parked = true);
    const datasetEpoch = entry.datasetEpoch;
    const published = await listed();
    if (!published) return;
    entry.checkedAtMs = Date.now();
    const activePublished = new Set(published.keys());
    if (!(await deps.sync(workspace))) return void (entry.parked = true);
    entry.parked = false;
    const mainPaths = async () =>
      (
        await engine((adapter) => adapter.listTextFileMetadata({ workspaceId, versionId: "main" }))
      ).map((file) => file.path);
    const paths = await mainPaths();
    const apps = sendableRoots(paths);
    await admit();
    entry.roots = [...apps, ...published.keys()];
    for (const appRoot of entry.failures.keys())
      if (appRoot && !apps.includes(appRoot)) settle(workspaceId, appRoot, null);
    const inputs = new Set<string>();
    const onSelected = (selected: readonly string[]) => {
      for (const path of selected) {
        inputs.add(path);
        entry.inputs.add(path);
      }
    };
    // Lists the source can't lead to now aren't there to send, and building the app says why.
    const namedNow = (references: Parameters<typeof resolveDatasetReferences>[2]) =>
      engine((adapter) => resolveDatasetReferences(adapter, workspaceId, references, signal)).catch(
        () => (signal.throwIfAborted(), []),
      );
    let seen: Seen = null;
    for (const appRoot of apps) {
      await admit();
      let revision: string | null = null;
      const head = newest(published.get(appRoot));
      const stale = head?.needsRefresh === true;
      let approvalId: string | undefined;
      seen = seenOf(head);
      try {
        const source = await engine((adapter) =>
          readLocalAppSource(
            { workspaceId, appRoot, versionId: "main" },
            { adapter, signal, assertCurrent, deferredWrites: [], onSelected },
          ),
        );
        revision = source.sourceRevision;
        const approval = await deps.approval(workspace, appRoot);
        if (
          head?.sourceRevision !== revision ||
          head.ownerState === "pending" ||
          stale ||
          (approval?.candidate.sourceRevision === revision &&
            approvedNewerRules(approval.candidate, head, await namedNow(source.datasets)))
        ) {
          // An approval changes no source, so these failures keep no revision and every pass asks again.
          if (!approval) {
            settle(workspaceId, appRoot, {
              revision: null,
              // One left unfinished never reached the phone.
              ...(published.get(appRoot)?.current
                ? { reason: STOPPED }
                : { reason: UNAPPROVED, unapproved: true }),
              seen,
            });
            continue;
          }
          approvalId = approval.publicationId;
          if (
            approval.candidate.sourceRevision !== revision &&
            !(await deps.soleAuthor(workspace, { appRoot, ...source }))
          ) {
            settle(workspaceId, appRoot, { revision: null, reason: UNREVIEWED, seen });
            continue;
          }
          const kept = entry.failures.get(appRoot);
          const sameFailure =
            kept?.revision === revision &&
            (kept.epoch ?? 0) === datasetEpoch &&
            kept.approvalId === approvalId &&
            Boolean(kept.needsRefresh) === stale;
          const retryStale =
            sameFailure &&
            stale &&
            (kept.staleAttempts ?? 1) < STALE_RETRY_LIMIT &&
            Date.now() - (kept.failedAtMs ?? 0) >= STALE_CHECK_MS;
          if (sameFailure && !retryStale) {
            kept.seen = seen;
            continue;
          }
          // One left unfinished goes through the same comparison. The server answers the same build with the same app.
          await send(appRoot, revision, head?.publicationId ?? null, approval);
        }
        settle(workspaceId, appRoot, null);
      } catch (error) {
        signal.throwIfAborted();
        const prior = entry.failures.get(appRoot);
        const staleAttempts =
          stale &&
          prior?.revision === revision &&
          (prior.epoch ?? 0) === datasetEpoch &&
          prior.needsRefresh === true
            ? (prior.staleAttempts ?? 1) + 1
            : 1;
        settle(workspaceId, appRoot, {
          revision: error instanceof RulesUnreadError ? null : revision,
          epoch: datasetEpoch,
          ...(approvalId === undefined ? {} : { approvalId }),
          needsRefresh: stale,
          ...(stale ? { staleAttempts, failedAtMs: Date.now() } : {}),
          reason: errorMessage(error),
          seen,
        });
      }
    }
    entry.inputs = inputs;
    const gone = (folder: readonly string[], appRoot: string) =>
      !folder.some((path) => path.startsWith(`${appRoot}/`));
    for (const [appRoot, versions] of published) {
      if (!gone(paths, appRoot)) continue;
      const left = await engine((adapter) =>
        adapter.listTextFileMetadata({ workspaceId, versionId: "main", under: appRoot }),
      );
      if (left.length) continue;
      if (!deps.synced(workspace)) return later(workspaceId);
      const row = newest(versions)!;
      await post(`${base}/${row.publicationId}/withdraw`, {
        expectedAuthorityRevision: row.authorityRevision,
      }).catch(async (error: unknown) => {
        if (!(await moved(appRoot, row.publicationId))) throw error;
      });
      activePublished.delete(appRoot);
    }
    entry.hasPublished = activePublished.size > 0;
    if (entry.rescheduled) return;
    entry.unsent = unsentApps(entry.failures);
    await report(workspaceId, entry, credentials, signal);
  }

  return {
    filesChanged(workspaceId: string, changed: readonly string[]) {
      const { roots, inputs } = watch(workspaceId);
      const touches = (path: string) =>
        /(?:^|\/)(?:index\.html|app\.publish\.json)$/.test(path) ||
        inputs.has(path) ||
        roots.some(
          (root) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`),
        );
      if (changed.some(touches)) later(workspaceId);
    },
    pulled(workspaceId: string, applied: boolean, uploadRefused = false) {
      const entry = watch(workspaceId);
      // Sending uploads first, and the server has no room. The first pull after
      // an upload gets through sends what arrived meanwhile.
      if (uploadRefused) {
        entry.parked ||= applied;
        return;
      }
      if (
        sending &&
        (applied ||
          (!entry.pass &&
            (!entry.pulled ||
              entry.parked ||
              entry.failures.has("") ||
              (!entry.queued && entry.timer === undefined && staleCheckDue(entry)))))
      )
        later(workspaceId);
      else if (!entry.pass && !entry.queued && entry.timer === undefined && reportDue(entry))
        reportOnly(workspaceId);
      entry.pulled = true;
    },
    schedule: later,
    datasetsChanged(workspaceId: string) {
      watch(workspaceId).datasetEpoch++;
      later(workspaceId);
    },
    versionSwitched(workspaceId: string) {
      watches.get(workspaceId)?.pass?.abort();
      later(workspaceId);
    },
    settingChanged(enabled: boolean) {
      if (enabled === sending) return;
      sending = enabled;
      for (const [workspaceId, entry] of watches) {
        if (enabled && entry.clearing) {
          entry.clearing = false;
          entry.unsent = undefined;
        }
        if (enabled && entry.pulled) later(workspaceId);
        if (enabled) continue;
        const clear = entry.reported !== "unsupported";
        forget(workspaceId, entry);
        if (!clear) continue;
        entry.unsent = [];
        entry.clearing = true;
        reportOnly(workspaceId);
      }
    },
    credentialsChanged() {
      for (const [workspaceId, entry] of watches) {
        forget(workspaceId, entry);
        if (entry.pulled) later(workspaceId);
      }
    },
    close(workspaceId: string) {
      const entry = watches.get(workspaceId);
      clearTimeout(entry?.timer);
      entry?.pass?.abort();
      watches.delete(workspaceId);
    },
    retry(workspaceId: string, appRoot: string | null) {
      if (!watches.get(workspaceId)?.failures.delete(appRoot ?? "")) return Promise.resolve();
      deps.changed(workspaceId);
      return run(workspaceId);
    },
    notSent(workspaceId: string) {
      return [...(watches.get(workspaceId)?.failures ?? [])].map(
        ([appRoot, { reason, unapproved }]) => ({
          appRoot: appRoot || null,
          reason,
          ...(unapproved ? { unapproved } : {}),
        }),
      );
    },
    run,
  };
}
