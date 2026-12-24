import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  PHONE_FILE_CHANGES_MAX,
  PHONE_FILE_CHANGES_TEXT_MAX_BYTES,
  phoneWire,
  type FileChange,
  type FileComparison,
} from "@dohc/workspace-contracts/phone-reads";
import { pathShown } from "./accountFeed";
import { badRequest } from "./errors";
import type { SyncRelayStorage } from "./storage";
import { accountName } from "./storage/accountNames";
import type { StorageContext } from "./storage/context";
import {
  latestMainMoment,
  mainMoment,
  mainMomentsAfter,
  objectMoment,
} from "./storage/objectIndex";
import type { ObjectMomentRow } from "./storage/types";

type By = NonNullable<FileChange["by"]>;
type Entry = Record<string, unknown>;

/** Who one recorded author is, as an identity to tell authors apart by, and as the workspace's owner reads it. */
interface Author {
  readonly who: string;
  readonly by: By | null;
}
const UNKNOWN: Author = { who: "", by: null };

/**
 * Each recorded author as the owner reads it. Another person's agent reads as that person, whose account the relay
 * checked, because an agent only claims its own name; one the relay didn't record itself reads as no one. A link
 * visitor's chosen name is a claim too, so it is left out.
 */
function authorsOf(
  storage: StorageContext,
  ownerId: string,
  recorded: readonly unknown[],
  admitted: boolean,
): Author[] {
  const entries = recorded.map((author) =>
    author !== null && typeof author === "object" ? (author as Entry) : {},
  );
  const person = (userId: unknown): Author => {
    if (typeof userId !== "string") return UNKNOWN;
    if (userId === ownerId) return { who: userId, by: { kind: "you" } };
    const beside = admitted
      ? entries.find((entry) => entry.kind === "human" && entry.humanId === userId)
      : undefined;
    // The relay records "Unnamed" for an account that has no name.
    const kept = beside?.humanName === "Unnamed" ? null : accountDisplayNameOf(beside?.humanName);
    const name = accountName(storage, userId) ?? kept;
    return { who: userId, by: name === null ? null : { kind: "person", name } };
  };
  return entries.map((entry): Author => {
    switch (entry.kind) {
      case "human":
        return person(entry.humanId);
      case "named":
        return person(entry.userId);
      case "agent": {
        const { onBehalfOf } = entry;
        if (onBehalfOf !== undefined && onBehalfOf !== ownerId) {
          if (!admitted) return UNKNOWN;
          return entries.some((one) => one.kind === "link" && one.publicPrincipalId === onBehalfOf)
            ? { who: `link:${String(onBehalfOf)}`, by: { kind: "link" } }
            : person(onBehalfOf);
        }
        const name = accountDisplayNameOf(entry.agentName);
        return {
          who: `agent:${String(entry.agentId)}`,
          by: {
            kind: "agent",
            ...(name === null ? {} : { name }),
            ...(onBehalfOf === ownerId ? { yours: true } : {}),
          },
        };
      }
      case "automation": {
        const { run } = (entry.attribution ?? {}) as { run?: { automationName?: unknown } };
        const name = accountDisplayNameOf(run?.automationName);
        return {
          who: `automation:${String(entry.automationId)}`,
          by: { kind: "automation", ...(name === null ? {} : { name }) },
        };
      }
      case "link":
      case "public":
        return {
          who: `link:${String(entry.publicPrincipalId ?? entry.principalId)}`,
          by: { kind: "link" },
        };
      default:
        return UNKNOWN;
    }
  });
}

/**
 * The latest change to a file the owner's canvas places, and who made it when the record names one author. The owner's
 * own part gives way to anyone else's, so an agent's work on a page the owner also edited still names the agent.
 */
export function phoneFileChange(
  storage: StorageContext,
  input: { workspaceId: string; userId: string; path: string; objectId: string },
): { change?: FileChange } {
  const moment = latestMainMoment(storage, input.workspaceId, input.objectId);
  // The caller judged this path. A moment that put the file elsewhere isn't the one it judged.
  if (moment === null || moment.path !== input.path) return {};
  const recorded = Array.isArray(moment.authors) ? moment.authors : [];
  const authors = new Map(
    authorsOf(storage, input.userId, recorded, moment.admitted).map(({ who, by }) => [who, by]),
  );
  if (authors.size > 1) authors.delete(input.userId);
  const [by] = authors.values();
  return { change: { id: moment.momentId, ...(authors.size === 1 && by ? { by } : {}) } };
}

