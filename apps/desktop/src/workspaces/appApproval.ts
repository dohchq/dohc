import { createHash } from "node:crypto";
import { APP_ACCESS_CHANGE_LIMITS, type AppAccessChange } from "@dohc/cli/app-publication";
import {
  datasetRevisionsCompatibleWithSources,
  hasGeneratedDatasetSources,
} from "@dohc/app-backend-runtime/dataset-host";
import { addedAppAccess } from "@dohc/security-contract/app-access";
import { carriesAppGrant, type AppGrantRefusal } from "@dohc/security-contract/app-grants";
import type { AppPublicationCandidate } from "@dohc/security-contract/app-publication";
import type { ApprovalAgent } from "@dohc/security-contract/approval-provenance";
import type { AppDatasetCapability, DatasetRevision } from "@dohc/security-contract/dataset";
import { displayAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import type { SharedAppWait } from "../ipc/bridgeContract";

/** Who approves an app, as main knows it. Never built from what a caller says about itself. */
export interface AppApprover {
  agent?: ApprovalAgent | null;
  /** dohc's own window sent it, after a click. Only this may widen what an app may use. */
  window?: true;
  /** The lists a Room's run made, at the revisions it made. It opens only an app never approved here. */
  roomLists?: ReadonlyMap<string, string>;
  /** The changed list rules `checkKeptRules` found to give the app the same reach. */
  keptRules?: ReadonlySet<string>;
  /** It restores an earlier version, which a person does from Earlier versions. */
  restoring?: true;
}

/** Main's approval of an app root. Revision 0 means it was never approved; no active app after that means it ended. */
export interface AppApproval {
  revision: number;
  active: AppPublicationCandidate | null;
}

/** The name one list's two revisions have in `keptRules`. */
export const keptRule = (held: AppDatasetCapability, next: AppDatasetCapability) =>
  `${held.datasetId}:${held.revisionSha256}:${next.revisionSha256}`;

/** Joins what an app asks for, at most three and a count. */
export const asksFor = (parts: readonly string[]) => {
  const shown = parts.slice(0, 3);
  if (parts.length > shown.length) shown.push(`${parts.length - shown.length} more`);
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/** What an app waits for: words for its notice, and a digest that also tells apart requests that read the same. */
export type AppWaits = {
  words: string;
  request: string;
  sharedApp?: SharedAppWait;
  askedAtMs?: number;
};

/** A refusal that waits for a person, with what it compared. */
export class AppWaitsError extends Error {
  readonly appRoot: string;
  readonly waits: AppWaits;
  constructor(message: string, app: AppPublicationCandidate, asks: readonly string[]) {
    super(message);
    this.appRoot = app.appRoot;
    const all = [asks, app.capabilities, app.external, app.workSummary, app.agent, app.signIn];
    const request = createHash("sha256").update(JSON.stringify(all)).digest("hex");
    this.waits = {
      words: asks.length ? `It asks to ${asksFor(asks)}.` : "Its approval was removed.",
      request,
    };
  }
}

/** The refusal of a grant. One only dohc's window gives waits for a person too. */
export const grantRefusal = (refused: AppGrantRefusal, app: AppPublicationCandidate) => {
  const held = { capabilities: app.capabilities, ...(app.signIn ? { signIn: app.signIn } : {}) };
  return refused.rule === "window" && app.versionId === "main"
    ? new AppWaitsError(refused.reason, app, addedAppAccess(held, app))
    : new Error(refused.reason);
};

/**
 * Refuses an approval that would give an app more than Main's active approval does, unless a person gave it in
 * dohc's window or a Room opens a new app on the lists it made. `reach` says how a person gets to App access.
 */
export function assertMayApprove(
  candidate: AppPublicationCandidate,
  by: AppApprover,
  approval: AppApproval,
  reach = "open the app",
): void {
  if (by.window) return;
  if (by.roomLists) {
    const { roomLists } = by;
    if (
      candidate.versionId !== "main" ||
      approval.revision !== 0 ||
      carriesAppGrant(candidate) ||
      candidate.capabilities.some(
        (cap) => cap.kind !== "dataset" || roomLists.get(cap.datasetId) !== cap.revisionSha256,
      )
    )
      throw new Error("Place this app on the canvas. Its owner can allow access there.");
    return;
  }
  const waits = candidate.versionId === "main" && !by.restoring;
  const refusal = (message: string, asks: readonly string[]) =>
    waits ? new AppWaitsError(message, candidate, asks) : new Error(message);
  if (!approval.active && approval.revision > 0)
    throw refusal(
      `This app's approval was removed. Only a person can approve it again, in dohc: ${reach} and choose App access.`,
      addedAppAccess({ capabilities: [] }, candidate),
    );
  const added = addedAppAccess(
    approval.active ?? { capabilities: [] },
    candidate,
    (held, next) => by.keptRules?.has(keptRule(held, next)) === true,
  );
  if (!added.length) return;
  const next =
    candidate.versionId !== "main"
      ? "Merge this version into Main first. A person can then approve it in dohc."
      : by.restoring
        ? `A person must restore it in dohc: ${reach}, choose App access, then choose Review beside that version under Earlier versions.`
        : `It is waiting for a person to approve it in dohc: ${reach} and choose App access.`;
  throw refusal(
    `This app asks to ${asksFor(added)}, which ${approval.active ? "its approval doesn't allow" : "no one has approved yet"}. ${next}`,
    added,
  );
}

/**
 * Why an agent can't share this build of an app, or null. Outside dohc's window, people get what the version they
 * have now may use, and nothing more. `ended` says that they had one and it was stopped. `rules` are the lists
 * whose rules changed.
 */
export function sharedAccessRefusal(
  audience: "link" | "canvas",
  next: AppPublicationCandidate,
  live: AppPublicationCandidate | null,
  ended: boolean,
  rules?: KeptRules,
): Error | null {
  const share =
    audience === "canvas"
      ? "Only a person can include it, in dohc: open the canvas, choose Share, then Manage apps in that person’s menu."
      : "Only a person can publish it, in dohc: open the app’s widget menu and choose Publish app.";
  const added = addedAppAccess(
    live ?? { capabilities: [] },
    next,
    (held, cap) => rules?.kept.has(keptRule(held, cap)) === true,
  );
  const waits = (why: string, asks: string[]) => new AppWaitsError(`${why}. ${share}`, next, asks);
  if (ended)
    return waits("This app was unpublished from this link", ["be published again", ...added]);
  if (!added.length) return null;
  if (rules?.unread.length) return new Error(`${unreadRules(rules.unread)} Try again. ${share}`);
  const than = live ? "which the version people have now can't" : "and no one has shared that yet";
  return waits(`This app asks to ${asksFor(added)}, ${than}`, added);
}

/** What another build of an app adds to the access it holds and drops from it, for the person who decides. */
export function compareAccess(
  held: AppPublicationCandidate,
  next: AppPublicationCandidate,
  keptRules: ReadonlySet<string>,
): AppAccessChange {
  const { entries, characters } = APP_ACCESS_CHANGE_LIMITS;
  const bounded = (words: string[]) => {
    const shown = words.slice(0, words.length > entries ? entries - 1 : entries);
    if (shown.length < words.length) shown.push(`use ${words.length - shown.length} more`);
    return shown.map((entry) => entry.slice(0, characters));
  };
  return {
    adds: bounded(addedAppAccess(held, next, (a, b) => keptRules.has(keptRule(a, b)))),
    // Rules that changed are already in `adds`.
    drops: bounded(addedAppAccess(next, held, () => true)),
  };
}

type RulesWithSources = { revision: DatasetRevision; schemaSql: string; operationSource: string };
/** Reads a list's rules, now and as an earlier revision saved them. An archived list isn't active. */
export interface ListRules {
  current(datasetId: string): Promise<RulesWithSources & { active: boolean }>;
  saved(datasetId: string, revisionSha256: string): Promise<RulesWithSources>;
}

/** How long the access card waits for lists' rules. A synced home reads them from its server. */
export const APPROVED_LISTS_WAIT_MS = 3000;

/**
 * Lists' rules for one answer to the access card. Everything it compares shares one wait from now, and reads each
 * list once. A read that takes longer fails, and the card says so.
 */
export function boundedListRules(
  open: (signal: AbortSignal) => Promise<ListRules>,
  signal: AbortSignal,
): ListRules {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(APPROVED_LISTS_WAIT_MS)]);
  const late = new Promise<never>((_, reject) => {
    const stop = () => reject(new Error("dohc couldn't read these Collections in time."));
    if (wait.aborted) stop();
    else wait.addEventListener("abort", stop, { once: true });
  });
  late.catch(() => undefined);
  const reads = new Map<string, Promise<unknown>>();
  let opened: Promise<ListRules> | undefined;
  const read = <Rules>(key: string, from: (rules: ListRules) => Promise<Rules>) => {
    if (!reads.has(key)) reads.set(key, Promise.race([(opened ??= open(wait)).then(from), late]));
    return reads.get(key) as Promise<Rules>;
  };
  return {
    current: (datasetId) => read(datasetId, (rules) => rules.current(datasetId)),
    saved: (datasetId, revisionSha256) =>
      read(`${datasetId}:${revisionSha256}`, (rules) => rules.saved(datasetId, revisionSha256)),
  };
}

