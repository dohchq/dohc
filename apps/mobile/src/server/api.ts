import type { SignInKind } from "@dohc/interface-words/devices";
import { isAgentHue, type AgentHue } from "@dohc/workspace-contracts/agent-hues";
import type { z } from "zod";
import { ServerError, type ServerClient } from "./client";

// The account routes the phone calls, each answer checked before the app uses it. An answer missing a field the
// phone reads fails as a whole, so no screen shows half of one.

export type Fields = Readonly<Record<string, unknown>>;

/** A model's type from its codec, the schema of the value the phone keeps: its output, readonly all the way down. */
export type Model<S extends z.ZodType> = Frozen<z.output<S>>;
type Frozen<T> = T extends readonly (infer U)[]
  ? readonly Frozen<U>[]
  : T extends object
    ? { readonly [K in keyof T]: Frozen<T[K]> }
    : T;

export const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const count = (value: unknown, min = 0): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;
export const okAnswer = (value: unknown): Fields | null =>
  isFields(value) && value.ok === true ? value : null;
export const text = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const textOrNull = (value: unknown): value is string | null => value === null || text(value);

/** The value as `schema` parses it, or null when it doesn't fit. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Each item as `read` takes it, or null when any item fails. */
export function each<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const item of value) {
    const value = read(item);
    if (value === null) return null;
    items.push(value);
  }
  return items;
}

/** One path segment. An ID that would be empty, or would step out of its path, is never sent. */
export function segment(value: string): string {
  if (value === "" || value === "." || value === "..") throw new ServerError("invalid");
  return encodeURIComponent(value);
}