export const PHONE_FILE_CHANGES = "fileChanges";

function parseArgs(args: unknown): { objectId: string; since: string } {
  const fields = args !== null && typeof args === "object" && !Array.isArray(args) ? args : {};
  const { objectId, since } = fields as { objectId?: unknown; since?: unknown };
  const isId = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 256;
  if (!isId(objectId) || !isId(since) || Object.keys(fields).length !== 2)
    throw badRequest(
      "A file changes read takes one file's `objectId` and the change ID it is `since`.",
    );
  return { objectId, since };
}

/** A path a phone read shows. A deletion has none, which hides nothing. */
const shown = (path: string | null) =>
  path === null || (pathShown(path) && !isFolderMarkerPath(path));

function compare(
  storage: SyncRelayStorage,
  workspaceId: string,
  before: ObjectMomentRow | null,
  after: ObjectMomentRow & { path: string },
): FileComparison {
  if (
    fileKindForPath(after.path).displayKind === "drawing" ||
    /(?:^|\/)collection\.yaml$/u.test(after.path)
  )
    return { kind: "unsupported" };
  const sides = [before, after];
  if (sides.some((side) => side?.contentKind != null && side.contentKind !== "text"))
    return { kind: "binary" };
  if (sides.some((side) => (side?.byteLength ?? 0) > PHONE_FILE_CHANGES_TEXT_MAX_BYTES))
    return { kind: "too-large" };
  const texts: string[] = [];
  for (const side of sides) {
    const bytes = side?.blobSha256 ? storage.getBlob(workspaceId, side.blobSha256) : null;
    if (!bytes) return { kind: "not-kept" };
    if (bytes.byteLength > PHONE_FILE_CHANGES_TEXT_MAX_BYTES) return { kind: "too-large" };
    try {
      texts.push(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch {
      return { kind: "binary" };
    }
  }
  return { kind: "text", before: texts[0]!, after: texts[1]! };
}

/**
 * The phone's `fileChanges` read: every saved change to one file on main since the change it last showed, with everyone
 * the log records for each, and the file's text then and now. The caller has checked the sign-in, the owner and Show on
 * phone. It reads the relay's tables alone, with nothing awaited, so what that check allowed still holds. A hidden path
 * reads as a missing file, and one the file had before as a version that isn't there.
 */
export function runPhoneFileChanges(
  storage: SyncRelayStorage,
  input: { workspaceId: string; userId: string; args: unknown },
) {
  const { workspaceId, userId } = input;
  const { objectId, since } = parseArgs(input.args);
  const context = storage as StorageContext;
  const now = objectMoment(context, { workspaceId, objectId, versionId: "main" });
  const path = now?.path ?? null;
  // The file has to be the one at its path, with the text the latest moment gave it.
  if (
    now === null ||
    path === null ||
    !shown(path) ||
    storage.currentFileObjectId({ workspaceId, versionId: "main", path }) !== objectId
  )
    return phoneWire("fileChanges", { ok: false, refusal: "missing" });
  // What the file holds now, even when the log's latest moment lost to another one.
  const blobSha256 =
    storage.currentFileBlobSha256({ workspaceId, versionId: "main", path }) ?? null;
  const found = mainMoment(context, { workspaceId, objectId, momentId: since });
  const then = found && shown(found.path) ? found : null;
  const limit = then ? PHONE_FILE_CHANGES_MAX : 1;
  const later = mainMomentsAfter(context, {
    workspaceId,
    objectId,
    relaySeq: then?.relaySeq ?? -1,
    limit: limit + 1,
  });
  const listed = later.slice(0, limit).filter((moment) => shown(moment.path));
  return phoneWire("fileChanges", {
    ok: true,
    since: then && { atMs: then.recordedAtMs },
    changes: listed.map((moment) => {
      const recorded = Array.isArray(moment.authors) ? moment.authors : [];
      const authors = new Map(
        authorsOf(context, userId, recorded, moment.admitted).map(({ who, by }) => [who, by]),
      );
      return {
        id: moment.momentId,
        atMs: moment.recordedAtMs,
        by: [...authors.values()].slice(0, 64),
      };
    }),
    more: then === null || later.length > limit || listed.length < Math.min(later.length, limit),
    ...(then?.path && then.path !== path ? { renamedFrom: then.path } : {}),
    comparison: compare(storage, workspaceId, then, { ...now, path, blobSha256 }),
  });
}