const datasetsOf = (candidate: AppPublicationCandidate) =>
  candidate.capabilities.filter((cap): cap is AppDatasetCapability => cap.kind === "dataset");

/** The fields one of the app's actions uses: all of the action's, unless the app limits a create to fewer. */
const fieldsUsed = (
  cap: AppDatasetCapability,
  { revision }: RulesWithSources,
  operationId: string,
) =>
  cap.createFields?.find((entry) => entry.operationId === operationId)?.fieldIds ??
  revision.definition.operations.find((entry) => entry.operationId === operationId)?.fieldIds;

/** The app's lists whose changed rules leave its reach as it was, and the names of those dohc couldn't compare. */
export interface KeptRules {
  kept: ReadonlySet<string>;
  unread: readonly string[];
}

/**
 * Which of the app's lists changed rules since `held` without giving its actions more reach: the two revisions are
 * compatible, and no action the app uses gained a field. One that can't be read is not kept, so it waits for a
 * person. `staged` has the rules a staged review would apply first. Revisions never change, so the answer still
 * holds when the approval commits.
 */
export async function checkKeptRules(
  held: AppPublicationCandidate | null,
  next: AppPublicationCandidate,
  open: () => Promise<ListRules>,
  staged?: ReadonlyMap<string, RulesWithSources>,
): Promise<KeptRules> {
  const pairs = datasetsOf(next).flatMap((cap) => {
    const prior = held && datasetsOf(held).find((entry) => entry.datasetId === cap.datasetId);
    return prior && prior.revisionSha256 !== cap.revisionSha256 ? [{ prior, cap }] : [];
  });
  const kept = new Set<string>();
  const unread: string[] = [];
  if (!pairs.length) return { kept, unread };
  const rules = await open().catch(() => null);
  await Promise.all(
    pairs.map(async ({ prior, cap }) => {
      try {
        const [before, after] = await Promise.all([
          rules!.saved(cap.datasetId, prior.revisionSha256),
          staged?.get(cap.datasetId) ?? rules!.current(cap.datasetId),
        ]);
        if (
          before.revision.revisionSha256 === prior.revisionSha256 &&
          after.revision.revisionSha256 === cap.revisionSha256 &&
          datasetRevisionsCompatibleWithSources(before, after) &&
          cap.operationIds.every((operationId) => {
            const fields = fieldsUsed(prior, before, operationId);
            return fieldsUsed(cap, after, operationId)?.every((field) => fields?.includes(field));
          })
        )
          kept.add(keptRule(prior, cap));
      } catch {
        unread.push(cap.name);
      }
    }),
  );
  return { kept, unread };
}

