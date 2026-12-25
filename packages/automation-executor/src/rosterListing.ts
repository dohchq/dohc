import { z } from "zod";
import {
  isShareablePath,
  isValidShareVersionId,
  MAX_CANVAS_SHARE_LISTS,
  MAX_SHARE_PATHS,
  SHARE_ACCESS_VALUES,
  sharedCollectionFolders,
} from "@dohc/security-contract/share-selector";
import type { FormerEditor, ReachRoster, RosterGrant, RosterProblem } from "./automationReach";
import { inCanvasFolder } from "./canvasListsLeftOut";

// 50 pages of 1,000 grants or share links. Past this the listing is not one dohc can
// check.
const MAX_INVENTORY_PAGES = 50;
// The relay lists at most this many canvas list folders
// (MAX_LISTED_CANVAS_LIST_FOLDERS). Past it, they are unknown.
const MAX_CANVAS_LIST_FOLDERS = 2_000;
const CanvasListFolders = z
  .array(z.string().min(1).max(4_096).refine(inCanvasFolder))
  .max(MAX_CANVAS_LIST_FOLDERS);
// The relay's own refusal, as a server without incoming webhooks gives it.
// Its standard errors carry a `code`, such as a busy server's, so they don't match.
const RelayRefusal = z
  .object({
    ok: z.literal(false),
    error: z.string(),
    webhooks: z.array(z.unknown()).optional(),
    canvasListFolders: z.unknown().optional(),
  })
  .strict();

const EndedHolder = z.object({
  grantId: z.string().min(1).max(256),
  recipientUserId: z.string().min(1).max(256),
  recipientEmail: z.string().min(1).max(320).nullable(),
  parentGrantId: z.string().min(1).max(256),
});
export type HistoryAccount = z.infer<typeof EndedHolder>;
export type HistoryAccountIds = { grantIds: readonly string[]; userIds: readonly string[] };

/** Owner-only History attribution, fetched separately from the reach roster. */
export async function lookupHistoryAccounts(
  workspaceId: string,
  get: (path: string) => Promise<{ status: number; body: unknown }>,
  ids: HistoryAccountIds,
): Promise<HistoryAccount[] | null> {
  if (ids.grantIds.length + ids.userIds.length === 0) return [];
  if (ids.grantIds.length + ids.userIds.length > 200) return null;
  const query = new URLSearchParams();
  for (const id of ids.grantIds) query.append("historyGrantId", id);
  for (const id of ids.userIds) query.append("historyUserId", id);
  try {
    const response = await get(`/sync/${encodeURIComponent(workspaceId)}/shares/links?${query}`);
    if (response.status !== 200) return null;
    const parsed = z.object({ holders: z.array(EndedHolder).max(200) }).safeParse(response.body);
    if (
      !parsed.success ||
      parsed.data.holders.some(
        (holder) =>
          !ids.grantIds.includes(holder.grantId) && !ids.userIds.includes(holder.recipientUserId),
      )
    )
      return null;
    return parsed.data.holders;
  } catch {
    return null;
  }
}

const ID = z.string().min(1).max(256);
const PATHS = z.array(z.string().refine(isShareablePath)).max(MAX_SHARE_PATHS);
// The folders of the Document Collections a canvas share includes, and those
// that ended. Their records and definition are shared, never automations.yaml,
// but a record can hold the code an automation runs.
const COLLECTION_FOLDERS = z.array(z.string().refine(isShareablePath)).max(MAX_CANVAS_SHARE_LISTS);
const VERSION_ID = z.string().refine(isValidShareVersionId);
const CHAT_ACCESS = z.enum(["read-write", "read-only"]);
const GENERATION = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const GRANTER_DISPLAY = {
  granterUserId: ID,
  granterEmail: z.string().max(320).nullable(),
};
const DISPLAY = {
  ...GRANTER_DISPLAY,
  subjectName: z.string().max(320).nullable(),
  sharerName: z.string().max(320).nullable(),
};
const BASE = {
  ...DISPLAY,
  shareId: ID,
  grantId: ID,
  generation: GENERATION,
  status: z.enum(["active", "revoked"]),
  recipientUserId: ID.nullable(),
  recipientEmail: z.string().min(1).max(320).nullable(),
  // When an ended share ended, so a Room's agent can leave out what was asked while it was shared.
  revokedAtMs: z.number().int().nonnegative().optional().catch(undefined),
};

