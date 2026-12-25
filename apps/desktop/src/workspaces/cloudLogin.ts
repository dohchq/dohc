import { createHash } from "node:crypto";
import { signInUserAgent } from "@dohc/interface-words/devices";
import {
  isCloudCredentialEmail,
  type CloudCredentials,
  type DeletedAccount,
  type RemovedSignIn,
  type SavedAccount,
} from "./cloudCredentialStore";
import {
  canonicalCloudOrigin,
  driveConnectionError,
  DRIVE_SERVER_ORIGIN,
} from "./cloudConfiguration";
import { discoverServer } from "./serverDiscovery";

// Desktop side of the device-authorization flow against a self-hosted server:
// start() discovers its auth and relay endpoints, then asks for a short code,
// user approves it in the system browser, poll() exchanges the device code
// for a session token once approved. The token is persisted via the injected
// store (safeStorage-encrypted in production) and never returned to callers —
// the renderer only ever sees status + email.

const CLIENT_ID = "dohc-desktop";
const SYSTEMS: Partial<Record<NodeJS.Platform, "Windows" | "Mac" | "Linux">> = {
  win32: "Windows",
  darwin: "Mac",
  linux: "Linux",
};
// The server lists this computer by what the request that makes the session sends.
const USER_AGENT = signInUserAgent(CLIENT_ID, SYSTEMS[process.platform] ?? null);

// The invalid-session marker: a session the relay proved dead whose
// credential record could not be deleted. It persists across restarts so the
// dead record can never be read back as connected, and it holds a token
// hash, never the token.
export interface InvalidSessionMarker {
  serverUrl: string;
  userId: string;
  tokenHash: string;
}

export interface CloudLoginStore {
  load(): Promise<CloudCredentials | null>;
  // Whose sign-in is saved, even when its token can't be read.
  loadAccount(): Promise<SavedAccount>;
  save(credentials: CloudCredentials): Promise<void>;
  clear(): Promise<void>;
  loadInvalidMarker(): Promise<InvalidSessionMarker | null>;
  saveInvalidMarker(marker: InvalidSessionMarker): Promise<void>;
  clearInvalidMarker(): Promise<void>;
  // Never throws: an unreadable list reads as empty.
  loadDeletedAccounts(): Promise<DeletedAccount[]>;
  saveDeletedAccounts(accounts: DeletedAccount[]): Promise<void>;
}

export interface CloudLoginOptions {
  store: CloudLoginStore;
  fetch?: typeof fetch;
  // Accept plain http servers on this machine, under the e2e switch only.
  allowInsecureLoopbackForTests?: boolean;
}

export interface CloudLogin {
  // `attempt` names this sign-in. A poll that names an attempt answers only for
  // it, so a sign-in started elsewhere can't finish someone else's.
  start(serverUrl: string): Promise<{ userCode: string; verificationUri: string; attempt: number }>;
  poll(options?: {
    attempt?: number;
    confirmCredentials?: (credentials: CloudCredentials) => Promise<boolean>;
  }): Promise<{ status: "pending" | "complete" | "denied" | "expired"; email?: string }>;
  status(): Promise<{
    connected: boolean;
    email?: string;
    serverUrl?: string;
    relayUrl?: string;
    networkAccess?: "private" | "public";
  }>;
  // Answers the exact sign-in it removed from this computer, for its server to
  // end, or null when none was saved or it was already dead. One this computer
  // couldn't read has no token.
  logout(): Promise<RemovedSignIn | null>;
  // Atomically clear the saved session only while it still matches the given
  // identity. Runs inside the store's mutation queue, so a login save cannot
  // land between the compare and the clear — a 401 from an outgoing session
  // can never delete a login that just completed. Unlike logout, it does not
  // cancel an in-progress login attempt: the attempt belongs to the next
  // session, not the dead one.
  invalidateSessionIf(expected: {
    serverUrl: string;
    userId: string;
    token: string;
  }): Promise<boolean>;
  // The same, matched by account instead of token: every session of a deleted
  // account is dead, including one saved after the deletion began. The
  // account is recorded as deleted, so a sign-in that finishes later is
  // refused, even after a restart. Another account's session stays.
  invalidateAccount(account: { serverUrl: string; userId: string }): Promise<void>;
  // The persisted token for the sync engine (main-process only — never IPC).
  credentials(): Promise<CloudCredentials | null>;
  // The sign-in attempt that produced the current saved session, or null if
  // the session predates this process or was cleared.
  completedAttempt(): Promise<number | null>;
}

