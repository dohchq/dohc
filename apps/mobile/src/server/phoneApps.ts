import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import { z } from "zod";
import { accountOperations, each, isFields, text, type Model } from "./api";
import { exchange, ServerError, statusProblem, type Fetch, type ServerClient } from "./client";

// The account operations for a workspace's published apps (the relay's phoneApps.ts), and the launch exchange with the
// server's share-web, each answer checked before the phone uses it. The sign-in's token goes only to the relay;
// share-web gets the one-use grant alone, with no token, cookie or Origin.

const AppAudience = z.enum(["owner", "link"]);
export type AppAudience = Model<typeof AppAudience>;

/** One published version of an app. Approval holds only for this exact publication and revision. */
export const PhoneApp = z.object({
  publicationId: z.string(),
  authorityRevision: z.number(),
  appRoot: z.string(),
  sourceRevision: z.string(),
  approved: z.boolean(),
  /** Who it was published to: the owner's phones alone, or anyone with its link. */
  audience: AppAudience,
  /** When it was published. Older servers leave it out. */
  createdAtMs: z.optional(z.number()),
});
export type PhoneApp = Model<typeof PhoneApp>;

export interface PhoneCatalog {
  readonly apps: readonly PhoneApp[];
  /** Root folders of the owner's apps one of their computers couldn't send to their phones. */
  readonly unsent: readonly string[];
}

export interface AppOperation {
  readonly name: string;
  readonly readOnly: boolean;
  readonly fields: readonly string[];
}

/**
 * How a newer copy of the owner's app differs, by the server's exact comparison, from the copy the phones approved:
 * Collections it newly reaches or reaches differently, and the operations it adds in each.
 */
export interface AppCapabilityChange {
  readonly previousPublicationId: string;
  readonly unchanged: boolean;
  readonly addedDatasetIds: readonly string[];
  readonly changedDatasetIds: readonly string[];
  readonly addedOperationNames: Readonly<Record<string, readonly string[]>>;
}

export interface PreviousAppVersion {
  readonly publicationId: string;
  readonly sourceRevision: string;
  readonly approvedAtMs: number;
}

export interface AppReview extends PhoneApp {
  readonly createdAtMs: number;
  /** Null unless it is a newer copy of an app the phones approved, or a restorable earlier version. */
  readonly capabilityChange: AppCapabilityChange | null;
  readonly restorable: boolean;
  readonly expectedApprovedPublicationId: string | null;
  readonly previousVersions: readonly PreviousAppVersion[];
  /** Null when no agent published it; an agent's label, or null when it gave none. */
  readonly agent: { readonly label: string | null } | null;
  /** Each Collection it can use. */
  readonly reach: readonly {
    readonly datasetId: string;
    readonly name: string;
    readonly alias: string | null;
    readonly operations: readonly AppOperation[];
  }[];
  readonly sources: readonly string[];
  /** An approval stands to revoke, even when the app needs another review. */
  readonly revocable: boolean;
}

export type AppSource =
  | { readonly available: true; readonly text: string }
  | { readonly available: false };

/** What native code submits to start the app: the bootstrap address and its one-use handoff. */
export interface AppLaunch {
  readonly action: string;
  readonly handoff: string;
}

type Version = Pick<PhoneApp, "publicationId" | "authorityRevision">;
const AUDIENCE: readonly unknown[] = [undefined, "link", "owner"];
const audience = (value: unknown): AppAudience => (value === "owner" ? value : "link");

const PUBLICATION = /^[0-9a-f]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isPublication = (value: unknown): value is string =>
  typeof value === "string" && PUBLICATION.test(value);
/** A catalog read gives up past this many pages, as failed: the server pages stored publications 25 at a time. */
const CATALOG_PAGES = 200;

/** An app's name: the last folder of its root. */
export const appName = (app: Pick<PhoneApp, "appRoot">) =>
  app.appRoot.split("/").filter(Boolean).at(-1) ?? app.appRoot;