// A grant as the relay lists it, with the relay's own scope rules
// (services/sync-relay/src/shareFilter.ts). The same schema reads the relay's
// answer and the registry's copy, so a damaged copy cannot widen a grant.
const GroupGrant = z.object({
  ...BASE,
  selector: z.object({
    kind: z.literal("group"),
    channelWireId: ID,
    paths: PATHS.min(1),
    versionId: z.null(),
  }),
  access: CHAT_ACCESS,
  fileScope: z.enum(["served", "not-served"]),
});
const ChatGrant = z.object({
  ...BASE,
  selector: z.object({ kind: z.literal("chat"), channelWireId: ID }),
  access: CHAT_ACCESS,
});
const FileGrant = z.object({
  ...BASE,
  selector: z
    .object({
      kind: z.never().optional(),
      paths: PATHS,
      versionId: VERSION_ID.nullable(),
      collections: COLLECTION_FOLDERS.optional(),
    })
    .refine((selector) => selector.paths.length > 0 || selector.versionId !== null),
  access: z.enum(SHARE_ACCESS_VALUES),
  endedCollections: COLLECTION_FOLDERS.optional(),
});
// A workspace membership: every tracked file on main, at the member's level.
// An admin's grant is Edit. The relay names the role the person holds now.
const WorkspaceGrant = z.object({
  ...BASE,
  selector: z.object({
    kind: z.literal("workspace"),
    role: z.enum(["admin", "member"]).optional(),
  }),
  access: z.enum(SHARE_ACCESS_VALUES),
  memberReach: z.object({
    role: z.enum(["admin", "member"]),
    level: z.enum(SHARE_ACCESS_VALUES),
    rules: z.array(z.tuple([z.string(), z.enum(SHARE_ACCESS_VALUES).nullable()])),
    groups: z.array(z.tuple([z.string(), z.enum(SHARE_ACCESS_VALUES).nullable()])),
  }),
});
const GrantSchema = z.union([GroupGrant, ChatGrant, FileGrant, WorkspaceGrant]);
const ListedGrantSchema = GrantSchema.refine(
  (grant) => grant.recipientUserId !== null || grant.recipientEmail !== null,
);
export type ListedGrant = z.infer<typeof ListedGrantSchema>;

// A share link's own grant. It names nobody: whoever holds the link is one
// editor, the link. `ended` is a revoked link, kept only when it wrote a
// Collection's automations.yaml directly (ADR 0013), so the reach check can
// still hold what it may have written. `automationsGeneration` is the newest
// grant generation it wrote one under, or null.
const ListedLinkSchema = z
  .object({
    grant: GrantSchema.refine(
      (grant) => grant.recipientUserId === null && grant.recipientEmail === null,
    ),
    ended: z.boolean(),
    automationsGeneration: GENERATION.nullable(),
  })
  .refine((link) => link.automationsGeneration === null || declaresFilePaths(link.grant));

// A grant whose paths reach into a canvas folder, which leaves the canvas's
// list folders out (ADR 0023). Automations it wrote, perhaps in a folder that
// became a list after, wait for the owner once, as a former editor's do.
function reachesCanvas(grant: z.infer<typeof GrantSchema>): boolean {
  return grant.selector.kind !== "chat" && grant.selector.kind !== "workspace"
    ? grant.selector.paths.some(inCanvasFolder)
    : false;
}

// A recorded automation write requires a file scope: stored file paths, or
// a membership's whole workspace. Group paths remain historical scope when
// its channel no longer serves files.
function declaresFilePaths(grant: z.infer<typeof GrantSchema>): boolean {
  if (grant.selector.kind === "workspace") return true;
  return grant.selector.kind !== "chat" && grant.selector.paths.length > 0;
}
export type ListedLink = z.infer<typeof ListedLinkSchema>;

// A named grant that wrote a Collection's automations.yaml directly (ADR
// 0013) and can no longer edit files: revoked, or narrowed below Edit.
const FormerGrantSchema = z
  .object({ grant: ListedGrantSchema, automationsGeneration: GENERATION })
  .refine((former) => declaresFilePaths(former.grant));
