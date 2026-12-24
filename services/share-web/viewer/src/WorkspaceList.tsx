import { useCallback, useEffect, useState } from "react";
import {
  type BrowserWorkspaceList,
  parseBrowserWorkspaceList,
} from "@dohc/security-contract/workspace-members";
import { DohcMark, Icon } from "./icons";
import { WORKSPACES_API } from "./workspacesWire";
import { accountUser, namedRequest } from "./namedRecipient";
import { LaunchFailure } from "./OpenSharedApp";
import { CopyMessage } from "./Toast";
import { landingHome } from "./lastCanvas";
import { SignedInDevices } from "./SignedInDevices";
import { ownerCanvasPath } from "./workspaceTarget";

const LIST_FAILED = "dohc could not load your workspaces. Check your connection.";
const OTHER_ACCOUNT = "This browser signed in to another account. Reload the page to see it.";

function ListLoading() {
  return (
    <div className="pending-state workspaces-loading" aria-busy="true">
      <span className="pending-ring" aria-hidden="true" />
      <span>Loading your workspaces</span>
    </div>
  );
}

/** The list's shape while the page checks who is signed in. */
export function WorkspacesOpening() {
  return (
    <div className="state-page workspaces-page">
      <span className="bar-mark">
        <DohcMark />
      </span>
      <main className="workspaces">
        <ListLoading />
      </main>
    </div>
  );
}

/** The signed-in account's own workspaces, each linking to its canvas, and the devices it is signed in on. */
export function WorkspaceList({
  account,
  landing,
  signingOut,
  signOutError,
  onSignOut,
  onSessionEnded,
}: {
  account: { id: string; name: string };
  /** The person just signed in here, so their own canvas opens when one home is clearly theirs. */
  landing: boolean;
  signingOut: boolean;
  signOutError: string | null;
  onSignOut(): void;
  onSessionEnded(): void;
}) {
  const [list, setList] = useState<BrowserWorkspaceList | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [otherAccount, setOtherAccount] = useState(false);
  const showOtherAccount = useCallback(() => setOtherAccount(true), []);
  useEffect(() => {
    document.title = "Workspaces · dohc";
  }, []);
  useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    setList("loading");
    void (async () => {
      try {
        const value = parseBrowserWorkspaceList(await namedRequest(WORKSPACES_API, signal));
        if (!value) throw Error("Invalid workspaces");
        if (signal.aborted) return;
        const home = landing
          ? landingHome(
              account.id,
              value.owned.map((item) => item.workspaceId),
            )
          : null;
        if (home) location.replace(ownerCanvasPath(home));
        else setList(value);
        return;
      } catch {
        if (signal.aborted) return;
      }
      // A refused list may only mean the session ended.
      const user = await namedRequest("/api/account/session", signal)
        .then(accountUser)
        .catch(() => undefined);
      if (signal.aborted) return;
      if (user === null) onSessionEnded();
      else if (user && user.id !== account.id) setOtherAccount(true);
      else setList("failed");
    })();
    return () => controller.abort();
  }, [account.id, landing, attempt, onSessionEnded]);

  // Nothing of the earlier account stays, not even Sign out, which would sign out the new one.
  if (otherAccount)
    return (
      <div className="state-page workspaces-page">
        <span className="bar-mark">
          <DohcMark />
        </span>
        <main className="workspaces">
          <h1>Workspaces</h1>
          <div className="load-failed" role="alert">
            <p>{OTHER_ACCOUNT}</p>
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        </main>
      </div>
    );
  return (
    <div className="state-page workspaces-page">
      <span className="bar-mark">
        <DohcMark />
      </span>
      <main className="workspaces">
        <h1>Workspaces</h1>
        {list === "loading" ? (
          <ListLoading />
        ) : list === "failed" ? (
          <div className="load-failed" role="alert">
            <p>{LIST_FAILED}</p>
            <CopyMessage text={LIST_FAILED} />
            <button type="button" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </div>
        ) : list.owned.length === 0 ? (
          <p className="workspaces-empty">No workspaces on this account yet.</p>
        ) : (
          <section aria-labelledby="workspaces-owned">
            <h2 id="workspaces-owned">Your workspaces</h2>
            <ul>
              {list.owned.map((item) => (
                <li key={item.workspaceId}>
                  <a className="workspace-row" href={ownerCanvasPath(item.workspaceId)}>
                    <Icon name="folder" size={16} />
                    <span className="workspace-row-name">{item.name ?? "Unnamed workspace"}</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}
        {/* Shown even when the workspaces fail to load, and held back while a canvas may open instead. */}
        {!(landing && list === "loading") && (
          <SignedInDevices
            accountId={account.id}
            settled={list !== "loading"}
            onSessionEnded={onSessionEnded}
            onOtherAccount={showOtherAccount}
          />
        )}
        <p className="workspaces-account">
          Signed in as <span className="join-name">{account.name}</span> ·{" "}
          <button className="join-link" type="button" disabled={signingOut} onClick={onSignOut}>
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </p>
        {signOutError && <LaunchFailure role="alert" message={signOutError} />}
      </main>
    </div>
  );
}