export interface CompletedCloudLoginSessionOptions {
  clearCachedCredentials(): void;
  stopEngines(): Promise<void>;
  closeRelayTransportWorkspaces(): Promise<void>;
  refreshCredentialCache(): Promise<void>;
  reconcileCloud(): void;
  // The immediate broadcast, fired at the clear, before cleanup that can
  // stall. The caller computes the incoming session's identity before this
  // transition starts and sends that — never a signed-out interim, which a
  // same-account rotation would read as a switch and clear rows the
  // same-key rule exists to preserve.
  notifySessionChanging(): void;
  // The final broadcast, fired once the new credentials are adopted (or the
  // transition failed): it carries the session's actual final state.
  notifyCloudSessionChanged(): void;
}

export async function adoptCompletedCloudLoginSession(
  options: CompletedCloudLoginSessionOptions,
): Promise<void> {
  options.clearCachedCredentials();
  options.notifySessionChanging();
  try {
    await adoptCredentialTransition(options);
  } finally {
    options.notifyCloudSessionChanged();
  }
}

async function adoptCredentialTransition(
  options: CompletedCloudLoginSessionOptions,
): Promise<void> {
  const failures: unknown[] = [];

  for (const cleanup of [options.stopEngines, options.closeRelayTransportWorkspaces]) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }

  try {
    await options.refreshCredentialCache();
  } catch (error) {
    failures.push(error);
    throwTransitionFailures(failures);
  }

  try {
    options.reconcileCloud();
  } catch (error) {
    failures.push(error);
  }

  if (failures.length > 0) throwTransitionFailures(failures);
}

export async function settleStartupAccountCaches(options: {
  cleanupSiblingCaches(): Promise<void>;
  reconcileDirectCache(): Promise<void>;
}): Promise<void> {
  try {
    await options.cleanupSiblingCaches();
  } finally {
    await options.reconcileDirectCache();
  }
}

export interface CloudLogoutTransitionOptions {
  clearCachedCredentials(): void;
  logout(): Promise<void>;
  clearAccountCaches?: () => Promise<void>;
  stopEngines(): Promise<void>;
  closeRelayTransportWorkspaces(): Promise<void>;
  notifyWorkspaceActivity(): void;
  notifyCloudSessionChanged(): void;
}

// The logout transition. The session is invalid the moment the cached
// credentials are cleared, so the session signal fires right there — before
// the credential store and before engine cleanup, either of which can reject
// or stall indefinitely behind an in-flight sync pass. Mounted views re-scope
// on the signal, never on cleanup finishing.
//
// It never waits for the server. cloudSessionEnd ends the session there, after
// the withdrawal of this computer's chat runners, which goes out with the same
// token (chatWakeLifetime, chatRunnerRoster).
export async function runCloudLogoutTransition(
  options: CloudLogoutTransitionOptions,
): Promise<void> {
  options.clearCachedCredentials();
  options.notifyCloudSessionChanged();
  try {
    await options.logout();
  } finally {
    try {
      await options.clearAccountCaches?.();
    } finally {
      try {
        // Stop + drop active engines even if the credential store reports a
        // logout failure. The in-memory session is already invalid.
        await options.stopEngines();
        await options.closeRelayTransportWorkspaces();
      } finally {
        options.notifyWorkspaceActivity();
      }
    }
  }
}

function throwTransitionFailures(failures: unknown[]): never {
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, "The server connection change did not complete.");
}

type PendingLogin = {
  epoch: number;
  serverUrl: string;
  relayUrl?: string;
  networkAccess?: "private" | "public";
  deviceCode: string;
};

type CloudLoginPollResult = {
  status: "pending" | "complete" | "denied" | "expired";
  email?: string;
};