export type FormerGrant = z.infer<typeof FormerGrantSchema>;

// A person's grant that was revoked without writing automations. History reads
// it to name who wrote through it, and Live Reload reads its selector to know
// which files it could once reach. A missing or damaged selector reads as
// absent, which reaches everything. Reach never reads it.
const ENDED_SELECTOR = z
  .union([
    GroupGrant.shape.selector,
    ChatGrant.shape.selector,
    FileGrant.shape.selector,
    WorkspaceGrant.shape.selector,
  ])
  .optional()
  .catch(undefined);
const EndedGrantSchema = z
  .object({ ...BASE, status: z.literal("revoked"), selector: ENDED_SELECTOR })
  .refine((grant) => grant.recipientUserId !== null || grant.recipientEmail !== null);
export type EndedGrant = z.infer<typeof EndedGrantSchema>;

// A share link that ended without writing automations. A Room reads it to
// know it was shared and until when; nothing else does.
const EndedLinkSchema = z.object({
  grantId: ID,
  generation: GENERATION,
  revokedAtMs: BASE.revokedAtMs,
  selector: ENDED_SELECTOR,
});
export type EndedLink = z.infer<typeof EndedLinkSchema>;

const ProblemSchema = z.union([
  z.object({
    kind: z.literal("damaged-share"),
    recipientEmail: z.string().min(1).max(320).nullable(),
  }),
  z.object({ kind: z.literal("damaged-link") }),
  z.object({ kind: z.literal("unusable-listing") }),
  z.object({ kind: z.literal("outdated-server") }),
]);

/**
 * What one listing found: the active grants, the share links, the named
 * grants that wrote automations and stopped editing, and the other revoked
 * named grants; or why dohc cannot use them.
 */
export type RosterListing =
  | {
      grants: ListedGrant[];
      links: ListedLink[];
      formerGrants: FormerGrant[];
      endedGrants: EndedGrant[];
      // Ended links that wrote no automations, for a Room to know it was shared.
      endedLinks?: EndedLink[];
      // The list folders inside canvas folders that the relay leaves out of a
      // canvas share, including folders that once held a list. Absent when
      // the relay didn't list them all.
      canvasListFolders?: string[];
    }
  | { grants: null; problem: Exclude<RosterProblem, { kind: "unchecked" }> };

// A copy from before links were listed has no `links`, so it reads as
// unchecked rather than as a workspace with no links.
const StoredRoster = z.union([
  z.object({
    grants: z.array(ListedGrantSchema),
    links: z.array(ListedLinkSchema),
    formerGrants: z.array(FormerGrantSchema),
    endedGrants: z.array(EndedGrantSchema),
    endedLinks: z.array(EndedLinkSchema).optional(),
    canvasListFolders: CanvasListFolders.optional(),
  }),
  z.object({ grants: z.null(), problem: ProblemSchema }),
]);

/**
 * A relay listing, or the Next a person needs when the relay did not answer.
 * `partial` is true when the relay answered one request of the listing and
 * then stopped answering, so the relay was up.
 */
export type RosterAnswer =
  | { kind: "answered"; listing: RosterListing }
  | { kind: "unanswered"; next: string; partial: boolean };

export const UNUSABLE_ROSTER: RosterAnswer = {
  kind: "answered",
  listing: { grants: null, problem: { kind: "unusable-listing" } },
};

function answered(listing: RosterListing): RosterAnswer {
  return { kind: "answered", listing };
}

function isFileGrant(grant: ListedGrant): grant is z.infer<typeof FileGrant> {
  return grant.selector.kind === undefined;
}

function isGroupGrant(grant: ListedGrant): grant is z.infer<typeof GroupGrant> {
  return grant.selector.kind === "group";
}

function isWorkspaceGrant(grant: ListedGrant): grant is z.infer<typeof WorkspaceGrant> {
  return grant.selector.kind === "workspace";
}

