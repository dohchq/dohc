import { accountDisplayNameOf } from "@dohc/security-contract/share-discussion";
import type { FileChange } from "@dohc/workspace-contracts/phone-reads";
import { accountName } from "./storage/accountNames";
import type { StorageContext } from "./storage/context";
import { latestMainMoment } from "./storage/objectIndex";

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
