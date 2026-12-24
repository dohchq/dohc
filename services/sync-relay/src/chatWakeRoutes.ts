import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { handleForName, normalizeHandle } from "@dohc/workspace-contracts/chat-mentions";
import {
  CHAT_RUNNER_AGENTS,
  CHAT_WAKE_ID,
  CHAT_WAKE_WAIT_MAX_MS,
  isChatRunnerAgentId,
  type AgentRunReport,
} from "@dohc/workspace-contracts/chat-wakes";
import { asRecord } from "@dohc/workspace-core";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import type { ActiveRuns } from "./activeRuns";
import { DiscussionActivityCapacityError, type DiscussionActivityHub } from "./discussionActivity";
import { badRequest, notFound, RelayError, relayError } from "./errors";
import { observeChatWakeChanges } from "./relayWriteChanges";
import { parseString, parseWorkspaceId } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import type { ChatRunner, DeclaredAgent } from "./storage/chatWakes";

// The routes an owner's computers use to wake its agents: declare the agents
// each computer runs in a workspace, wait for wakes that list the computer,
// claim one, confirm its trigger, and say which run is going now. Only a Bearer account session reaches
// them, and every row is the session's account's, in a workspace it owns now;
// any other answers as missing. No route creates a wake.

export type ChatWakeRoute =
  | { route: "chat-runners"; workspaceId: string }
  | { route: "chat-runs"; workspaceId: string }
  | { route: "chat-wakes" }
  | { route: "chat-wake"; wakeId: string; action: "claim" | "queued" };

/** The wake reads one account may hold waiting at once, across its computers. */
const CHAT_WAKE_WAITS_PER_ACCOUNT = 16;
/** The wake reads one computer, or one phone sign-in, may hold waiting at once. */
export const CHAT_WAKE_WAITS_PER_INSTALL = 2;
// A claim body is small; a runners body names at most twice CHAT_RUNNER_AGENTS agents.
const BODY_MAX_BYTES = 64 * 1024;
const BODY_RECEIPT_MS = 10_000;
const SEQUENCE = /^(?:0|[1-9]\d{0,15})$/u;

/** Parses `/sync/wakes/...`, already split into segments. */
export function parseChatWakeRoute(parts: readonly string[]): ChatWakeRoute {
  if (parts.length === 2) return { route: "chat-wakes" };
  const [, , wakeId, action] = parts;
  if (
    parts.length === 4 &&
    wakeId !== undefined &&
    CHAT_WAKE_ID.test(wakeId) &&
    (action === "claim" || action === "queued")
  ) {
    return { route: "chat-wake", wakeId, action };
  }
  throw notFound();
}

/** Parses `/sync/workspaces/:workspaceId/runners` and `.../runs`. An ID that cannot be a workspace answers as one the account doesn't own. */
export function parseChatRunnersRoute(
  route: "chat-runners" | "chat-runs",
  workspaceId: string | undefined,
): ChatWakeRoute {
  try {
    return { route, workspaceId: parseWorkspaceId(workspaceId) };
  } catch {
    throw notFound();
  }
}

/** Each account's wake reads wait in their own group. */
function chatWakeWaitGroup(accountId: string): string {
  return `chat-wakes:${accountId}`;
}

/** Its phone's reads that also ask which agents run wait apart, so a run wakes no computer. */
const runWaitGroup = (accountId: string) => `chat-wakes-runs:${accountId}`;

/**
 * Wake reads, in each account's own group. A change to any of the account's
 * wakes wakes them, after its transaction; so does a credential change, by
 * wakeAccount. A held read is a parked promise with one timer: it runs no
 * query and no loop until something wakes it or its time ends.
 */
