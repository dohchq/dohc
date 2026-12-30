import { useNarrow } from "./viewFiles";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { fetchShareWeb } from "./apiVersion";
import { useLiveNote, type LiveNoteDoor } from "./liveNote";
import {
  accountUser,
  namedFiles,
  namedRequest,
  SESSION_ENDED,
  ShareAccessRemovedError,
  type NamedRecipientFiles,
} from "./namedRecipient";
import { DiscardDraft } from "./DiscardDraft";
import { DohcMark, Icon, fileIcon } from "./icons";
import { NamedSignIn, signInErrorMessage } from "./NamedSignIn";
import { CollectionList, CollectionTable, type Collection } from "./NamedCollections";

const NamedDocumentEditor = lazy(() => import("./NamedDocumentEditor"));

type Account = { id: string; name: string };
// `opened` counts asks, so opening the same file again opens it afresh.
type Target = { path: string; objectId: string; opened: number };
const OPEN_FAILED =
  "dohc could not open this invitation. Retry or sign in with the invited account.";
export default function NamedRecipientApp({ grantId }: { grantId: string | null }) {
  const narrow = useNarrow();
  const [account, setAccount] = useState<Account | null>(null),
    [files, setFiles] = useState<NamedRecipientFiles | null>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [filesOpen, setFilesOpen] = useState(true);
  const [collection, setCollection] = useState<Collection | null>(null);
  const tableDirty = useRef(false);
  // The session ended under an unsaved List edit: the edit waits, hidden, behind the sign-in form.
  const [waiting, setWaiting] = useState(false);
  const request = useRef<AbortController | null>(null);
  const hadAccount = useRef(false);
  const filesToggleRef = useRef<HTMLButtonElement | null>(null);
  const focusFilesToggle = useRef(false);
  const door: LiveNoteDoor | null =
    files && account && target
      ? {
          async admit() {
            const { createNamedLiveBrowserTransport } =
              await import("@dohc/ydoc-projection/named-live-browser-transport");
            // One transport for each ask: closing its session ends it.
            const session = createNamedLiveBrowserTransport({
              publicOrigin: location.origin,
              limits: files.limits,
              fetch: fetchShareWeb,
              reopenOnLineage: true,
              recordingContext: (s) => ({ kind: "account", accountId: s.accountId }),
            }).select({
              accountId: account.id,
              workspaceId: files.workspaceId,
              grantId: files.grantId,
              objectId: target.objectId,
            });
            return { kind: "open", session };
          },
        }
      : null;
  const note = useLiveNote(
    door,
    target && `${grantId}\n${account?.id}\n${target.objectId}\n${target.opened}`,
    { dirty: () => tableDirty.current },
  );
  const selection = note.session && target;
  // A file that is still opening keeps the narrow file list collapsed and its toggle focused.
  const chosen = (note.phase === "opening" ? target : selection) ?? collection;
  const clearSelection = () => {
    setTarget(null);
    setCollection(null);
    setFilesOpen(true);
  };
  const start = () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    return controller;
  };
  const load = async (controller: AbortController) => {
    if (!grantId) throw Error("Invalid invitation");
    const user = accountUser(await namedRequest("/api/account/session", controller.signal));
    if (controller.signal.aborted || request.current !== controller) return;
    if (!user && hadAccount.current) {
      hadAccount.current = false;
      setError(SESSION_ENDED);
    } else if (user) {
      hadAccount.current = true;
    }
    setAccount(user);
    setFiles(null);
    if (!user) return;
    const result = namedFiles(
      await namedRequest("/api/live/named-documents", controller.signal, { grantId }),
      user.id,
      grantId,
    );
    if (controller.signal.aborted || request.current !== controller) return;
    setFiles(result);
  };
  const refresh = () => {
    setWaiting(false);
    clearSelection();
    setFiles(null);
    const controller = start();
    void load(controller)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof ShareAccessRemovedError ? cause.message : OPEN_FAILED);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
  };
  useEffect(() => {
    refresh();
    return () => request.current?.abort();
  }, [grantId]);
  useEffect(() => {
    if (collection) {
      document.title = `${collection.name} · dohc`;
    } else if (selection) {
      const name =
        selection.path
          .split("/")
          .at(-1)
          ?.replace(/\.(md|markdown)$/i, "") || selection.path;
      document.title = `${name} · dohc`;
    } else if (files?.subjectName) {
      document.title = `${files.subjectName} · dohc`;
    } else {
      document.title = "Shared with dohc";
    }
  }, [selection, collection, files?.subjectName]);
  const { leave } = note;
  const open = (objectId: string, path: string) => {
    if (!files || !account) return;
    leave(() => {
      setTarget((value) => ({ path, objectId, opened: (value?.opened ?? 0) + 1 }));
      setCollection(null);
      if (narrow) focusFilesToggle.current = true;
      setFilesOpen(false);
    });
  };
  const openCollection = (value: Collection) =>
    leave(() => {
      clearSelection();
      setCollection(value);
      if (narrow) focusFilesToggle.current = true;
      setFilesOpen(false);
    });
  useEffect(() => {
    if (!focusFilesToggle.current || !narrow || !chosen || filesOpen) return;
    focusFilesToggle.current = false;
    filesToggleRef.current?.focus();
  }, [narrow, chosen, filesOpen]);
  // A session reply from before a tab switch cannot resume a private draft.
  // The table checks the account independently when it regains focus.
  const sessionCheck = useRef(0);
  useEffect(() => {
    if (!waiting) return;
    const invalidate = () => {
      sessionCheck.current++;
    };
    window.addEventListener("pagehide", invalidate);
    window.addEventListener("pageshow", invalidate);
    window.addEventListener("focus", invalidate);
    window.addEventListener("blur", invalidate);
    document.addEventListener("visibilitychange", invalidate);
    return () => {
      window.removeEventListener("pagehide", invalidate);
      window.removeEventListener("pageshow", invalidate);
      window.removeEventListener("focus", invalidate);
      window.removeEventListener("blur", invalidate);
      document.removeEventListener("visibilitychange", invalidate);
    };
  }, [waiting]);
  /** Compares this browser's session with the account whose Lists the page shows. */
  const checked = (user: Account | null, recovering = false) => {
    sessionCheck.current++;
    if (!user && tableDirty.current) {
      if (!waiting) setError(SESSION_ENDED);
      return setWaiting(true);
    }
    if (user?.id !== account?.id) {
      // Keep the previous account's table and pending picker suspended even
      // if the person cancels the discard question. Refresh clears selection.
      setWaiting(true);
      return leave(refresh);
    }
    // A late list refusal can ask again, but only sign-in or Continue
    // can bring back a draft hidden by an earlier account check.
    if (recovering) setWaiting(false);
  };
  const recheck = async (signal: AbortSignal, recovering = false) => {
    const check = ++sessionCheck.current;
    const user = accountUser(await namedRequest("/api/account/session", signal));
    if (
      !signal.aborted &&
      check === sessionCheck.current &&
      (!recovering || document.visibilityState !== "hidden")
    )
      checked(user, recovering);
  };
  const listRefused = () => {
    // A sign-in, sign-out or refresh aborts this signal and answers the question itself.
    const signal = request.current?.signal;
    if (signal) void recheck(signal).catch(() => {});
  };
  const resume = () => {
    const controller = start();
    void recheck(controller.signal, true)
      .catch(() => {
        if (!controller.signal.aborted) setError(OPEN_FAILED);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
  };
  const signIn = (credentials: { email: string; password: string }) => {
    const controller = start();
    void namedRequest("/api/account/sign-in", controller.signal, credentials)
      .then(
        () =>
          (waiting ? recheck(controller.signal, true) : load(controller)).catch(
            (cause: unknown) => {
              if (!controller.signal.aborted)
                setError(cause instanceof ShareAccessRemovedError ? cause.message : OPEN_FAILED);
            },
          ),
        (reason: unknown) => {
          if (!controller.signal.aborted) setError(signInErrorMessage(reason));
        },
      )
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
  };
  const signOut = () =>
    leave(() => {
      clearSelection();
      const controller = start();
      void namedRequest("/api/account/sign-out", controller.signal, {})
        .then(() => {
          if (!controller.signal.aborted) {
            hadAccount.current = false;
            setAccount(null);
            setFiles(null);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setError("dohc could not sign you out. Retry sign-out.");
        })
        .finally(() => {
          if (!controller.signal.aborted) setBusy(false);
        });
    });
  const loadingEditor = (
    <section className="content">
      <p role="status">Opening shared files…</p>
    </section>
  );
  return (
    <div className="viewer named-recipient">
      <header>
        <div>
          <div className="named-brand">
            <DohcMark size={18} />
            <p className="eyebrow">dohc</p>
          </div>
          <h1>{files?.subjectName ?? "Shared files"}</h1>
          {files && (
            <p>
              {files.sharerName ? `Shared by ${files.sharerName}` : "Shared with you"} · Edit access
            </p>
          )}
          {grantId && (
            <p>
              This page shows the shared files only. Open the invitation in the dohc app for
              everything else.
            </p>
          )}
        </div>
        {account && !waiting && (
          <div className="header-actions">
            <span>{account.name}</span>
            <button disabled={busy} className="handoff-button secondary" onClick={signOut}>
              Sign out
            </button>
          </div>
        )}
      </header>
      {!grantId ? (
        <main className="download-card">
          <p>This invitation is unavailable. Open the invitation the owner shared with you.</p>
        </main>
      ) : (
        (!account || waiting) && (
          <NamedSignIn
            title="Sign in to edit"
            busy={busy}
            error={error}
            onSignIn={signIn}
            onContinue={waiting ? resume : refresh}
          />
        )
      )}
      {grantId && account && (
        <main className="layout named-recipient-layout" hidden={waiting}>
          <nav
            className={
              narrow && chosen && !filesOpen ? "named-file-list collapsed" : "named-file-list"
            }
            aria-label="Shared files"
          >
            {narrow && chosen ? (
              <button
                ref={filesToggleRef}
                type="button"
                className="handoff-button secondary named-files-toggle"
                aria-expanded={filesOpen}
                aria-controls="named-files-panel"
                onClick={() => setFilesOpen((open) => !open)}
              >
                <span>Files ({files?.files.length ?? 0})</span>
                <Icon name={filesOpen ? "chevron-down" : "chevron-right"} size={15} />
              </button>
            ) : (
              <p className="section-label">Files</p>
            )}
            <div id="named-files-panel" hidden={narrow && chosen !== null && !filesOpen}>
              {files?.files.map((file) => (
                <button
                  className="handoff-button secondary named-file"
                  key={file.objectId}
                  disabled={busy}
                  aria-current={selection?.objectId === file.objectId ? "page" : undefined}
                  onClick={() => open(file.objectId, file.path)}
                >
                  <Icon name={fileIcon(file.path)} size={15} />
                  <span>{file.path}</span>
                </button>
              ))}
              {files && !files.files.length && (
                <p>No Markdown files are available. Refresh after the owner adds a file.</p>
              )}
              {files && (
                <CollectionList
                  target={{ grantId: files.grantId }}
                  selected={collection?.datasetId ?? null}
                  disabled={busy}
                  onOpen={openCollection}
                  onRefused={listRefused}
                />
              )}
              <button
                className="handoff-button secondary named-refresh"
                disabled={busy}
                onClick={() => leave(refresh)}
              >
                Refresh files
              </button>
            </div>
            {busy && <p role="status">Opening shared files…</p>}
            {(error ?? note.phase === "refused") && (
              <p role="alert">
                {error ?? "dohc could not open this file. Check your connection and try again."}
              </p>
            )}
          </nav>
          {note.session && selection ? (
            <Suspense fallback={loadingEditor}>
              <NamedDocumentEditor
                key={note.session.id}
                session={note.session}
                state={note.state}
                path={selection.path}
                bodyHidden={!note.shown}
                onReopen={() => open(selection.objectId, selection.path)}
              />
            </Suspense>
          ) : note.phase === "opening" ? (
            loadingEditor
          ) : collection && files ? (
            <CollectionTable
              key={collection.datasetId}
              grantAccount={account.id}
              onGrantSession={checked}
              signedOut={waiting}
              target={{ grantId: files.grantId }}
              collection={collection}
              onDirty={(dirty) => {
                tableDirty.current = dirty;
              }}
              onRefused={listRefused}
            />
          ) : (
            <section className="content">
              <p>Choose a Markdown file to open it.</p>
            </section>
          )}
        </main>
      )}
      {note.leaving && <DiscardDraft cancel={note.leaving.cancel} confirm={note.leaving.confirm} />}
    </div>
  );
}