/** A version's source revision, by its first characters. */
export const shortVersion = (app: { readonly sourceRevision: string }) =>
  app.sourceRevision.slice(0, 7);

function readOperation(item: unknown): AppOperation | null {
  if (!isFields(item) || !text(item.name, 256) || typeof item.readOnly !== "boolean") return null;
  const fields =
    item.fields === undefined
      ? []
      : each(item.fields, (field) =>
          isFields(field) && text(field.name, 256) ? field.name : null,
        );
  return fields && { name: item.name, readOnly: item.readOnly, fields };
}

const ids = (value: unknown, max: number) => each(value, (id) => (text(id, max) ? id : null));

function readCapabilityChange(value: unknown): AppCapabilityChange | null | undefined {
  if (value === undefined) return null;
  if (!isFields(value) || !isPublication(value.previousPublicationId)) return undefined;
  const addedDatasetIds = ids(value.addedDatasetIds, 128);
  const changedDatasetIds = ids(value.changedDatasetIds, 128);
  const operations = isFields(value.addedOperationNames)
    ? each(Object.entries(value.addedOperationNames), (entry) => {
        const [datasetId, names] = entry as [string, unknown];
        const added = text(datasetId, 128) && ids(names, 256);
        return added ? ([datasetId, added] as const) : null;
      })
    : null;
  return typeof value.unchanged === "boolean" && addedDatasetIds && changedDatasetIds && operations
    ? {
        previousPublicationId: value.previousPublicationId,
        unchanged: value.unchanged,
        addedDatasetIds,
        changedDatasetIds,
        addedOperationNames: Object.fromEntries(operations),
      }
    : undefined;
}

function readReview(result: unknown, publicationId: string): AppReview | null {
  if (
    !isFields(result) ||
    result.publicationId !== publicationId ||
    !revision(result.authorityRevision) ||
    !text(result.appRoot) ||
    !text(result.sourceRevision, 128) ||
    !revision(result.createdAtMs) ||
    (result.approved !== undefined && typeof result.approved !== "boolean") ||
    (result.approval !== null && !isFields(result.approval)) ||
    typeof result.revocable !== "boolean" ||
    !AUDIENCE.includes(result.audience)
  )
    return null;
  const approved =
    typeof result.approved === "boolean" ? result.approved : result.approval !== null;
  const by = result.publishedByAgent;
  const agent =
    by === null
      ? null
      : isFields(by) && (by.label === null || text(by.label, 160))
        ? { label: by.label }
        : undefined;
  const reach = each(result.capabilities, (item) => {
    const operations = isFields(item) ? each(item.operations, readOperation) : null;
    return isFields(item) &&
      item.kind === "dataset" &&
      text(item.datasetId, 128) &&
      text(item.name, 256) &&
      operations
      ? {
          datasetId: item.datasetId,
          name: item.name,
          alias: text(item.alias, 64) ? item.alias : null,
          operations,
        }
      : null;
  });
  const sources = each(result.sources, (item) =>
    isFields(item) && text(item.path) ? item.path : null,
  );
  const capabilityChange = readCapabilityChange(result.capabilityChange);
  const restorable = result.restorable ?? false;
  const expected = result.expectedApprovedPublicationId ?? null;
  if (
    typeof restorable !== "boolean" ||
    (expected !== null && !isPublication(expected)) ||
    (restorable && !("expectedApprovedPublicationId" in result))
  )
    return null;
  const previousVersions =
    result.previousVersions === undefined
      ? []
      : each(result.previousVersions, (item) =>
          isFields(item) &&
          isPublication(item.publicationId) &&
          text(item.sourceRevision, 128) &&
          revision(item.approvedAtMs)
            ? {
                publicationId: item.publicationId,
                sourceRevision: item.sourceRevision,
                approvedAtMs: item.approvedAtMs,
              }
            : null,
        );
  return reach &&
    sources &&
    agent !== undefined &&
    capabilityChange !== undefined &&
    previousVersions
    ? {
        publicationId,
        authorityRevision: result.authorityRevision,
        appRoot: result.appRoot,
        sourceRevision: result.sourceRevision,
        approved,
        audience: audience(result.audience),
        createdAtMs: result.createdAtMs,
        capabilityChange,
        restorable,
        expectedApprovedPublicationId: expected,
        previousVersions,
        agent,
        reach,
        sources,
        revocable: result.revocable,
      }
    : null;
}