export function createChatWakeWaits(
  storage: object,
  hub: Pick<DiscussionActivityHub, "wait" | "wake">,
) {
  const accounts = new Map<string, Map<string, number>>();
  const wakeAll = (accountId: string) => {
    hub.wake(chatWakeWaitGroup(accountId));
    hub.wake(runWaitGroup(accountId));
  };
  const stopObserving = observeChatWakeChanges(storage, wakeAll);
  const busy = () =>
    new RelayError(
      "server_busy",
      "Your server is holding as many wake requests as it can. Try again shortly.",
    );

  return {
    /**
     * Parks until a wake or `holdMs`. Answers server_busy past the holder's, the account's, or the server's waits. The
     * holder is a computer, `{ installId }`, or a phone's sign-in, `{ sessionId }`.
     */
    async wait(input: {
      accountId: string;
      holder: { installId: string } | { sessionId: string };
      caller: string;
      /** A change to the account's runs ends the wait too. */
      runs?: boolean;
      holdMs: number;
      signal: AbortSignal;
      shouldPark(): boolean;
    }): Promise<void> {
      const holder =
        "installId" in input.holder
          ? `install:${input.holder.installId}`
          : `session:${input.holder.sessionId}`;
      const installs = accounts.get(input.accountId) ?? new Map<string, number>();
      const held = [...installs.values()].reduce((total, count) => total + count, 0);
      if (
        held >= CHAT_WAKE_WAITS_PER_ACCOUNT ||
        (installs.get(holder) ?? 0) >= CHAT_WAKE_WAITS_PER_INSTALL
      )
        throw busy();
      accounts.set(input.accountId, installs);
      installs.set(holder, (installs.get(holder) ?? 0) + 1);
      try {
        const group = input.runs ? runWaitGroup : chatWakeWaitGroup;
        await hub.wait(group(input.accountId), `account:${input.caller}`, {
          holdMs: input.holdMs,
          signal: input.signal,
          shouldPark: input.shouldPark,
        });
      } catch (error) {
        throw error instanceof DiscussionActivityCapacityError ? busy() : error;
      } finally {
        const left = installs.get(holder)! - 1;
        if (left > 0) installs.set(holder, left);
        else installs.delete(holder);
        if (installs.size === 0) accounts.delete(input.accountId);
      }
    },
    /** The account's credentials changed: its reads check them again. */
    wakeAccount: wakeAll,
    /** The account's running agents may have changed. */
    wakeRuns(accountId: string): void {
      hub.wake(runWaitGroup(accountId));
    },
    close: stopObserving,
  };
}

export type ChatWakeWaits = ReturnType<typeof createChatWakeWaits>;

async function readBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await readBoundedJson(
      request,
      BODY_MAX_BYTES,
      AbortSignal.any([request.signal, AbortSignal.timeout(BODY_RECEIPT_MS)]),
    );
  } catch (error) {
    throw error instanceof RangeError
      ? relayError("payload_too_large")
      : badRequest("request body must be valid JSON");
  }
  const object = asRecord(body);
  if (object === null) throw badRequest("request body must be a JSON object");
  return object;
}

const exactly = (object: Record<string, unknown>, keys: readonly string[]) => {
  const present = Object.keys(object);
  return present.length === keys.length && keys.every((key) => Object.hasOwn(object, key));
};

type Declaration = {
  installId: string;
  computerLabel: string;
  runners: Array<Omit<ChatRunner, "installId" | "computerLabel">>;
  /** Null when the computer can't send its list; undefined in a withdrawal or from an older desktop. */
  agents: DeclaredAgent[] | null | undefined;
};

