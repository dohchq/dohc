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
import { getBlobWithin } from "./storage/blobs";
import type { StorageContext } from "./storage/context";
import { currentMainMoment, mainFileChanges, type FileVersion } from "./storage/objectIndex";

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

/** Everyone a moment records, once each. */
const recordedBy = (
  storage: StorageContext,
  ownerId: string,
  moment: { authors: unknown; admitted: boolean },
): Map<string, By | null> =>
  new Map(
    authorsOf(
      storage,
      ownerId,
      Array.isArray(moment.authors) ? moment.authors : [],
      moment.admitted,
    ).map(({ who, by }) => [who, by]),
  );

/**
 * The latest change to a file the owner's canvas places, and who made it when the record names one author. The owner's
 * own part gives way to anyone else's, so an agent's work on a page the owner also edited still names the agent.
 */
export function phoneFileChange(
  storage: StorageContext,
  input: { workspaceId: string; userId: string; path: string; objectId: string },
): { currentChange?: FileChange } {
  const moment = currentMainMoment(storage, input.workspaceId, input.objectId);
  // The caller judged this path. A moment that put the file elsewhere isn't the one it judged.
  if (moment === null || moment.path !== input.path) return {};
  const authors = recordedBy(storage, input.userId, moment);
  if (authors.size > 1) authors.delete(input.userId);
  const [by] = authors.values();
  return { currentChange: { id: moment.momentId, ...(authors.size === 1 && by ? { by } : {}) } };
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
  storage: StorageContext,
  workspaceId: string,
  before: FileVersion | null,
  after: FileVersion,
): FileComparison {
  const { displayKind } = fileKindForPath(after.path);
  if (displayKind === "drawing" || /(?:^|\/)collection\.yaml$/u.test(after.path))
    return { kind: "unsupported" };
  if (before === null) return { kind: "not-kept" };
  const texts: string[] = [];
  for (const { blobSha256: sha256, byteLength } of [before, after]) {
    const maxBytes = PHONE_FILE_CHANGES_TEXT_MAX_BYTES;
    const blob = getBlobWithin(storage, { workspaceId, sha256, maxBytes });
    // A file stored in parts has no blob of its own, and is always over the limit.
    if (!blob)
      return byteLength && byteLength > maxBytes
        ? { kind: "too-large", limitBytes: maxBytes, actualBytes: byteLength }
        : { kind: "not-kept" };
    if (!blob.bytes)
      return { kind: "too-large", limitBytes: maxBytes, actualBytes: blob.byteLength };
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blob.bytes);
      if (text.includes("\0")) return { kind: "binary" };
      texts.push(text);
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
  const context = storage as StorageContext;
  const found = mainFileChanges(context, { workspaceId, ...parseArgs(input.args) });
  if (found === null || !shown(found.now.path))
    return phoneWire("fileChanges", { ok: false, refusal: "missing" });
  const { now, moments } = found;
  const before = found.before && shown(found.before.path) ? found.before : null;
  const listed = (before ? moments : moments.slice(0, 1))
    .slice(0, PHONE_FILE_CHANGES_MAX)
    .filter((moment) => shown(moment.path));
  return phoneWire("fileChanges", {
    ok: true,
    path: now.path,
    since: before && { atMs: before.recordedAtMs },
    changes: listed.map((moment) => {
      const by = [...recordedBy(context, userId, moment).values()];
      return {
        id: moment.momentId,
        atMs: moment.recordedAtMs,
        // With no one recorded there is nobody to list.
        by: by.some((author) => author !== null) ? by : [],
      };
    }),
    more: before === null || listed.length < moments.length,
    clashed: found.clashed,
    ...(before && before.path !== now.path ? { renamedFrom: before.path } : {}),
    comparison: compare(context, workspaceId, before, now),
  });
}