export function createCloudLogin(options: CloudLoginOptions): CloudLogin {
  const fetchImpl = options.fetch ?? fetch;
  const insecureLoopback = options.allowInsecureLoopbackForTests === true;
  let pending: PendingLogin | null = null;
  let attemptEpoch = 0;
  let lastCompletedAttempt: number | null = null;
  let storeMutation: Promise<void> = Promise.resolve();
  // An invalid-session tombstone: a session the relay proved dead whose
  // persistent record could not be deleted. status() and credentials()
  // honor it until a deletion succeeds — no surface may report connected
  // from a record the session layer knows is dead.
  let invalidatedSession: {
    serverUrl: string;
    userId: string;
    token: string;
  } | null = null;
  function matchesInvalidatedSession(credentials: CloudCredentials | null): boolean {
    return (
      invalidatedSession !== null &&
      credentials !== null &&
      credentials.token === invalidatedSession.token &&
      credentials.serverUrl === invalidatedSession.serverUrl &&
      credentials.userId === invalidatedSession.userId
    );
  }
  function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
  function markerFor(session: {
    serverUrl: string;
    userId: string;
    token: string;
  }): InvalidSessionMarker {
    return {
      serverUrl: session.serverUrl,
      userId: session.userId,
      tokenHash: hashToken(session.token),
    };
  }
  // Loaded once; invalidateAccount keeps it current.
  let deletedAccounts: Promise<DeletedAccount[]> | null = null;
  // False while the list holds an account its file does not.
  let deletedAccountsSaved = true;
  function knownDeletedAccounts(): Promise<DeletedAccount[]> {
    deletedAccounts ??= options.store.loadDeletedAccounts();
    return deletedAccounts;
  }
  function sameAccount(a: DeletedAccount, b: DeletedAccount): boolean {
    return a.serverUrl === b.serverUrl && a.userId === b.userId;
  }
  async function isDeletedAccount(account: DeletedAccount): Promise<boolean> {
    return (await knownDeletedAccounts()).some((deleted) => sameAccount(deleted, account));
  }
  /** What Disconnect removes when it can't read a token. An account deleted from here has nothing left to end. */
  async function signInWithoutToken(): Promise<RemovedSignIn | null> {
    const account = await options.store.loadAccount();
    if (account === null || account === "unreadable") return account;
    if (await isDeletedAccount(account)) return null;
    const { serverUrl, email } = account;
    return email === undefined ? "unreadable" : { serverUrl, email };
  }
  // Refuses the account in memory first, so this process refuses it even
  // when the record cannot be written. A later call writes it again.
  async function recordDeletedAccount(account: DeletedAccount): Promise<void> {
    let known = await knownDeletedAccounts();
    if (!known.some((deleted) => sameAccount(deleted, account))) {
      known = [...known, { serverUrl: account.serverUrl, userId: account.userId }];
      deletedAccounts = Promise.resolve(known);
      deletedAccountsSaved = false;
    }
    if (deletedAccountsSaved) return;
    await options.store.saveDeletedAccounts(known);
    deletedAccountsSaved = true;
  }
  // Dead by the in-memory tombstone, the persisted marker, or a deleted
  // account — the marker is what survives a restart while the store still
  // holds the dead record.
  async function sessionIsDead(credentials: CloudCredentials): Promise<boolean> {
    if (matchesInvalidatedSession(credentials)) return true;
    if (await isDeletedAccount(credentials)) return true;
    const marker = await options.store.loadInvalidMarker().catch(() => null);
    return (
      marker !== null &&
      marker.serverUrl === credentials.serverUrl &&
      marker.userId === credentials.userId &&
      marker.tokenHash === hashToken(credentials.token)
    );
  }
  // Deleted-on-load: before any surface accepts a stored session that the
  // marker names dead, retry the deletion that failed last time.
  async function retryInvalidatedDeletion(dead: CloudCredentials): Promise<void> {
    await mutateStore(async () => {
      const saved = await options.store.load();
      if (
        saved === null ||
        saved.token !== dead.token ||
        saved.serverUrl !== dead.serverUrl ||
        saved.userId !== dead.userId
      ) {
        return;
      }
      await options.store.clear();
      invalidatedSession = null;
      await options.store.clearInvalidMarker().catch(() => undefined);
    });
  }
  // Callers run it inside the store's mutation queue, so a login save cannot
  // land between the compare and the clear.
  async function clearSavedIf(matches: (saved: CloudCredentials) => boolean): Promise<boolean> {
    const saved = await options.store.load();
    if (saved === null || !matches(saved)) return false;
    const dead = { serverUrl: saved.serverUrl, userId: saved.userId, token: saved.token };
    try {
      await options.store.clear();
      lastCompletedAttempt = null;
      invalidatedSession = null;
      await options.store.clearInvalidMarker().catch(() => undefined);
      return true;
    } catch (error) {
      // Deletion failed, but the session is still dead: hold the
      // in-memory tombstone and persist the marker (best-effort), so
      // even a restart cannot read the dead record back as connected.
      // Fail loudly — the next read or invalidation retries the
      // deletion.
      lastCompletedAttempt = null;
      invalidatedSession = dead;
      await options.store.saveInvalidMarker(markerFor(dead)).catch(() => undefined);
      throw error;
    }
  }
  // Sign-in takes only https servers, or plain http on this machine under the
  // e2e switch. A session saved for any other server reads as signed out, so
  // no call sends its token in clear text.
  function allowedServer(url: string): boolean {
    try {
      return canonicalCloudOrigin(new URL(url).origin, insecureLoopback) !== null;
    } catch {
      return false;
    }
  }
  async function loadSession(): Promise<CloudCredentials | null> {
    const saved = await options.store.load();
    if (saved === null || !allowedServer(saved.serverUrl)) return null;
    return saved.relayUrl === undefined || allowedServer(saved.relayUrl) ? saved : null;
  }
  let pollInFlight: {
    attempt: PendingLogin;
    promise: Promise<CloudLoginPollResult>;
  } | null = null;

  function assertCurrentAttempt(attempt: PendingLogin): void {
    if (pending !== attempt || attempt.epoch !== attemptEpoch) {
      throw new Error("Server sign-in was cancelled.");
    }
  }

  // Another window can replace a sign-in while a request or its body is failing.
  function failureFor(epoch: number) {
    return (cause: unknown): never => {
      if (attemptEpoch !== epoch) throw new Error("Server sign-in was cancelled.");
      throw cause;
    };
  }

  function failCloudLoginIdentity(attempt: PendingLogin): never {
    if (pending === attempt && attempt.epoch === attemptEpoch) pending = null;
    throw new Error("The server could not confirm your identity. Contact its administrator.");
  }

  function mutateStore<Result>(run: () => Promise<Result>): Promise<Result> {
    const mutation = storeMutation.then(run, run);
    storeMutation = mutation.then(
      () => undefined,
      () => undefined,
    );
    return mutation;
  }

  // An unavailable device endpoint can return JSON or an HTML error page.
  // Neither is an answer about the code or the account.
  type LoginStep = "code" | "token" | "session";
  async function loginRequest(origin: string, step: LoginStep, init: RequestInit) {
    const path = step === "session" ? "get-session" : `device/${step}`;
    const drive = origin === DRIVE_SERVER_ORIGIN;
    let response: Response;
    try {
      response = await fetchImpl(`${origin}/api/auth/${path}`, init);
    } catch (cause) {
      if (drive) throw driveConnectionError(step);
      if (init.method !== "POST") throw cause;
      throw new Error("dohc could not reach this server. Check your connection, then try again.");
    }
    const { status } = response;
    const unavailable = status >= 500 || status === 429 || status === 408;
    if (drive && (unavailable || (step === "code" && !response.ok))) {
      await response.body?.cancel();
      throw driveConnectionError(step, status);
    }
    return response;
  }

  async function loginBody(response: Response, origin: string, step: LoginStep): Promise<unknown> {
    try {
      return await response.json();
    } catch (cause) {
      if (origin === DRIVE_SERVER_ORIGIN) throw driveConnectionError(step, response.status);
      throw cause;
    }
  }

  function postJson(origin: string, step: "code" | "token", body: unknown): Promise<Response> {
    return loginRequest(origin, step, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", "user-agent": USER_AGENT },
      body: JSON.stringify(body),
    });
  }

  async function pollAttempt(
    attempt: PendingLogin,
    confirmCredentials?: (credentials: CloudCredentials) => Promise<boolean>,
  ): Promise<CloudLoginPollResult> {
    const { serverUrl, relayUrl, deviceCode } = attempt;
    const response = await postJson(serverUrl, "token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: deviceCode,
      client_id: CLIENT_ID,
    });
    assertCurrentAttempt(attempt);
    const data = (await loginBody(response, serverUrl, "token")) as {
      access_token?: string;
      error?: string;
    };
    if (data.access_token) {
      // Resolve who we are so the UI can show it; the token itself stays in
      // the encrypted store.
      const session = await loginRequest(serverUrl, "session", {
        headers: { authorization: `Bearer ${data.access_token}` },
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(10_000),
      });
      assertCurrentAttempt(attempt);
      if (!session.ok) failCloudLoginIdentity(attempt);
      const body = (await loginBody(session, serverUrl, "session")) as {
        user?: { email?: unknown; id?: unknown };
      } | null;
      assertCurrentAttempt(attempt);
      // The Better Auth user id (opaque uuid) becomes the reactor author key —
      // never the email — so no PII replicates into the CRDT.
      const userId = body?.user?.id;
      if (typeof userId !== "string" || userId.length === 0) {
        failCloudLoginIdentity(attempt);
      }
      const email = body?.user?.email;
      if (!isCloudCredentialEmail(email)) {
        failCloudLoginIdentity(attempt);
      }
      const credentials = {
        serverUrl,
        ...(relayUrl ? { relayUrl } : {}),
        ...(attempt.networkAccess ? { networkAccess: attempt.networkAccess } : {}),
        email,
        userId,
        token: data.access_token,
      };
      assertCurrentAttempt(attempt);
      if (confirmCredentials) {
        const proceed = await confirmCredentials(credentials);
        assertCurrentAttempt(attempt);
        if (!proceed) {
          if (pending === attempt && attempt.epoch === attemptEpoch) pending = null;
          throw new Error("Sign-in cancelled. dohc didn't remove anything from this computer.");
        }
      }
      await mutateStore(async () => {
        assertCurrentAttempt(attempt);
        // A sign-in that read the session before its account was deleted.
        if (await isDeletedAccount(credentials)) {
          if (pending === attempt && attempt.epoch === attemptEpoch) pending = null;
          throw new Error("You deleted this account on this server. Sign in with another account.");
        }
        await options.store.save(credentials);
        // logout invalidates attempts immediately while its clear waits behind
        // this save. A superseding start cannot interleave because it uses the
        // same mutation queue.
        assertCurrentAttempt(attempt);
        lastCompletedAttempt = attempt.epoch;
        pending = null;
      });
      return { status: "complete", email };
    }
    assertCurrentAttempt(attempt);
    switch (data.error) {
      case "authorization_pending":
      case "slow_down":
        return { status: "pending" };
      case "access_denied":
        pending = null;
        return { status: "denied" };
      default:
        // expired_token and anything unrecognized: the code is dead.
        pending = null;
        return { status: "expired" };
    }
  }

  return {
    async start(serverUrl) {
      const epoch = await mutateStore(async () => {
        attemptEpoch += 1;
        pending = null;
        return attemptEpoch;
      });
      const failed = failureFor(epoch);
      const descriptor = await discoverServer(serverUrl, fetchImpl, insecureLoopback).catch(failed);
      if (attemptEpoch !== epoch) throw new Error("Server sign-in was cancelled.");
      const response = await postJson(descriptor.authUrl, "code", {
        client_id: CLIENT_ID,
      }).catch(failed);
      if (attemptEpoch !== epoch) throw new Error("Server sign-in was cancelled.");
      if (!response.ok) {
        throw new Error(
          "This server could not start sign-in. Try again or contact its administrator.",
        );
      }
      const data = (await loginBody(response, descriptor.authUrl, "code").catch(failed)) as {
        device_code: string;
        user_code: string;
        verification_uri: string;
        verification_uri_complete?: string;
      };
      if (attemptEpoch !== epoch) throw new Error("Server sign-in was cancelled.");
      let verificationUri: URL;
      try {
        verificationUri = new URL(data.verification_uri_complete ?? data.verification_uri);
        if (
          canonicalCloudOrigin(verificationUri.origin, insecureLoopback) !== descriptor.authUrl ||
          verificationUri.username ||
          verificationUri.password ||
          verificationUri.hash ||
          typeof data.device_code !== "string" ||
          !data.device_code ||
          data.device_code.length > 2048 ||
          typeof data.user_code !== "string" ||
          !data.user_code ||
          data.user_code.length > 128 ||
          verificationUri.href.length > 2048
        )
          throw new Error("invalid device authorization");
      } catch {
        throw new Error(
          "This server returned an invalid sign-in address. Contact its administrator.",
        );
      }
      pending = {
        epoch,
        serverUrl: descriptor.authUrl,
        relayUrl: descriptor.relayUrl,
        ...(descriptor.networkAccess ? { networkAccess: descriptor.networkAccess } : {}),
        deviceCode: data.device_code,
      };
      return {
        userCode: data.user_code,
        verificationUri: verificationUri.href,
        attempt: epoch,
      };
    },

    poll(pollOptions) {
      const attempt = pending;
      if (!attempt) return Promise.reject(new Error("No cloud login in progress"));
      if (pollOptions?.attempt !== undefined && attempt.epoch !== pollOptions.attempt)
        return Promise.reject(new Error("Server sign-in was cancelled."));
      if (pollInFlight?.attempt === attempt) return pollInFlight.promise;
      const promise = pollAttempt(attempt, pollOptions?.confirmCredentials)
        .catch(failureFor(attempt.epoch))
        .finally(() => {
          if (pollInFlight?.promise === promise) pollInFlight = null;
        });
      pollInFlight = { attempt, promise };
      return promise;
    },

    async status() {
      await storeMutation;
      const credentials = await loadSession();
      if (credentials === null) return { connected: false };
      if (await sessionIsDead(credentials)) {
        await retryInvalidatedDeletion(credentials).catch(() => undefined);
        return { connected: false };
      }
      return {
        connected: true,
        email: credentials.email,
        serverUrl: credentials.serverUrl,
        ...(credentials.relayUrl ? { relayUrl: credentials.relayUrl } : {}),
        ...(credentials.networkAccess ? { networkAccess: credentials.networkAccess } : {}),
      };
    },

    // Forgets the session here only. Read inside the queue, so the answer is the one session this removes, never a
    // newer sign-in's. A session known to be dead has nothing left to end.
    async logout() {
      return mutateStore(async () => {
        attemptEpoch += 1;
        lastCompletedAttempt = null;
        pending = null;
        const saved = await loadSession();
        const removed =
          saved === null ? await signInWithoutToken() : (await sessionIsDead(saved)) ? null : saved;
        await options.store.clear();
        // The record is gone; a marker for it has nothing left to name.
        invalidatedSession = null;
        await options.store.clearInvalidMarker().catch(() => undefined);
        return removed;
      });
    },

    async invalidateSessionIf(expected) {
      return mutateStore(() =>
        clearSavedIf(
          (saved) =>
            saved.token === expected.token &&
            saved.serverUrl === expected.serverUrl &&
            saved.userId === expected.userId,
        ),
      );
    },

    async invalidateAccount(account) {
      await mutateStore(async () => {
        try {
          await recordDeletedAccount(account);
        } finally {
          await clearSavedIf((saved) => sameAccount(saved, account));
        }
      });
    },

    async credentials() {
      await storeMutation;
      const loaded = await loadSession();
      if (loaded === null) return null;
      // A tombstoned record is a dead session: handing it out would let a
      // sync engine retry the dead token as if it were live.
      if (await sessionIsDead(loaded)) {
        await retryInvalidatedDeletion(loaded).catch(() => undefined);
        return null;
      }
      return loaded;
    },

    async completedAttempt() {
      await storeMutation;
      return lastCompletedAttempt;
    },
  };
}