function rosterGrantOf(grant: ListedGrant): RosterGrant {
  const recipient = {
    grantId: grant.grantId,
    recipientUserId: grant.recipientUserId,
    recipientEmail: grant.recipientEmail,
  };
  if (isFileGrant(grant)) {
    const { paths, versionId } = grant.selector;
    const collections = sharedCollectionFolders(grant);
    return {
      ...recipient,
      files: {
        paths,
        versionId,
        access: grant.access,
        ...(collections.length ? { collections } : {}),
      },
      chat: null,
    };
  }
  // A membership reads every Group at its level, Edit for an admin, unless
  // the Group's rule sets another.
  if (isWorkspaceGrant(grant)) {
    return {
      ...recipient,
      files: { paths: [], versionId: null, memberReach: grant.memberReach, access: grant.access },
      chat: {
        kind: "groups",
        level: grant.memberReach.role === "admin" ? "edit" : grant.access,
        groups: grant.memberReach.groups,
      },
    };
  }
  // A Group's read-write edits its folder and posts in its chat. Read-only
  // views both.
  const canPost = grant.access === "read-write";
  const chat = { kind: "channel" as const, wireId: grant.selector.channelWireId, canPost };
  if (isGroupGrant(grant)) {
    if (grant.fileScope === "not-served") return { ...recipient, files: null, chat: null };
    return {
      ...recipient,
      files: { paths: grant.selector.paths, versionId: null, access: canPost ? "edit" : "view" },
      chat,
    };
  }
  return { ...recipient, files: null, chat };
}

const RecipientEmail = z.object({ recipientEmail: z.string().min(1).max(320) });
const RowWorkspace = z.object({ workspaceId: z.string() });
const RowState = z.object({
  revokedAtMs: z.number().nullable(),
  principalKind: z.enum(["user", "email", "link"]),
  automationsGeneration: GENERATION.nullable(),
});
const LinkRow = z.object({
  subjectName: DISPLAY.subjectName,
  sharerName: DISPLAY.sharerName,
  shareId: ID,
  generation: GENERATION,
  grantId: z.unknown(),
  status: z.enum(["active", "revoked"]),
  revokedAtMs: z.unknown().optional(),
  selector: z.unknown(),
  access: z.unknown(),
  fileScope: z.enum(["served", "not-served"]).optional(),
  automationsGeneration: GENERATION.nullable(),
  dependents: z.array(
    z.object({
      grantId: z.unknown(),
      recipientUserId: z.unknown(),
      recipientEmail: z.unknown(),
      access: z.unknown(),
      generation: GENERATION,
    }),
  ),
});

const GrantedPage = z.object({
  ...GRANTER_DISPLAY,
  granted: z.array(z.unknown()),
  nextCursor: z.string().min(1).max(1024).optional(),
});

const LinkPage = z.object({
  links: z.array(z.unknown()),
  nextCursor: z.string().min(1).max(1024).optional(),
});

// The parsed granted rows for the requested workspace.
// Every row must belong to the requested workspace. A revoked grant that
// wrote automations stays as a former editor. Other revoked named grants
// stay only for History.
function grantedListing(
  workspaceId: string,
  rows: readonly unknown[],
):
  | { grants: ListedGrant[]; formerGrants: FormerGrant[]; endedGrants: EndedGrant[] }
  | Extract<RosterListing, { grants: null }> {
  const grants: ListedGrant[] = [];
  const formerGrants: FormerGrant[] = [];
  const endedGrants: EndedGrant[] = [];
  for (const row of rows) {
    const where = RowWorkspace.safeParse(row);
    if (!where.success || where.data.workspaceId !== workspaceId) {
      return { grants: null, problem: { kind: "unusable-listing" } };
    }
    if (row !== null && typeof row === "object" && !("automationsGeneration" in row)) {
      return { grants: null, problem: { kind: "outdated-server" } };
    }
    const state = RowState.safeParse(row);
    if (state.success && state.data.principalKind === "link") continue;
    const generation = state.success ? state.data.automationsGeneration : null;
    const revoked = state.success && state.data.revokedAtMs !== null;
    if (revoked && generation === null) {
      const ended = EndedGrantSchema.safeParse(row);
      if (!ended.success) return { grants: null, problem: { kind: "unusable-listing" } };
      endedGrants.push(ended.data);
      continue;
    }
    const grant = ListedGrantSchema.safeParse(row);
    if (
      !state.success ||
      !grant.success ||
      (generation !== null && !declaresFilePaths(grant.data))
    ) {
      const email = RecipientEmail.safeParse(row);
      return {
        grants: null,
        problem: {
          kind: "damaged-share",
          recipientEmail: email.success ? email.data.recipientEmail : null,
        },
      };
    }
    if (grant.data.status !== (revoked ? "revoked" : "active"))
      return { grants: null, problem: { kind: "unusable-listing" } };
    if (!revoked) grants.push(grant.data);
    // A folder rule can lower a member's reach while the grant stays Edit, so
    // such a member who wrote automations is also checked as a former editor.
    const files = rosterGrantOf(grant.data).files;
    const lowered =
      files?.memberReach?.role === "member" &&
      files.memberReach.rules.some(([, level]) => level !== "edit");
    if (
      generation !== null &&
      (revoked || files?.access !== "edit" || lowered || reachesCanvas(grant.data))
    ) {
      formerGrants.push({ grant: grant.data, automationsGeneration: generation });
    }
  }
  return { grants, formerGrants, endedGrants };
}