/** One workspace's account operations, each result checked by its `read`. A request ends when its signal aborts. */
export function accountOperations(client: ServerClient, workspaceId: string, signal: AbortSignal) {
  const run = <T>(name: string, args: object, read: (result: unknown) => T | null, own = signal) =>
    client.send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/${name}`,
      (body) => {
        const answer = okAnswer(body);
        return answer ? read(answer.result) : null;
      },
      args,
      { signal: own },
    );
  return {
    run,
    // Every page of a list read, each checked by `page`. A cursor seen before, or more than `pages` pages, fails the
    // read.
    async all<P extends { readonly nextCursor: string | null }>(
      name: string,
      pages: number,
      page: z.ZodType<P>,
    ): Promise<P[]> {
      const found: P[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      for (let index = 0; index < pages; index++) {
        const answer: P = await run(name, cursor === null ? {} : { cursor }, (result) =>
          parse(page, result),
        );
        found.push(answer);
        if (answer.nextCursor === null) return found;
        if (seen.has(answer.nextCursor)) break;
        seen.add(answer.nextCursor);
        cursor = answer.nextCursor;
      }
      throw new ServerError("invalid");
    },
  };
}

export interface SignedInAccount {
  readonly userId: string;
  readonly email: string;
  /** The account's name, or null when the server sends none. */
  readonly name: string | null;
}

/** Better Auth's session read, which answers null when the token is no longer a session. */
export function readAccount(client: ServerClient): Promise<SignedInAccount> {
  return client.send("GET", "/api/auth/get-session", (body) => {
    const user = isFields(body) ? body.user : null;
    if (!isFields(user) || !text(user.id, 256) || !text(user.email, 320)) return null;
    return {
      userId: user.id,
      email: user.email,
      name: typeof user.name === "string" ? user.name : null,
    };
  });
}

export interface AccountWorkspace {
  readonly workspaceId: string;
  /** The name its owner's computer last sent, or null before one did. */
  readonly name: string | null;
  /** It has a sync identity, so the server can make a copy for the phone to read. */
  readonly canOpen: boolean;
  readonly showOnPhone: boolean;
  /** Whether the server supports owner file lifecycle writes for this workspace. */
  readonly fileWritesAvailable?: boolean;
  /** Whether the server lists this workspace's deleted pages. An older one doesn't say. */
  readonly deletedFilesAvailable?: boolean;
  /** Whether the server lists and restores a page's earlier versions. An older one doesn't say. */
  readonly pageVersionsAvailable?: boolean;
  /** Whether the server takes a photo with a capture. Absent from a saved list, as the server may have changed since. */
  readonly photoCaptureAvailable?: boolean;
}

export function selectOpenWorkspace(
  workspaces: readonly AccountWorkspace[],
  chosen: string | null,
): AccountWorkspace | null {
  const openable = workspaces.filter((entry) => entry.showOnPhone && entry.canOpen);
  return openable.find((entry) => entry.workspaceId === chosen) ?? openable[0] ?? null;
}

/** One workspace the account owns, as the server lists it and the phone saves it, or null. */
export const accountWorkspace = (item: unknown): AccountWorkspace | null =>
  isFields(item) &&
  text(item.workspaceId, 256) &&
  textOrNull(item.name) &&
  typeof item.canOpen === "boolean" &&
  typeof item.showOnPhone === "boolean" &&
  (item.role === undefined || item.role === "owner") &&
  (item.fileWritesAvailable === undefined || typeof item.fileWritesAvailable === "boolean") &&
  (item.deletedFilesAvailable === undefined || typeof item.deletedFilesAvailable === "boolean") &&
  (item.pageVersionsAvailable === undefined || typeof item.pageVersionsAvailable === "boolean")
    ? {
        workspaceId: item.workspaceId,
        name: item.name,
        canOpen: item.canOpen,
        showOnPhone: item.showOnPhone,
        ...(item.fileWritesAvailable !== undefined
          ? { fileWritesAvailable: item.fileWritesAvailable }
          : {}),
        ...(item.deletedFilesAvailable !== undefined
          ? { deletedFilesAvailable: item.deletedFilesAvailable }
          : {}),
        ...(item.pageVersionsAvailable !== undefined
          ? { pageVersionsAvailable: item.pageVersionsAvailable }
          : {}),
        photoCaptureAvailable: item.photoCaptureAvailable === true,
      }
    : null;

const parseWorkspaces = (body: unknown) => each(okAnswer(body)?.workspaces, accountWorkspace);

export const listWorkspaces = (
  client: ServerClient,
  signal?: AbortSignal,
): Promise<AccountWorkspace[]> =>
  client.send("GET", "/sync/account/workspaces", parseWorkspaces, undefined, { signal });

export const listWorkspacesConditional = (client: ServerClient, ifNoneMatch?: string | null) =>
  client.getConditional("/sync/account/workspaces", parseWorkspaces, { ifNoneMatch });

/** Resolves the setting as the server stored it. */
export async function setShowOnPhone(
  client: ServerClient,
  workspaceId: string,
  showOnPhone: boolean,
): Promise<boolean> {
  return client.send(
    "PATCH",
    `/sync/account/workspaces/${segment(workspaceId)}`,
    (body) => {
      const answer = okAnswer(body);
      return answer && typeof answer.showOnPhone === "boolean" ? answer.showOnPhone : null;
    },
    { showOnPhone },
  );
}

export interface AccountSession {
  readonly sessionId: string;
  readonly createdAtMs: number;
  /** What the device reported when it signed in, or null when it reported nothing. */
  readonly client: string | null;
  /** What signed in, or null from a server that doesn't say. */
  readonly kind: SignInKind | null;
  /** The session this request was made with. */
  readonly current: boolean;
}

export function listSessions(client: ServerClient): Promise<AccountSession[]> {
  return client.send("GET", "/sync/account/sessions", (body) =>
    each(okAnswer(body)?.sessions, (item) =>
      isFields(item) &&
      text(item.sessionId, 128) &&
      typeof item.createdAtMs === "number" &&
      Number.isFinite(item.createdAtMs) &&
      textOrNull(item.client) &&
      typeof item.current === "boolean"
        ? {
            sessionId: item.sessionId,
            createdAtMs: item.createdAtMs,
            client: item.client,
            kind:
              item.kind === "phone" || item.kind === "desktop" || item.kind === "browser"
                ? item.kind
                : null,
            current: item.current,
          }
        : null,
    ),
  );
}

export async function endSession(client: ServerClient, sessionId: string): Promise<true> {
  return client.send("POST", `/sync/account/sessions/${segment(sessionId)}/revoke`, (body) =>
    okAnswer(body)?.sessionId === sessionId ? true : null,
  );
}

/**
 * Ends one of the account's sign-ins. The server may have ended it before its answer was lost, and only a fresh list
 * can say so: after a failure, `list` is that list, or null when it couldn't be read, and `error` is set while the
 * sign-in may still be there.
 */
export async function removeDevice(
  client: ServerClient,
  sessionId: string,
): Promise<{ removed: true } | { list: AccountSession[] | null; error: unknown }> {
  try {
    await endSession(client, sessionId);
    return { removed: true };
  } catch (error) {
    const list = await listSessions(client).catch(() => null);
    const gone = list !== null && !list.some((session) => session.sessionId === sessionId);
    return { list, error: gone ? null : error };
  }
}

export type PersonalAgentStatus = "active" | "signed_out" | "removed";
export type ReachLevel = "view" | "comment" | "edit";
const REACH_LEVELS: readonly unknown[] = ["view", "comment", "edit"] satisfies ReachLevel[];

export interface ReachEntry {
  readonly workspaceId: string;
  readonly level: ReachLevel;
}

export interface PersonalAgent {
  readonly agentId: string;
  readonly name: string;
  readonly hue: AgentHue;
  readonly status: PersonalAgentStatus;
  /** The workspaces it can reach, each at its level. */
  readonly reach: readonly ReachEntry[];
}

/**
 * A workspace a reach can name: one the account owns, or, last, one an agent still names that the account doesn't own,
 * which a reach can only drop.
 */
export interface RosterWorkspace {
  readonly workspaceId: string;
  readonly name: string | null;
  readonly role: "owner" | "ended";
}

export interface PersonalRoster {
  /** The revision a reach change names, so a change chosen from an older roster fails. */
  readonly revision: number;
  readonly agents: readonly PersonalAgent[];
  readonly workspaces: readonly RosterWorkspace[];
}

const isStatus = (value: unknown): value is PersonalAgentStatus =>
  value === "active" || value === "signed_out" || value === "removed";

function readAgent(item: unknown): PersonalAgent | null {
  if (
    !isFields(item) ||
    !text(item.agentId, 128) ||
    typeof item.name !== "string" ||
    item.name.length > 256 ||
    !isAgentHue(item.hue) ||
    !isStatus(item.status)
  )
    return null;
  const reach = each(item.reach, (entry) =>
    isFields(entry) && text(entry.workspaceId, 256) && REACH_LEVELS.includes(entry.level)
      ? { workspaceId: entry.workspaceId, level: entry.level as ReachLevel }
      : null,
  );
  return (
    reach && { agentId: item.agentId, name: item.name, hue: item.hue, status: item.status, reach }
  );
}

export function listAgents(client: ServerClient): Promise<PersonalRoster> {
  return client.send("GET", "/sync/personal-agents", (body) => {
    const answer = okAnswer(body);
    const agents = each(answer?.agents, readAgent);
    const workspaces = each(answer?.workspaces, (item): RosterWorkspace | null =>
      isFields(item) &&
      text(item.workspaceId, 256) &&
      textOrNull(item.name) &&
      (item.role === "owner" || item.role === "ended")
        ? { workspaceId: item.workspaceId, name: item.name, role: item.role }
        : null,
    );
    return agents && workspaces && count(answer?.revision)
      ? { revision: answer.revision, agents, workspaces }
      : null;
  });
}

/** The agent after a change, and the roster's revision with it. */
export interface AgentChanged {
  readonly revision: number;
  readonly agent: PersonalAgent;
}

const readChanged = (body: unknown): AgentChanged | null => {
  const answer = okAnswer(body);
  const agent = readAgent(answer?.agent);
  return agent && count(answer?.revision) ? { revision: answer.revision, agent } : null;
};

export type AgentChange =
  | { readonly kind: "sign-out" | "remove" | "restore" }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "hue"; readonly hue: AgentHue }
  /** `revision` is the roster's the person chose from; the server refuses it with `conflict` once it moved on. */
  | { readonly kind: "reach"; readonly reach: readonly ReachEntry[]; readonly revision: number };

/**
 * Signs an agent out, removes an agent (signing it out first if needed), restores a removed one, or renames,
 * recolors, or replaces what it reaches. Resolves the agent as the server stored it.
 */
export async function changeAgent(
  client: ServerClient,
  agentId: string,
  change: AgentChange,
  onIntermediate?: (changed: AgentChanged) => void,
): Promise<AgentChanged> {
  const { kind, ...body } = change;
  const path = `/sync/personal-agents/${segment(agentId)}/${kind}`;
  // An edit puts its fields; a status change posts nothing.
  if (Object.keys(body).length > 0) return client.send("PUT", path, readChanged, body);
  try {
    return await client.send("POST", path, readChanged);
  } catch (error) {
    // Older self-hosted relays require sign-out before remove; fall back transparently.
    if (
      kind === "remove" &&
      error instanceof ServerError &&
      error.status === 409 &&
      error.code === "conflict"
    ) {
      const signedOut = await client.send(
        "POST",
        `/sync/personal-agents/${segment(agentId)}/sign-out`,
        readChanged,
      );
      onIntermediate?.(signedOut);
      return client.send("POST", path, readChanged);
    }
    throw error;
  }
}
