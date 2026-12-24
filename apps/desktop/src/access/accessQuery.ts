import { createHash } from "node:crypto";
import { z } from "zod";
import {
  sharedCollectionFolders,
  sharedCollectionOf,
  visibleSharePath,
} from "@dohc/security-contract/share-selector";
import {
  AccessShareRow,
  type AccessAnswer,
  type AccessObjectRef,
} from "@dohc/workspace-contracts/access";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import type { RosterObservation } from "../automations/shareRoster";
import type { ReceivedObservation } from "../workspaces/receivedShareStore";

const Cursor = z
  .object({
    version: z.literal(1),
    query: z.string().regex(/^[a-f0-9]{64}$/),
    after: z.string().max(1024),
  })
  .strict();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const key = (row: AccessShareRow) => `${row.shareId}\0${row.grantId}\0${row.via}`;
const version = (id: string | null) => id ?? "main";

export function encodeAccessCursor(query: string, after: string): string {
  return Buffer.from(JSON.stringify({ version: 1, query, after })).toString("base64url");
}
export function decodeAccessCursor(cursor: string, query: string): string | null {
  try {
    const decoded = Cursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return decoded.query === query ? decoded.after : null;
  } catch {
    return null;
  }
}

export type AccessRosterObservation = RosterObservation & {
  unknownReason?: NonNullable<AccessAnswer["unknownReason"]>;
  visibility?: "hidden";
};

export function unknownAccess(
  ref: AccessObjectRef | null,
  ...cause:
    | [
        unknownReason: NonNullable<AccessAnswer["unknownReason"]>,
        visibility?: "visible" | "unknown",
      ]
    | [unknownReason: null, visibility: "hidden" | "missing"]
): AccessAnswer {
  const [unknownReason, visibility = "unknown"] = cause;
  return {
    ref,
    rows: [],
    visibility,
    unknownReason,
    coverage: { kind: "unavailable", complete: false, observation: "interval" },
    checkedAtMs: null,
    freshness: "unknown",
    nextCursor: null,
  };
}

export function accessPage<Row>(
  rows: readonly Row[],
  rowKey: (row: Row) => string,
  query: string,
  cursor?: string,
): { rows: Row[]; nextCursor: string | null } | null {
  let after = "";
  if (cursor !== undefined) {
    const decoded = decodeAccessCursor(cursor, query);
    if (decoded === null) return null;
    after = decoded;
  }
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rowKey(rows[mid]!) <= after) lo = mid + 1;
    else hi = mid;
  }
  const selected = rows.slice(lo, lo + 100);
  return {
    rows: selected,
    nextCursor:
      lo + selected.length < rows.length
        ? encodeAccessCursor(query, rowKey(selected.at(-1)!))
        : null,
  };
}

function withoutCanvasRooms(rows: readonly AccessShareRow[]): AccessShareRow[] {
  const rooms = new Set(rows.flatMap((row) => (row.roomShareId ? [row.roomShareId] : [])));
  return rooms.size === 0 ? [...rows] : rows.filter((row) => !rooms.has(row.shareId));
}

const byKey = (a: AccessShareRow, b: AccessShareRow) =>
  key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/**
 * A parsed observation owns one index. Queries walk slash-delimited ancestors, not all grants.
 * `members` are the owner's workspace memberships: they reach every tracked file on main, and
 * the Members page lists them, not the Sharing list.
 */