// Retain every active link for Access. Automation reach applies its own Edit rules.
function linkListing(
  links: readonly unknown[],
  granter: Pick<ListedGrant, "granterUserId" | "granterEmail">,
): RosterListing {
  const grants: ListedGrant[] = [];
  const listed: ListedLink[] = [];
  const endedLinks: EndedLink[] = [];
  const damaged = { grants: null, problem: { kind: "damaged-link" } } as const;
  for (const value of links) {
    // A relay from before links reported their automations writes leaves
    // the field out. Ending the link would not help; updating the relay does.
    if (value !== null && typeof value === "object" && !("automationsGeneration" in value)) {
      return { grants: null, problem: { kind: "outdated-server" } };
    }
    const link = LinkRow.safeParse(value);
    if (!link.success) return damaged;
    const ended = link.data.status !== "active";
    const wroteAutomations = link.data.automationsGeneration !== null;
    if (ended && !wroteAutomations) {
      const endedLink = EndedLinkSchema.safeParse(link.data);
      if (!endedLink.success) return damaged;
      endedLinks.push(endedLink.data);
      continue;
    }
    const own = ListedLinkSchema.safeParse({
      grant: { ...link.data, ...granter, recipientUserId: null, recipientEmail: null },
      ended,
      automationsGeneration: link.data.automationsGeneration,
    });
    if (!own.success) return damaged;
    listed.push(own.data);
    if (ended) continue;
    for (const dependent of link.data.dependents) {
      const grant = ListedGrantSchema.safeParse({
        ...link.data,
        ...dependent,
        ...granter,
        status: "active",
        selector: link.data.selector,
      });
      if (!grant.success) return damaged;
      grants.push(grant.data);
    }
  }
  return {
    grants,
    links: listed,
    formerGrants: [],
    endedGrants: [],
    ...(endedLinks.length > 0 ? { endedLinks } : {}),
  };
}

const byGrantId = (left: { grantId: string }, right: { grantId: string }) =>
  left.grantId < right.grantId ? -1 : left.grantId > right.grantId ? 1 : 0;

/**
 * Lists the roster for one workspace from the relay: the owner's granted
 * rows, and the dependents of the owner's share links. `get` sends one GET
 * with the owner's session and throws only when no response arrives.
 *
 * Every active share link is on the roster, as one editor keyed by its
 * grant, even before anyone opens it: an Edit link can change a Collection's
 * own files (ADR 0013). A dependent is a person who opened a link in dohc.
 * The relay lets a dependent with Edit send change proposals, so the roster
 * lists dependents like named grants, apart from their link.
 *
 * The first pages of the shares and links and the canvas list folders are
 * asked for together, then read in that order. Damage or a refusal decides
 * the listing once read, whatever happens to the requests after it.
 */
/**
 * A relay response for `listRosterGrants`. A body cut off after the headers
 * throws, as no answer. A whole body that isn't JSON reads as undefined.
 */
export async function rosterResponse(
  response: Response,
): Promise<{ status: number; body: unknown }> {
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: undefined };
  }
}