// `{installId, computerLabel, runners: [{agentId, displayName, enabled, memory?}]}`. The handle comes from the name, as the desktop derives it.
function parseDeclaration(body: Record<string, unknown>): Declaration {
  const shape =
    "the body must be exactly { installId, computerLabel, runners: [{ agentId, displayName, enabled, memory?: true }], agents?: [{ agentId, displayName }] }";
  const keys = ["installId", "computerLabel", "runners"];
  if (
    !exactly(body, Object.hasOwn(body, "agents") ? [...keys, "agents"] : keys) ||
    !Array.isArray(body.runners) ||
    (Object.hasOwn(body, "agents") && body.agents !== null && !Array.isArray(body.agents))
  )
    throw badRequest(shape);
  const installId = parseString(body.installId, "installId", 256);
  const computerLabel = parseString(body.computerLabel, "computerLabel", 64);
  const listed = body.runners as unknown[];
  if (listed.length > CHAT_RUNNER_AGENTS)
    throw badRequest(`a computer declares at most ${CHAT_RUNNER_AGENTS} agents`);
  const runners = listed.map((value) => {
    const runner = asRecord(value);
    if (
      runner === null ||
      !exactly(
        runner,
        Object.hasOwn(runner, "memory")
          ? ["agentId", "displayName", "enabled", "memory"]
          : ["agentId", "displayName", "enabled"],
      ) ||
      typeof runner.agentId !== "string" ||
      !isChatRunnerAgentId(runner.agentId) ||
      typeof runner.enabled !== "boolean" ||
      (Object.hasOwn(runner, "memory") && runner.memory !== true)
    ) {
      throw badRequest(shape);
    }
    const displayName = parseString(runner.displayName, "displayName", 200);
    return {
      agentId: runner.agentId,
      displayName,
      handle: normalizeHandle(handleForName(displayName)),
      enabled: runner.enabled,
      memory: runner.memory === true,
    };
  });
  const handles = runners.map((runner) => runner.handle).filter((handle) => handle !== "");
  if (
    new Set(runners.map((runner) => runner.agentId)).size !== runners.length ||
    new Set(handles).size !== handles.length
  ) {
    throw badRequest("each agent needs its own ID and its own name");
  }
  const others = body.agents as unknown[] | null | undefined;
  if (others && others.length > CHAT_RUNNER_AGENTS)
    throw badRequest(`a computer declares at most ${CHAT_RUNNER_AGENTS} other agents`);
  const agents: Declaration["agents"] =
    others?.map((value) => {
      const agent = asRecord(value);
      if (
        agent === null ||
        !exactly(agent, ["agentId", "displayName"]) ||
        typeof agent.agentId !== "string" ||
        !isChatRunnerAgentId(agent.agentId)
      )
        throw badRequest(shape);
      return {
        agentId: agent.agentId,
        displayName: parseString(agent.displayName, "displayName", 200),
      };
    }) ?? (others as null | undefined);
  const ids = [...runners, ...(agents ?? [])].map((agent) => agent.agentId);
  if (new Set(ids).size !== ids.length) throw badRequest("each agent needs its own ID");
  return { installId, computerLabel, runners, agents };
}

const RUN_REPORT_KEYS = ["installId", "agentId", "runId", "threadId", "messageId", "startedAtMs"];

function parseRunReport(body: Record<string, unknown>): AgentRunReport {
  const { agentId, startedAtMs } = body;
  if (
    !exactly(body, RUN_REPORT_KEYS) ||
    !isChatRunnerAgentId(agentId) ||
    typeof startedAtMs !== "number" ||
    !Number.isSafeInteger(startedAtMs) ||
    startedAtMs < 0
  )
    throw badRequest(`the body must be exactly { ${RUN_REPORT_KEYS.join(", ")} }`);
  return {
    installId: parseString(body.installId, "installId", 256),
    agentId,
    runId: parseString(body.runId, "runId", 256),
    threadId: parseString(body.threadId, "threadId", 256),
    messageId: parseString(body.messageId, "messageId", 256),
    startedAtMs,
  };
}

function parseInstall(body: Record<string, unknown>): string {
  if (!exactly(body, ["installId"])) throw badRequest("the body must be exactly { installId }");
  return parseString(body.installId, "installId", 256);
}

function parseSequence(value: string | null, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (value === null) return 0;
  const number = Number(value);
  if (!SEQUENCE.test(value) || !Number.isSafeInteger(number) || number > max)
    throw badRequest(`${name} must be an integer from 0 to ${max}`);
  return number;
}

/**
 * The routes. `GET /sync/wakes?installId=&since=&wait=` answers the waiting
 * wakes that list the computer and changed after `since`, waiting up to
 * `wait` ms for one when none has; the session is checked again after each
 * wait and before the answer. `PUT /sync/workspaces/:id/runners` replaces the
 * computer's agents there, and `PUT /sync/workspaces/:id/runs` holds its
 * current run for one more lease. `POST /sync/wakes/:id/claim` and `.../queued`,
 * each with `{installId}`, claim a wake and confirm its trigger.
 */
