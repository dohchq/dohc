import { fetchShareWeb } from "./apiVersion";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Icon } from "./icons";
import { accountUser } from "./accountUser";

export type AppLaunch =
  | { discriminator: string; publicationId: string }
  | { workspaceId: string; publicationId: string };
/** The launch endpoint answered with a non-200 status: 404 refuses the caller, 503 means the relay is unavailable. */
export class AppLaunchError extends Error {
  constructor(readonly status: number) {
    super(`Launch refused with status ${status}`);
  }
}

/** Issues a launch for `launch` and hands the browser to the approved app origin. Resolves after the form submits. */
export async function launchSharedApp(launch: AppLaunch, signal: AbortSignal): Promise<void> {
  const response = await fetchShareWeb("/api/apps/launch", {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(launch),
  });
  if (!response.ok) throw new AppLaunchError(response.status);
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).sort().join() !== "action,handoff" ||
    typeof fields.action !== "string" ||
    typeof fields.handoff !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(fields.handoff)
  )
    throw new Error();
  const destination = new URL(fields.action);
  if (
    destination.protocol !== "https:" ||
    destination.pathname !== "/bootstrap" ||
    destination.search ||
    destination.hash ||
    destination.username ||
    destination.password ||
    destination.port ||
    !/^[a-f0-9]{48}\./.test(destination.hostname)
  )
    throw new Error();
  signal.throwIfAborted();
  const form = document.createElement("form");
  form.method = "POST";
  form.action = destination.href;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "handoff";
  input.value = fields.handoff;
  form.append(input);
  document.body.append(form);
  form.submit();
  form.remove();
}

/** A press of Sign in or Sign out inside a link's app brings the visitor here, marked `&sign-in` or `&sign-out`. */
export type AppSignInIntent = "sign-in" | "sign-out";
export function appSignInIntent(search: string): AppSignInIntent | null {
  const params = new URLSearchParams(search);
  return params.has("sign-in") ? "sign-in" : params.has("sign-out") ? "sign-out" : null;
}
function clearSignInIntent() {
  const params = new URLSearchParams(location.search);
  params.delete("sign-in");
  params.delete("sign-out");
  history.replaceState(history.state, "", `${location.pathname}?${params}`);
}