export function createAccessIndex(
  input: readonly AccessShareRow[],
  members: readonly AccessShareRow[] = [],
) {
  const rows = [...input].sort(byKey);
  const memberRows = members.filter((row) => row.status === "active");
  const fingerprint = digest(JSON.stringify([rows, memberRows]));
  const paths = new Map<string, AccessShareRow[]>(),
    whole = new Map<string, AccessShareRow[]>(),
    chats = new Map<string, AccessShareRow[]>();
  function add(map: Map<string, AccessShareRow[]>, id: string, row: AccessShareRow) {
    const bucket = map.get(id);
    if (bucket) bucket.push(row);
    else map.set(id, [row]);
  }
  for (const row of rows) {
    const selector = row.selector;
    // A membership covers another workspace, never a path or chat of this one.
    if (!selector || row.status !== "active" || selector.kind === "workspace") continue;
    if (selector.kind === "chat" || selector.kind === "group")
      add(chats, selector.channelWireId, row);
    if (selector.kind === "chat" || (selector.kind === "group" && row.fileScope !== "served"))
      continue;
    if (selector.paths.length === 0) add(whole, version(selector.versionId), row);
    for (const path of [...selector.paths, ...sharedCollectionFolders(row)])
      add(paths, `${version(selector.versionId)}\0${path}`, row);
  }
  const matched = new Map<string, AccessShareRow[]>();
  return {
    rows,
    fingerprint,
    forPath(input: { versionId: string | null; path: string }): AccessShareRow[] {
      const cacheKey = `${version(input.versionId)}\0${input.path}`;
      const cached = matched.get(cacheKey);
      if (cached) return cached;
      // Use the relay's matcher to enforce its tracked/secret path boundary even for whole-version grants.
      if (
        visibleSharePath({ paths: [], versionId: version(input.versionId) }, input.path) !==
        input.path
      )
        return [];
      const found = new Map<string, AccessShareRow>();
      const collect = (bucket: readonly AccessShareRow[] | undefined) => {
        for (const row of bucket ?? []) {
          const selector = row.selector;
          if (!selector || selector.kind === "chat" || selector.kind === "workspace") continue;
          const collectionFolders = sharedCollectionFolders(row);
          // An ended list inside the canvas's own folder isn't part of the canvas either.
          const ended = row.endedCollections?.some((folder) => input.path.startsWith(`${folder}/`));
          if (
            (ended
              ? sharedCollectionOf(collectionFolders, input.path)
              : visibleSharePath({ ...selector, collectionFolders }, input.path)) !== null
          )
            found.set(key(row), row);
        }
      };
      collect(whole.get(version(input.versionId)));
      if (version(input.versionId) === "main")
        for (const row of memberRows) found.set(key(row), row);
      let path = input.path;
      while (path) {
        collect(paths.get(`${version(input.versionId)}\0${path}`));
        const slash = path.lastIndexOf("/");
        if (slash < 0) break;
        path = path.slice(0, slash);
      }
      const result = [...found.values()].sort(byKey);
      if (matched.size === 256) matched.delete(matched.keys().next().value!);
      matched.set(cacheKey, result);
      return result;
    },
    /** `members` when the chat is an ordinary Group of this workspace, which every member reaches. */
    forChat(channelWireId: string, members = false): AccessShareRow[] {
      const shared = chats.get(channelWireId) ?? [];
      return members && memberRows.length ? [...shared, ...memberRows].sort(byKey) : shared;
    },
  };
}

function grantedRows(listing: RosterListing): {
  rows: AccessShareRow[];
  members: AccessShareRow[];
} {
  if (listing.grants === null) return { rows: [], members: [] };
  const linkShares = new Set(listing.links.map((link) => link.grant.shareId));
  const rows = new Map<string, AccessShareRow>();
  const members: AccessShareRow[] = [];
  const isMembership = (grant: object) =>
    "selector" in grant && (grant.selector as { kind?: unknown } | null)?.kind === "workspace";
  const add = (grant: object, via: AccessShareRow["via"]) => {
    // A workspace membership is listed on the Members page, not as a share.
    if (isMembership(grant)) return;
    const row = AccessShareRow.parse({ ...grant, kind: "share", via });
    if (!rows.has(key(row))) rows.set(key(row), row);
  };
  for (const grant of listing.grants) {
    if (isMembership(grant))
      members.push(AccessShareRow.parse({ ...grant, kind: "share", via: "named" }));
    else add(grant, linkShares.has(grant.shareId) ? "dependent" : "named");
  }
  for (const link of listing.links)
    add({ ...link.grant, status: link.ended ? "revoked" : link.grant.status }, "link");
  for (const former of listing.formerGrants)
    add(former.grant, linkShares.has(former.grant.shareId) ? "dependent" : "named");
  for (const ended of listing.endedGrants) add({ ...ended, selector: null, access: null }, "named");
  return { rows: [...rows.values()], members };
}

/** Who the shares in one listing let open each path. A path needs no file there. */
export function grantedIndex(listing: RosterListing) {
  if (listing.grants === null) throw new Error("This listing says nothing about who has a share.");
  const { rows, members } = grantedRows(listing);
  return createAccessIndex(rows, members);
}

