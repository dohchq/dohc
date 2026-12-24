import type { FileChange } from "@dohc/workspace-contracts/phone-reads";
import { accountName } from "./storage/accountNames";
import type { StorageContext } from "./storage/context";
import { latestMainMoment } from "./storage/objectIndex";

type By = NonNullable<FileChange["by"]>;

const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/**
 * One recorded author as the workspace's owner reads it, or null when the record names no one. Another person's agent
 * reads as that person, since the relay checked the person and the agent only claims its name. A link visitor's chosen
 * name is a claim too, so it is left out.
 */
function authorFor(storage: StorageContext, ownerId: string, author: unknown): By | null {
  if (author === null || typeof author !== "object") return null;
  const entry = author as Record<string, unknown>;
  const person = (userId: unknown, recorded?: unknown): By | null => {
    if (userId === ownerId) return { kind: "you" };
    const name = typeof userId === "string" ? accountName(storage, userId) : null;
    // The relay records "Unnamed" for an account that has no name.
    const shown = name ?? (recorded === "Unnamed" ? undefined : text(recorded));
    return shown === undefined ? null : { kind: "person", name: shown };
  };
  switch (entry.kind) {
    case "human":
      // Only the relay's own snapshot of a live edit carries the name.
      return person(entry.humanId, entry.humanName);
    case "named":
      return person(entry.userId);
    case "agent": {
      if (entry.onBehalfOf !== undefined && entry.onBehalfOf !== ownerId)
        return person(entry.onBehalfOf);
      const name = text(entry.agentName);
      return {
        kind: "agent",
        ...(name === undefined ? {} : { name }),
        ...(entry.onBehalfOf === ownerId ? { yours: true } : {}),
      };
    }
    case "automation": {
      const { run } = (entry.attribution ?? {}) as { run?: { automationName?: unknown } };
      const name = text(run?.automationName);
      return { kind: "automation", ...(name === undefined ? {} : { name }) };
    }
    case "link":
    case "public":
      return { kind: "link" };
    default:
      return null;
  }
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
    recorded.map((author) => {
      const by = authorFor(storage, input.userId, author);
      return [JSON.stringify(by), by] as const;
    }),
  );
  if (authors.size > 1) authors.delete(JSON.stringify({ kind: "you" }));
  const [by] = authors.values();
  return { change: { id: moment.momentId, ...(authors.size === 1 && by ? { by } : {}) } };
}