const SIGN_IN_UNREACHABLE = "dohc could not reach the server. Try again.";
const SIGN_IN_REFUSED = "This link can't sign you in. Ask the person who shared it for a new link.";
type SignInResult = { ok: true } | { ok: false; message: string; code?: string };
/** One sign-in step for the apps on a link. */
async function signInStep(
  body: Record<string, string>,
  signal: AbortSignal,
): Promise<SignInResult> {
  let response: Response;
  try {
    response = await fetchShareWeb("/api/apps/sign-in", {
      method: "POST",
      credentials: "same-origin",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return { ok: false, message: SIGN_IN_UNREACHABLE };
  }
  if (response.ok) return { ok: true };
  // A wrong code, a limit, or a server that can't email codes comes with words for the visitor.
  const value = (await response.json().catch(() => null)) as {
    code?: unknown;
    message?: unknown;
  } | null;
  const code = typeof value?.code === "string" ? value.code : undefined;
  if ([400, 409, 429].includes(response.status) && typeof value?.message === "string")
    return { ok: false, message: value.message, code };
  if (response.status === 429)
    return { ok: false, message: "Too many attempts. Wait a minute, then try again.", code };
  return { ok: false, message: response.status === 404 ? SIGN_IN_REFUSED : SIGN_IN_UNREACHABLE };
}

function appOpenedStorageKey(session: string, publicationId: string): string {
  return `dohc:app-opened:${session}:${publicationId}`;
}

function hasAcknowledgedApp(session: string, publicationId: string): boolean {
  try {
    return window.sessionStorage.getItem(appOpenedStorageKey(session, publicationId)) === "1";
  } catch {
    return false;
  }
}

function recordAcknowledgedApp(session: string, publicationId: string): void {
  try {
    window.sessionStorage.setItem(appOpenedStorageKey(session, publicationId), "1");
  } catch {}
}

function isBackForwardNavigation(): boolean {
  try {
    const entries = performance.getEntriesByType?.("navigation") as
      | Array<{ type?: string }>
      | undefined;
    return entries?.[0]?.type === "back_forward";
  } catch {
    return false;
  }
}

/** The email and code form for the apps on a share link, with 1-click account sign-in when signed in to dohc. */
function AppSignIn(props: { session: string; publicationId: string; onOpen(): void }) {
  const [account, setAccount] = useState<{ id: string; name: string } | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [busyMode, setBusyMode] = useState<"account" | "email" | null>(null);
  const busy = busyMode !== null;
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  const errorId = useId();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    void fetchShareWeb("/api/account/session", {
      method: "GET",
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted) setAccount(accountUser(data));
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  async function continueAsAccount() {
    if (!account || busy) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusyMode("account");
    setError(null);
    let result: SignInResult;
    try {
      result = await signInStep(
        {
          discriminator: props.session,
          publicationId: props.publicationId,
          step: "account",
          expectedUserId: account.id,
        },
        controller.signal,
      );
    } catch {
      return;
    }
    if (active.current !== controller) return;
    setBusyMode(null);
    if (result.ok) {
      props.onOpen();
      return;
    }
    if (
      result.code === "APP_SIGN_IN_ACCOUNT_CHANGED" ||
      result.code === "app_sign_in_unavailable"
    ) {
      setAccount(null);
    }
    setError(result.message);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = String(new FormData(form).get("value") ?? "").trim();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusyMode("email");
    setError(null);
    const step: Record<string, string> =
      email === null ? { step: "code", email: value } : { step: "verify", email, code: value };
    let result: SignInResult;
    try {
      result = await signInStep(
        { discriminator: props.session, publicationId: props.publicationId, ...step },
        controller.signal,
      );
    } catch {
      return;
    }
    if (active.current !== controller) return;
    setBusyMode(null);
    if (!result.ok) setError(result.message);
    else if (email === null) {
      form.reset();
      setEmail(value);
    } else props.onOpen();
  }
  const asking = email === null;
  const accountLabel = account?.name.trim() || "your dohc account";
  return (
    <form className="app-sign-in" onSubmit={(event) => void submit(event)}>
      {asking && account && (
        <div className="app-sign-in-account">
          <p>
            Continue as {accountLabel}. One sign-in covers the apps on this link, and the person who
            shared it can see your dohc email address.
          </p>
          <div className="app-landing-actions">
            <button
              className="handoff-button primary"
              type="button"
              disabled={busy}
              aria-busy={busyMode === "account" || undefined}
              onClick={() => void continueAsAccount()}
            >
              {busyMode === "account" ? "Signing in…" : `Continue as ${accountLabel}`}
            </button>
          </div>
        </div>
      )}
      <p>
        {asking
          ? account
            ? "Or sign in with an email code."
            : "Sign in to use this app. One sign-in covers the apps on this link, and the person who shared it can see your email address."
          : `dohc sent a 6-digit code to ${email}.`}
      </p>
      <label htmlFor={fieldId}>{asking ? "Email" : "Code"}</label>
      <input
        key={asking ? "email" : "code"}
        id={fieldId}
        name="value"
        required
        autoFocus={!asking}
        disabled={busy}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        {...(asking
          ? { type: "email", autoComplete: "email" }
          : {
              type: "text",
              inputMode: "numeric" as const,
              autoComplete: "one-time-code",
              pattern: "\\d{6}",
              maxLength: 6,
            })}
      />
      {error ? (
        <p id={errorId} className="app-sign-in-error" role="alert">
          <Icon name="alert" size={12} />
          <span>{error}</span>
        </p>
      ) : null}
      <div className="app-landing-actions">
        <button
          className={`handoff-button ${asking && account ? "secondary" : "primary"}`}
          disabled={busy}
          aria-busy={busyMode === "email" || undefined}
        >
          {asking
            ? busyMode === "email"
              ? "Sending code…"
              : "Send code"
            : busyMode === "email"
              ? "Signing in…"
              : "Sign in"}
        </button>
        {!asking && (
          <button
            className="handoff-button secondary"
            type="button"
            disabled={busy}
            onClick={() => {
              setEmail(null);
              setError(null);
            }}
          >
            Use another email
          </button>
        )}
        <button className="handoff-button secondary" type="button" onClick={props.onOpen}>
          Open without signing in
        </button>
      </div>
    </form>
  );
}

/** A refused or failed Open app. The alert icon and the error tone mark it before a person reads the words. */
export function LaunchFailure({ message, role }: { message: string; role: "alert" | "status" }) {
  return (
    <p className="launch-failure" role={role}>
      <svg
        className="launch-failure-mark"
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" x2="12" y1="8" y2="12" />
        <line x1="12" x2="12.01" y1="16" y2="16" />
      </svg>
      <span>{message}</span>
    </p>
  );
}

export function OpenSharedApp({
  session,
  publicationId,
  showNotice = true,
  leading = false,
  title,
  onBrowseFiles,
  intent = null,
}: {
  session: string;
  publicationId: string;
  showNotice?: boolean;
  leading?: boolean;
  title?: string;
  onBrowseFiles?: () => void;
  /** Why the app sent the visitor back here, if it did. */
  intent?: AppSignInIntent | null;
}) {
  const [state, setState] = useState<
    "idle" | "opening" | "failed" | "signing-in" | "signing-out" | "sign-out-failed"
  >(intent === "sign-in" ? "signing-in" : intent === "sign-out" ? "signing-out" : "idle");
  const active = useRef<AbortController | null>(null);
  const autoLaunchConsumed = useRef(false);
  useEffect(() => () => active.current?.abort(), [session, publicationId]);
  useEffect(() => {
    if (intent === "sign-out") {
      void signOut();
      return () => {
        active.current?.abort();
        active.current = null;
      };
    }
    // Auto-launch only on an explicit app landing (`leading`) that the visitor
    // already acknowledged in this tab — never on cold loads, back/forward,
    // sign-in/sign-out intents, or file-browsing views.
    if (
      leading &&
      intent === null &&
      !autoLaunchConsumed.current &&
      !isBackForwardNavigation() &&
      hasAcknowledgedApp(session, publicationId)
    ) {
      autoLaunchConsumed.current = true;
      void open(false);
      return () => {
        if (active.current) {
          active.current.abort();
          active.current = null;
          // Allow React StrictMode's remount to re-run auto-launch instead of leaving "Opening app" stuck.
          autoLaunchConsumed.current = false;
          setState("idle");
        }
      };
    }
  }, []);
  async function open(explicit: boolean) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    if (explicit) recordAcknowledgedApp(session, publicationId);
    setState("opening");
    try {
      await launchSharedApp({ discriminator: session, publicationId }, controller.signal);
    } catch {
      if (!controller.signal.aborted && active.current === controller) setState("failed");
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  // Signing in or out ends with the app open again when the visitor explicitly
  // acted or had already acknowledged this app in the current tab.
  function reopen(explicit: boolean) {
    clearSignInIntent();
    if (explicit || hasAcknowledgedApp(session, publicationId)) {
      void open(explicit);
    } else {
      setState("idle");
    }
  }
  async function signOut() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState("signing-out");
    try {
      const result = await signInStep(
        { discriminator: session, publicationId, step: "sign-out" },
        controller.signal,
      );
      if (active.current !== controller) return;
      if (!result.ok) setState("sign-out-failed");
      else reopen(false);
    } catch {
      // Aborted: the page moved on.
    }
  }
  const retrySignOut = state === "sign-out-failed";
  return (
    <section aria-label="Shared app" className={leading ? "app-landing" : undefined}>
      {leading && (
        <div className="app-landing-head">
          <span className="tile">
            <Icon name="grid" size={18} />
          </span>
          <h1>{title ?? "Shared app"}</h1>
        </div>
      )}
      {showNotice && (
        <p>This app can use external services. Its author decides where it sends data.</p>
      )}
      {state === "signing-in" ? (
        <AppSignIn session={session} publicationId={publicationId} onOpen={() => reopen(true)} />
      ) : (
        <div className={leading ? "app-landing-actions" : undefined}>
          <button
            className="handoff-button primary"
            type="button"
            onClick={() => void (retrySignOut ? signOut() : open(true))}
            disabled={state === "opening" || state === "signing-out"}
          >
            {state === "opening"
              ? "Opening app"
              : state === "signing-out"
                ? "Signing out"
                : retrySignOut
                  ? "Try again"
                  : "Open app"}
          </button>
          {leading && onBrowseFiles && (
            <button
              className="handoff-button secondary"
              type="button"
              onClick={() => {
                active.current?.abort();
                active.current = null;
                setState("idle");
                onBrowseFiles();
              }}
            >
              Browse shared files
            </button>
          )}
        </div>
      )}
      {state === "failed" && (
        <LaunchFailure
          role="status"
          message="Could not open the app. Try again or ask the owner for a new link."
        />
      )}
      {retrySignOut && (
        <LaunchFailure role="status" message="dohc could not sign you out. Try again." />
      )}
    </section>
  );
}