export async function listRosterGrants(
  workspaceId: string,
  get: (path: string) => Promise<{ status: number; body: unknown }>,
): Promise<RosterAnswer> {
  const send = (path: string) => {
    const sent = get(path);
    // An answer decided before this one is read leaves its failure unread.
    sent.catch(() => undefined);
    return sent;
  };
  const sharesPath = `/sync/shares?workspaceId=${encodeURIComponent(workspaceId)}`;
  const linksPath = `/sync/${encodeURIComponent(workspaceId)}/shares/links`;
  const firstShares = send(sharesPath);
  const firstLinks = send(linksPath);
  const sentFolders = send(`/sync/${encodeURIComponent(workspaceId)}/webhooks`);
  // True once an answer is read, not when it arrives.
  let partial = false;
  const noAnswer = (next: string) =>
    ({ ok: false, answer: { kind: "unanswered", next, partial } }) as const;
  // The relay's response, or no answer. With `refusals`, the relay's own 503
  // is a response.
  async function ask(
    sent: ReturnType<typeof get>,
    refusals = false,
  ): Promise<
    { ok: true; response: { status: number; body: unknown } } | { ok: false; answer: RosterAnswer }
  > {
    let response: { status: number; body: unknown };
    try {
      response = await sent;
    } catch {
      return noAnswer("Check your connection, then try again.");
    }
    if (response.status === 401) return noAnswer("Sign in again, then try again.");
    const refused =
      refusals && response.status === 503 && RelayRefusal.safeParse(response.body).success;
    if (response.status === 408 || response.status === 429 || (response.status >= 500 && !refused))
      return noAnswer("Your server is not answering. Try again later.");
    return { ok: true, response };
  }
  async function read(
    sent: ReturnType<typeof get>,
  ): Promise<{ ok: true; body: unknown } | { ok: false; answer: RosterAnswer }> {
    const asked = await ask(sent);
    if (!asked.ok) return asked;
    const { status, body } = asked.response;
    if (status < 200 || status >= 300) return { ok: false, answer: UNUSABLE_ROSTER };
    partial = true;
    return { ok: true, body };
  }

  const grants: ListedGrant[] = [];
  const formerGrants: FormerGrant[] = [];
  const endedGrants: EndedGrant[] = [];
  const grantedCursors = new Set<string>();
  let granter: Pick<ListedGrant, "granterUserId" | "granterEmail"> | undefined;
  let grantedCursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === MAX_INVENTORY_PAGES) return UNUSABLE_ROSTER;
    const shares = await read(
      grantedCursor === undefined
        ? firstShares
        : send(`${sharesPath}&cursor=${encodeURIComponent(grantedCursor)}`),
    );
    if (!shares.ok) return shares.answer;
    const body = GrantedPage.safeParse(shares.body);
    if (!body.success) return UNUSABLE_ROSTER;
    granter = { granterUserId: body.data.granterUserId, granterEmail: body.data.granterEmail };
    const granted = grantedListing(workspaceId, body.data.granted);
    if (granted.grants === null) return answered(granted);
    grants.push(...granted.grants);
    formerGrants.push(...granted.formerGrants);
    endedGrants.push(...granted.endedGrants);
    grantedCursor = body.data.nextCursor;
    if (grantedCursor === undefined) break;
    if (grantedCursors.has(grantedCursor)) return UNUSABLE_ROSTER;
    grantedCursors.add(grantedCursor);
  }
  if (!granter) return UNUSABLE_ROSTER;
  // The links can answer from before a person moved from a link to a named
  // share that the shares already give. Nobody moves back.
  const named = new Set(
    [...grants, ...endedGrants, ...formerGrants.map(({ grant }) => grant)].map(
      ({ grantId }) => grantId,
    ),
  );
  const links: ListedLink[] = [];
  const endedLinks: EndedLink[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === MAX_INVENTORY_PAGES) return UNUSABLE_ROSTER;
    const answer = await read(
      cursor === undefined ? firstLinks : send(`${linksPath}?cursor=${encodeURIComponent(cursor)}`),
    );
    if (!answer.ok) return answer.answer;
    const body = LinkPage.safeParse(answer.body);
    if (!body.success) return UNUSABLE_ROSTER;
    const linked = linkListing(body.data.links, granter);
    if (linked.grants === null) return answered(linked);
    grants.push(...linked.grants.filter(({ grantId }) => !named.has(grantId)));
    links.push(...linked.links);
    endedLinks.push(...(linked.endedLinks ?? []));
    cursor = body.data.nextCursor;
    if (cursor === undefined) break;
    if (cursors.has(cursor)) return UNUSABLE_ROSTER;
    cursors.add(cursor);
  }
  // The canvas list folders, from the owner's webhook listing. The shares
  // answered, so one that gets no answer makes the roster unknown until a
  // listing answers. It counts against the owner's webhook-management rate
  // limit, so a 429 is no answer.
  const folders = await ask(sentFolders, true);
  if (!folders.ok) return folders.answer;
  const canvasListFolders = canvasListFoldersIn(folders.response);
  return answered({
    grants: grants.sort(byGrantId),
    links: links.sort((left, right) => byGrantId(left.grant, right.grant)),
    formerGrants: formerGrants.sort((left, right) => byGrantId(left.grant, right.grant)),
    endedGrants: endedGrants.sort(byGrantId),
    ...(endedLinks.length > 0 ? { endedLinks: endedLinks.sort(byGrantId) } : {}),
    ...(canvasListFolders ? { canvasListFolders } : {}),
  });
}