/** Says a comparison failed, which is no answer about what the app asks for. */
export const unreadRules = (lists: readonly string[]) =>
  `dohc couldn't read the rules of ${asksFor(lists)}, so it can't tell whether this app asks for more than it has.`;

/**
 * An approval's lists as the card shows them: what each action does under the rules it was approved with, whether
 * any list has other rules now, and whether those stopped the app. It reads every list at once and keeps what it
 * learns before a read fails. `unchecked` says that it can't tell whether the app still runs. With the home on a
 * server, that includes rules that changed more than once: any step between can have stopped the app, and only the
 * server knows them all.
 */
export async function readApprovedLists(
  held: AppPublicationCandidate,
  rules: ListRules,
  onServer: boolean,
): Promise<{
  shown: Map<string, AppDatasetCapability>;
  changed: boolean;
  stopped: boolean;
  unchecked: boolean;
}> {
  const shown = new Map<string, AppDatasetCapability>();
  let changed = false,
    stopped = false,
    unread = false;
  await Promise.all(
    datasetsOf(held).map(async (cap) => {
      try {
        const now = await rules.current(cap.datasetId);
        const moved = now.revision.revisionSha256 !== cap.revisionSha256;
        changed ||= moved;
        stopped ||= !now.active;
        const then = moved ? await rules.saved(cap.datasetId, cap.revisionSha256) : now;
        stopped ||= moved && !datasetRevisionsCompatibleWithSources(then, now);
        unread ||= onServer && now.revision.revision > cap.revision + 1;
        shown.set(
          cap.datasetId,
          displayAppDatasetCapability(
            cap,
            then.revision,
            hasGeneratedDatasetSources(then.revision, then.schemaSql),
          ),
        );
      } catch {
        unread = true;
      }
    }),
  );
  return { shown, changed, stopped, unchecked: unread && !stopped };
}

/**
 * The same answer for a Personal app. Its person sees which revision a list is at, never its rules, so after any
 * change dohc can't tell whether the approved version still runs.
 */
export async function readGrantedLists(
  held: AppPublicationCandidate,
  now: (cap: AppDatasetCapability) => Promise<AppDatasetCapability>,
): ReturnType<typeof readApprovedLists> {
  const moved = await Promise.all(
    datasetsOf(held).map((cap) =>
      now(cap).then(
        ({ revisionSha256 }) => revisionSha256 !== cap.revisionSha256,
        () => null,
      ),
    ),
  );
  return {
    shown: new Map(),
    changed: moved.includes(true),
    stopped: false,
    unchecked: moved.some((changed) => changed !== false),
  };
}
