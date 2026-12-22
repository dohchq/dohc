import type { CollectionGetRecordResult } from "@dohc/workspace-contracts";
import type { RegistryEntry } from "../workspaces/registryStore";
import type { GetCollectionRecordHistoryResult } from "./bridgeContract";

type HistoryEntry = CollectionGetRecordResult["history"][number];
type Author = GetCollectionRecordHistoryResult["entries"][number]["author"];

/** How main names a record history's authors, in one workspace. */
export interface RecordHistoryAuthors {
  /** Prepare account labels together, without waiting on network I/O. */
  prepare(userIds: readonly string[]): void;
  /** An agent, by its id and the person it acted for: this computer's agent by name, any other as "Agent". */
  agent(agentId: string, onBehalfOf: string | null): string;
  /** Null for the workspace owner and device-local people, whose rows need no extra label. */
  person(userId: string): string | null;
  /** An automation's name in its Collection's automations.yaml now, or null. */
  automationName(automationId: string): string | null;
  /** Whether the person can open the run without asking the server. */
  runAvailable(automationId: string, claimId: string): Promise<boolean>;
}

/** Device-local identities stay on this computer; the owner's rows need no person label. */
export function recordHistoryPersonIsNamed(userId: string, ownerId: string | null = null): boolean {
  return !userId.startsWith("local:") && userId !== ownerId;
}

/**
 * Whether History in this workspace names the person. Pausing sync keeps the
 * owner's account. Without one, as before the first sync, an account the owner
 * has since signed out of can't be told from someone else's, so nobody is named.
 */
export function workspaceHistoryPersonIsNamed(
  userId: string,
  workspace: Pick<RegistryEntry, "remote" | "pausedRemote" | "shareView"> | null,
  localUserId: string,
): boolean {
  const remote = workspace?.remote ?? workspace?.pausedRemote;
  if (!remote && !workspace?.shareView) return false;
  return recordHistoryPersonIsNamed(userId, remote?.ownerUserId ?? localUserId);
}

/**
 * A page of record history as the record's History shows it. Each automation
 * run is looked up once, however many of the page's changes it made. The
 * Run availability uses the local cache; author labels may need a History lookup.
 */
export async function recordHistoryForIpc(
  page: Pick<CollectionGetRecordResult, "history" | "nextBeforeHistoryId">,
  authors: RecordHistoryAuthors,
): Promise<GetCollectionRecordHistoryResult> {
  authors.prepare([
    ...new Set(
      page.history.flatMap((entry) => {
        if (entry.linkAuthor !== null) return [];
        if (entry.authorOriginId === null) return [];
        const userId = entry.actorKind === "human" ? entry.authorOriginId : entry.onBehalfOf;
        return userId !== null && recordHistoryPersonIsNamed(userId) ? [userId] : [];
      }),
    ),
  ]);
  const people = new Map<string, string | null>();
  const personOf = (userId: string): string | null => {
    if (!recordHistoryPersonIsNamed(userId)) return null;
    if (!people.has(userId)) people.set(userId, authors.person(userId));
    return people.get(userId)!;
  };
  const runs = new Map<string, Promise<boolean>>();
  const available = (automationId: string, claimId: string): Promise<boolean> => {
    const key = JSON.stringify([automationId, claimId]);
    const known = runs.get(key) ?? authors.runAvailable(automationId, claimId);
    runs.set(key, known);
    return known;
  };
  const authorOf = async (entry: HistoryEntry): Promise<Author> => {
    if (entry.linkAuthor !== null) {
      // The renderer names the role, so the link's ids stay in main.
      return entry.actorKind === "agent" &&
        entry.authorOriginId !== null &&
        entry.onBehalfOf === entry.linkAuthor.publicPrincipalId
        ? { kind: "link", agentName: authors.agent(entry.authorOriginId, entry.onBehalfOf) }
        : { kind: "link" };
    }
    const actor = entry.authorOriginId;
    if (actor === null) return null;
    if (entry.actorKind === "human") {
      const name = personOf(actor);
      return name === null ? null : { kind: "human", name };
    }
    if (entry.actorKind === "agent") {
      const person = entry.onBehalfOf === null ? null : personOf(entry.onBehalfOf);
      return {
        kind: "agent",
        name: authors.agent(actor, entry.onBehalfOf),
        ...(person === null ? {} : { person }),
      };
    }
    if (entry.actorKind !== "automation") return null;
    const run = entry.automationRun;
    const person = entry.onBehalfOf === null ? null : personOf(entry.onBehalfOf);
    return {
      kind: "automation",
      automationId: actor,
      name: run?.automationName ?? authors.automationName(actor) ?? actor,
      ...(person === null ? {} : { person }),
      run:
        run === null
          ? null
          : {
              claimId: run.claimId,
              location: (await available(actor, run.claimId)) ? "available" : "unchecked",
            },
    };
  };
  return {
    entries: await Promise.all(
      page.history.map(async (entry) => ({
        historyId: entry.historyId,
        field: entry.field,
        previous: entry.previous,
        next: entry.next,
        recordedAtMs: entry.recordedAtMs,
        author: await authorOf(entry),
      })),
    ),
    nextBeforeHistoryId: page.nextBeforeHistoryId,
  };
}