// The canvas list folders an answer gives, or null when it doesn't give them
// all, as an older server or one past the bound doesn't. Their absence only
// keeps every list reached. A server without incoming webhooks gives them
// with its 503.
function canvasListFoldersIn(response: { status: number; body: unknown }): string[] | null {
  if (response.status !== 200 && response.status !== 503) return null;
  const parsed = z.object({ canvasListFolders: CanvasListFolders }).safeParse(response.body);
  return parsed.success ? parsed.data.canvasListFolders : null;
}

/** A saved listing as this build reads it, or null when it cannot. */
export function readStoredRoster(listing: unknown): RosterListing | null {
  const stored = StoredRoster.safeParse(listing);
  return stored.success ? stored.data : null;
}

export function ownerRoster(ownerUserId: string, listing: unknown, next: string): ReachRoster {
  const stored = readStoredRoster(listing);
  if (stored === null) return { kind: "unknown", problem: { kind: "unchecked", next: next } };
  if (stored.grants === null) return { kind: "unknown", problem: stored.problem };
  const links = stored.links;
  return {
    kind: "owner",
    ownerUserId,
    grants: [
      ...stored.grants,
      ...links.filter((link) => !link.ended).map((link) => link.grant),
    ].map(rosterGrantOf),
    formerEditors: [
      ...stored.formerGrants.flatMap(({ grant, automationsGeneration }) =>
        formerEditorOf(grant, automationsGeneration, "person"),
      ),
      ...links.flatMap(formerLinkOf),
    ],
    ...(stored.canvasListFolders ? { canvasListFolders: stored.canvasListFolders } : {}),
  };
}

// A grant that wrote automations directly, as the former editor it was: the
// stored file paths it covered, even when a Group no longer serves them.
function formerEditorOf(
  grant: ListedGrant | ListedLink["grant"],
  generation: number,
  holder: FormerEditor["holder"],
): FormerEditor[] {
  if (grant.selector.kind === "chat") return [];
  const files =
    grant.selector.kind === "workspace"
      ? {
          paths: [],
          versionId: null,
          memberReach: "memberReach" in grant ? grant.memberReach : undefined,
        }
      : { paths: grant.selector.paths, versionId: grant.selector.versionId };
  return [
    {
      grantId: grant.grantId,
      generation,
      holder,
      recipientEmail: grant.recipientEmail,
      files,
    },
  ];
}

// A link that wrote automations directly and can no longer edit files.
function formerLinkOf(link: ListedLink): FormerEditor[] {
  const generation = link.automationsGeneration;
  if (generation === null) return [];
  if (
    !link.ended &&
    rosterGrantOf(link.grant).files?.access === "edit" &&
    !reachesCanvas(link.grant)
  )
    return [];
  return formerEditorOf(link.grant, generation, "link");
}