/** The bootstrap share-web names: an HTTPS address at /bootstrap, with nothing else in it. */
function bootstrapAction(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.pathname === "/bootstrap" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      url.href === value
      ? value
      : null;
  } catch {
    return null;
  }
}

/** One workspace's app operations, for one sign-in's client. Each request ends when `signal` aborts. */
export function appOperations(client: ServerClient, workspaceId: string, signal: AbortSignal) {
  const { run, all } = accountOperations(client, workspaceId, signal);
  const version = (app: Version) => ({
    publicationId: app.publicationId,
    authorityRevision: app.authorityRevision,
  });

  /**
   * Every app the phone can open. With them, the root folders of the owner's apps one of their computers couldn't send
   * to their phones, which a server without them leaves out.
   */
  const catalog = async (): Promise<PhoneCatalog> => {
    const pages = await all("apps", CATALOG_PAGES, PHONE_READS.apps);
    return {
      apps: pages.flatMap((page) =>
        page.apps.map((app) => ({ ...app, audience: app.audience ?? "link" })),
      ),
      unsent: [...new Set(pages[0]?.unsent?.map((item) => item.appRoot))],
    };
  };

  return {
    catalog,
    list: async (): Promise<readonly PhoneApp[]> => (await catalog()).apps,

    review: (publicationId: string) =>
      run("appReview", { publicationId }, (result) => readReview(result, publicationId)),

    /** The source this version was published from, as plain text, or unavailable when its bytes are gone. */
    source: (publicationId: string, path: string) =>
      run<AppSource>("appSource", { publicationId, path }, (result) => {
        if (!isFields(result) || result.path !== path) return null;
        if (result.available === false) return { available: false };
        return result.available === true && typeof result.text === "string"
          ? { available: true, text: result.text }
          : null;
      }),

    /** A changed app refuses with code `conflict`. */
    approve: (
      app: Version & {
        readonly restorable?: boolean;
        readonly expectedApprovedPublicationId?: string | null;
      },
    ) =>
      run(
        "appApprove",
        {
          ...version(app),
          ...(app.restorable
            ? { expectedApprovedPublicationId: app.expectedApprovedPublicationId ?? null }
            : {}),
        },
        (result) => (isFields(result) && text(result.approvalId, 128) ? true : null),
      ),

    revoke: (publicationId: string) =>
      run("appRevoke", { publicationId }, (result) =>
        isFields(result) && typeof result.revoked === "boolean" ? true : null,
      ),

    /** A grant from the relay, then share-web's launch for it, on the sign-in's own origin, as a dohc server serves it. */
    async launch(fetch: Fetch, app: Version, own: AbortSignal): Promise<AppLaunch> {
      const grant = await run(
        "appLaunch",
        version(app),
        (result) =>
          isFields(result) && typeof result.grant === "string" && SECRET.test(result.grant)
            ? result.grant
            : null,
        own,
      );
      const answer = await exchange(fetch, `${client.origin}/api/apps/phone-launch`, {
        method: "POST",
        body: { grant, workspaceId, publicationId: app.publicationId },
        signal: own,
      });
      if (answer.status !== 200) throw new ServerError(statusProblem(answer.status), answer.status);
      const body = isFields(answer.body) ? answer.body : {};
      const action = bootstrapAction(body.action);
      if (!action || typeof body.handoff !== "string" || !SECRET.test(body.handoff))
        throw new ServerError("invalid", answer.status);
      return { action, handoff: body.handoff };
    },
  };
}

export type AppOperations = ReturnType<typeof appOperations>;