export function createChatWakeRoutes(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  waits: ChatWakeWaits;
  runs: Pick<ActiveRuns, "report" | "declared">;
  nowMs(): number;
  /** Keyed by sign-in. */
  limiter: TokenBucketLimiter;
}) {
  const { storage, waits } = options;
  const session = (request: Request) =>
    bearerAccountSession(storage, options.resolveAccountSession, request);

  return async function respondToChatWakes(
    request: Request,
    route: ChatWakeRoute,
  ): Promise<Response> {
    const method =
      route.route === "chat-wakes" ? "GET" : route.route === "chat-wake" ? "POST" : "PUT";
    if (request.method !== method) throw relayError("method_not_allowed");
    const caller = await session(request);
    if (!options.limiter.allow(caller.sessionId, options.nowMs())) {
      throw new RelayError(
        "server_busy",
        "This sign-in is asking faster than your server answers. Try again shortly.",
      );
    }
    const same = async () => {
      const current = await session(request);
      if (current.sessionId !== caller.sessionId || current.userId !== caller.userId)
        throw notFound();
    };
    const accountId = caller.userId;

    if (route.route === "chat-wakes") {
      const url = new URL(request.url);
      const installId = parseString(url.searchParams.get("installId"), "installId", 256);
      const since = parseSequence(url.searchParams.get("since"), "since");
      const deadlineAtMs =
        Date.now() + parseSequence(url.searchParams.get("wait"), "wait", CHAT_WAKE_WAIT_MAX_MS);
      // Parks only while nothing changed after `since`: a head that moved answers at once, even with no wake for this computer.
      // The sign-in is checked before each read, and nothing is awaited between the last read, which checks the owner, and the answer.
      for (;;) {
        await same();
        const page = storage.listWaitingChatWakes({
          accountId,
          installId,
          since,
          nowMs: options.nowMs(),
        });
        if (
          page.wakes.length > 0 ||
          page.cursor !== since ||
          deadlineAtMs <= Date.now() ||
          request.signal.aborted
        ) {
          return jsonResponse({ ok: true, cursor: String(page.cursor), wakes: page.wakes });
        }
        await waits.wait({
          accountId,
          holder: { installId },
          caller: caller.sessionId,
          holdMs: deadlineAtMs - Date.now(),
          signal: request.signal,
          shouldPark: () => storage.chatWakeHead(accountId) === since,
        });
      }
    }

    if (route.route === "chat-runners") {
      if (!storage.workspaces.isOwnedBy(route.workspaceId, accountId)) throw notFound();
      const declared = parseDeclaration(await readBody(request));
      // Reading the body waited, so the sign-in is checked again; storage checks the owner in its transaction.
      await same();
      if (
        !storage.replaceChatRunners({
          accountId,
          workspaceId: route.workspaceId,
          ...declared,
          nowMs: options.nowMs(),
        })
      )
        throw notFound();
      options.runs.declared(accountId, route.workspaceId, declared.installId);
      return jsonResponse({
        ok: true,
        workspaceId: route.workspaceId,
        installId: declared.installId,
        runners: declared.runners.length,
      });
    }

    if (route.route === "chat-runs") {
      // Only a computer runs agents, never a browser's sign-in sent as a Bearer. The resolver refuses a phone's.
      if (caller.clientKind !== "desktop") throw notFound();
      if (!storage.workspaces.isOwnedBy(route.workspaceId, accountId)) throw notFound();
      const report = parseRunReport(await readBody(request));
      await same();
      if (!storage.workspaces.isOwnedBy(route.workspaceId, accountId)) throw notFound();
      options.runs.report(accountId, route.workspaceId, report);
      return jsonResponse({ ok: true });
    }

    const installId = parseInstall(await readBody(request));
    await same();
    const input = { accountId, wakeId: route.wakeId, installId, nowMs: options.nowMs() };
    if (route.action === "claim") {
      const claimed = storage.claimChatWake(input);
      if (claimed === null) throw notFound();
      return jsonResponse({ ok: true, won: claimed.won, wake: claimed.wake });
    }
    const confirmed = storage.confirmChatWakeQueued(input);
    if (confirmed === null) throw notFound();
    return jsonResponse({ ok: true, wake: confirmed });
  };
}