function receivedRows(observation: ReceivedObservation, recipientUserId: string): AccessShareRow[] {
  if (!observation.inventory) return [];
  return [
    ...observation.inventory.received.map((row) =>
      AccessShareRow.parse({
        ...row,
        kind: "share",
        via: "received",
        status: "damaged" in row ? "damaged" : "active",
        recipientUserId,
        recipientEmail: null,
        access: "damaged" in row ? null : row.access,
        subjectName: row.subjectName ?? null,
        sharerName: row.sharerName ?? null,
      }),
    ),
    ...observation.inventory.removed.map((row) =>
      AccessShareRow.parse({
        ...row,
        kind: "share",
        via: "received",
        status: "removed",
        removalMessage: row.message,
        granterUserId: null,
        granterEmail: null,
        recipientUserId,
        recipientEmail: null,
        subjectName: null,
        sharerName: null,
        selector: null,
        access: null,
        generation: null,
      }),
    ),
  ];
}

export function createAccessQuery() {
  const granted = new WeakMap<RosterListing, ReturnType<typeof createAccessIndex>>();
  const received = new WeakMap<
    NonNullable<ReceivedObservation["inventory"]>,
    Map<string, ReturnType<typeof createAccessIndex>>
  >();
  function indexFor(
    observation: AccessRosterObservation | ReceivedObservation,
    recipientUserId: string,
  ) {
    if ("listing" in observation) {
      if (!observation.listing || observation.listing.grants === null) return null;
      let index = granted.get(observation.listing);
      if (!index) {
        index = grantedIndex(observation.listing);
        granted.set(observation.listing, index);
      }
      return index;
    }
    if (!observation.inventory) return null;
    let accounts = received.get(observation.inventory);
    if (!accounts) {
      accounts = new Map();
      received.set(observation.inventory, accounts);
    }
    let index = accounts.get(recipientUserId);
    if (!index) {
      index = createAccessIndex(receivedRows(observation, recipientUserId));
      accounts.set(recipientUserId, index);
    }
    return index;
  }
  return {
    answer(input: {
      observation: AccessRosterObservation | ReceivedObservation;
      recipientUserId: string;
      cursorScope: string;
      ref: AccessObjectRef | null;
      coverage: "granted" | "received-own-grant" | "received-account";
      shareId?: string;
      shareRoot?: boolean;
      members?: boolean;
      cursor?: string;
    }): AccessAnswer {
      if ("listing" in input.observation && input.observation.visibility === "hidden")
        return unknownAccess(input.ref, null, "hidden");
      const index = indexFor(input.observation, input.recipientUserId);
      if (!index) {
        const reason =
          "listing" in input.observation
            ? (input.observation.unknownReason ??
              (input.observation.listing ? "unreadable" : "not-listed-yet"))
            : "not-listed-yet";
        return unknownAccess(input.ref, reason, input.ref === null ? "unknown" : "visible");
      }
      let rows = input.shareRoot
        ? index.rows
        : input.ref?.kind === "path"
          ? index.forPath(input.ref)
          : input.ref?.kind === "chat"
            ? index.forChat(input.ref.channelWireId, input.members)
            : index.rows;
      if (input.shareId) {
        const matching = new Set(rows.map(key));
        // Inside a joined workspace, its membership reaches every tracked file on main.
        const ref = input.ref;
        const membershipReaches =
          ref?.kind === "path" &&
          version(ref.versionId) === "main" &&
          visibleSharePath({ paths: [], versionId: "main" }, ref.path) === ref.path;
        rows = index.rows.filter(
          (row) =>
            row.shareId === input.shareId &&
            (matching.has(key(row)) ||
              row.status === "removed" ||
              row.status === "damaged" ||
              (membershipReaches && row.status === "active" && row.selector?.kind === "workspace")),
        );
      }
      const query = digest(
        JSON.stringify([
          index.fingerprint,
          input.cursorScope,
          input.ref,
          input.coverage,
          input.shareId,
          input.shareRoot,
          input.members,
        ]),
      );
      // A received canvas and its Room are one thing shared: the Room's row
      // folds into the canvas's before paging, so neither page shows it alone.
      if (input.coverage === "received-account" && input.ref === null && !input.shareId)
        rows = withoutCanvasRooms(rows);
      const page = accessPage(rows, key, query, input.cursor);
      if (!page) return unknownAccess(input.ref, "changed");
      return {
        ref: input.ref,
        ...page,
        visibility: "visible",
        unknownReason: null,
        coverage: { kind: input.coverage, complete: true, observation: "interval" },
        checkedAtMs: input.observation.checkedAtMs,
        freshness: input.observation.freshness,
      };
    },
  };
}
