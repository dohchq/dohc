import { useMouseBackButton } from "./useMouseBackButton";
import { isComposingKey } from "./ui/keys";
import { useRequestSequence } from "./useRequestSequence";
import { isCloudSyncFolderCancelled } from "../ipc/errorWords";
import { ipcErrorMessage } from "./ipcError";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { bridge } from "./bridge";
import { CloudLogin } from "./CloudLogin";
import { CloudAccountRow } from "./settings/CloudAccountRow";
import { SyncedHomesList } from "./settings/SyncedHomesList";
import type { WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import type { ConnectionNoticeHost } from "./shell/connectionNotices";
import { FieldError, IconButton, PrimaryButton, RetryRow } from "./ui/controls";
import { FolderChip, Step } from "./ui/Step";

type Gate =
  | { kind: "checking" }
  // The check itself failed, so dohc does not know whether this machine is
  // signed in. The notice carries the words; step one offers Try again.
  | { kind: "check-failed" }
  | { kind: "signed-out" }
  // `account` names the server and user, so a switch shows as one.
  | { kind: "signed-in"; email: string; serverUrl: string; account: string };

// Each field's error as of its last check, when focus left it or the person
// pressed Join. Editing a field clears its own.
type FieldErrors = { code?: string; folder?: string; passphrase?: string };

const CODE_ERROR = "Choose a home or enter a workspace code.";
const FOLDER_ERROR = "Choose an empty folder.";
const PASSPHRASE_ERROR = "Enter the protected-file passphrase.";
const WRONG_PASSPHRASE_ERROR = "That passphrase did not unlock the protected files.";

function isWindows(): boolean {
  return bridge().platform === "win32";
}

function displayPath(path: string): string {
  return isWindows() ? path.replaceAll("/", "\\") : path;
}

export function JoinSyncedWorkspace(
  props: {
    onWorkspaceReady: (workspace: Workspace) => void;
    onBack: () => void;
    onJoiningChange?: (joining: boolean) => void;
  } & ConnectionNoticeHost,
) {
  const [gate, setGate] = useState<Gate>({ kind: "checking" });
  const [code, setCode] = useState("");
  const [manual, setManual] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  // The folder a passphrase-less attempt already filled. Its files stay
  // there, so the join needs another empty folder.
  const [usedFolder, setUsedFolder] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [joining, setJoining] = useState(false);
  const [picking, setPicking] = useState(false);
  const [codeTouched, setCodeTouched] = useState(false);
  const [passphraseTouched, setPassphraseTouched] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  useMouseBackButton(joining ? undefined : props.onBack);
  const codeField = useRef<HTMLInputElement>(null);
  const folderChip = useRef<HTMLButtonElement>(null);
  const passphraseField = useRef<HTMLInputElement>(null);
  const sessionRef = useRequestSequence();
  // Guards the async join against unmount: if the parent swaps this view
  // away while cloudJoinWorkspace is in flight, the resolved promise must not
  // navigate the app into the joined workspace the user just backed out of.
  const actionRequests = useRequestSequence();
  const account = useRef<string | null>(null);

  function resetChoice() {
    actionRequests.next();
    setJoining(false);
    setPicking(false);
    selectCode("");
    setCodeTouched(false);
    setManual(false);
  }

  function checkSession() {
    const session = sessionRef.next();
    setGate({ kind: "checking" });
    void bridge()
      .cloudStatus({})
      .then((status) => {
        if (!sessionRef.isCurrent(session)) return;
        if (status.settled === false) return;
        if (status.connected && !status.sessionKey) throw new Error("Server session unavailable.");
        const next = status.connected ? (status.sessionKey ?? null) : null;
        if (account.current !== next) resetChoice();
        account.current = next;
        setGate(
          next
            ? {
                kind: "signed-in",
                email: status.email ?? "",
                serverUrl: status.serverUrl ?? "",
                account: next,
              }
            : { kind: "signed-out" },
        );
      })
      .catch((cause: unknown) => {
        if (!sessionRef.isCurrent(session)) return;
        setGate({ kind: "check-failed" });
        props.onConnectionError?.({
          message: "dohc could not check your server connection.",
          cause,
          serverUrl: null,
          retry: () => {
            if (!sessionRef.isCurrent(session)) return false;
            checkSession();
            return true;
          },
        });
      });
  }

  useEffect(() => {
    const unsubscribe = bridge().onCloudSessionChanged(({ phase, sessionKey, settled }) => {
      sessionRef.next();
      if (account.current !== sessionKey || sessionKey === null) {
        account.current = null;
        resetChoice();
      }
      setGate({ kind: "checking" });
      if (phase === "ready" && settled) checkSession();
    });
    checkSession();
    return () => {
      unsubscribe();
      sessionRef.next();
    };
  }, []);

  useEffect(() => {
    props.onJoiningChange?.(joining);
  }, [joining, props.onJoiningChange]);

  useEffect(() => {
    if (manual) codeField.current?.focus();
  }, [manual]);

  // The passphrase field appears after a join that needed it, with its error.
  useEffect(() => {
    if (needsPassphrase) passphraseField.current?.focus();
  }, [needsPassphrase]);

  const onBackRef = useRef(props.onBack);
  onBackRef.current = props.onBack;
  useEffect(() => {
    if (joining) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposingKey(event)) return;
      if (document.documentElement.dataset.menuOpen !== undefined) return;
      event.preventDefault();
      onBackRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [joining]);

  function setFieldError(field: keyof FieldErrors, message: string | undefined) {
    setFieldErrors((errors) => ({ ...errors, [field]: message }));
  }

  // Typed or picked, another code starts over: a passphrase or folder asked
  // for the last one doesn't carry to this one.
  function selectCode(nextCode: string) {
    setCode(nextCode);
    setFolder(null);
    setNeedsPassphrase(false);
    setUsedFolder(null);
    setPassphrase("");
    setPassphraseTouched(false);
    setFieldErrors({});
    setError(null);
  }

  async function chooseFolder() {
    const request = actionRequests.next();
    setPicking(true);
    try {
      const picked = await bridge().pickWorkspaceRoot();
      if (actionRequests.isCurrent(request) && picked) {
        setFolder(picked);
        setFieldError("folder", undefined);
      }
    } catch (cause) {
      if (actionRequests.isCurrent(request)) setError(ipcErrorMessage(cause));
    } finally {
      if (actionRequests.isCurrent(request)) setPicking(false);
    }
  }

  async function join() {
    if (joining || picking || gate.kind !== "signed-in") return;
    setCodeTouched(true);
    if (needsPassphrase) setPassphraseTouched(true);
    const found: FieldErrors = {
      code: code.trim() ? undefined : CODE_ERROR,
      folder: folder ? undefined : FOLDER_ERROR,
      passphrase: !needsPassphrase || passphrase ? undefined : PASSPHRASE_ERROR,
    };
    setFieldErrors(found);
    if (found.code || found.passphrase || found.folder || !folder) {
      if (found.code) codeField.current?.focus();
      else if (found.passphrase) passphraseField.current?.focus();
      else folderChip.current?.focus();
      return;
    }
    const actionRequest = actionRequests.next();
    setJoining(true);
    setError(null);
    try {
      const result = await bridge().cloudJoinWorkspace({
        sessionKey: gate.account,
        syncCode: code.trim(),
        rootPath: folder,
        ...(needsPassphrase ? { passphrase } : {}),
      });
      if (!actionRequests.isCurrent(actionRequest)) return;
      props.onWorkspaceReady(result.workspace);
    } catch (cause) {
      if (!actionRequests.isCurrent(actionRequest)) return;
      if (isCloudSyncFolderCancelled(cause)) return;
      const message = ipcErrorMessage(cause, "dohc could not join this workspace.");
      const required = /passphrase required to unlock synced secrets/i.test(message);
      const wrong = /^Passphrase could not\b/u.test(message);
      if (required || wrong) {
        // Pre-flight checks run before any file is written, so the user retries
        // in the same folder. Only a post-mkdir race leaves files behind.
        setNeedsPassphrase(true);
        if (/Files stay in /u.test(message)) {
          setUsedFolder(folder);
          setFolder(null);
        }
        setFieldErrors({ passphrase: wrong ? WRONG_PASSPHRASE_ERROR : PASSPHRASE_ERROR });
        // Selected, so typing replaces the passphrase that failed.
        passphraseField.current?.focus();
        passphraseField.current?.select();
      } else {
        setError(message);
      }
    } finally {
      if (actionRequests.isCurrent(actionRequest)) setJoining(false);
    }
  }

  function onEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || isComposingKey(event)) return;
    // Join may move focus to the folder chip; without this, the same Enter
    // then presses the chip and opens the picker.
    event.preventDefault();
    void join();
  }

  const signedIn = gate.kind === "signed-in";
  const fieldState = signedIn ? "current" : "pending";

  return (
    <div
      data-testid="join-synced-workspace"
      className="dohc-elevated flex w-[min(460px,calc(100vw-32px))] max-w-full flex-col gap-5 rounded-xl border border-line bg-panel p-5"
    >
      <div className="flex items-center gap-2">
        {/* Gated while a join is in flight: the request cannot be cancelled. */}
        <IconButton
          aria-label="Back"
          title="Back"
          disabled={joining}
          onClick={props.onBack}
          className="shrink-0"
        >
          <ArrowLeft size={13} aria-hidden />
        </IconButton>
        <h2 className="m-0 text-base font-semibold text-ink">Join a synced workspace</h2>
      </div>

      {/* Not a <form>: the embedded sign-in panel owns one, and nested forms
          collapse so Connect would submit the join instead. Enter in either
          join field submits through onKeyDown. */}
      <div className="flex flex-col">
        <Step
          number={1}
          title={signedIn ? "Connected account" : "Connect to dohc Drive or your own server"}
          state={joining && signedIn ? "done" : "current"}
          summary={gate.kind === "signed-in" ? gate.email : undefined}
        >
          {gate.kind === "checking" ? (
            <p className="m-0 text-xs text-subtle">Checking your server connection…</p>
          ) : gate.kind === "check-failed" ? (
            <RetryRow testId="join-check-failed" onRetry={checkSession} />
          ) : gate.kind === "signed-in" ? (
            <CloudAccountRow
              email={gate.email}
              serverUrl={gate.serverUrl}
              onSettled={checkSession}
              onError={(report) => props.onConnectionError?.(report)}
            />
          ) : (
            <CloudLogin
              onConnected={checkSession}
              handOffSession
              showDrive
              embedded
              untitled
              onConnectionError={props.onConnectionError}
              initialServerUrl={props.initialServerUrl}
            />
          )}
        </Step>

        <Step number={2} title="Choose a synced home" state={fieldState}>
          {gate.kind === "signed-in" ? (
            <SyncedHomesList
              account={gate.account}
              selected={manual ? "" : code}
              disabled={joining || picking}
              onPick={(picked) => {
                if (!manual && picked === code) return;
                setManual(false);
                selectCode(picked);
              }}
            />
          ) : null}
          {manual ? (
            <>
              <label className="w-fit text-xs text-muted" htmlFor="join-sync-code">
                Workspace code
              </label>
              <input
                ref={codeField}
                id="join-sync-code"
                data-testid="join-sync-code"
                value={code}
                onChange={(event) => {
                  setCodeTouched(true);
                  selectCode(event.currentTarget.value);
                }}
                onBlur={() => {
                  if (!codeTouched && code.trim() === "") return;
                  setFieldError("code", code.trim() ? undefined : CODE_ERROR);
                }}
                aria-invalid={fieldErrors.code ? true : undefined}
                aria-describedby={fieldErrors.code ? "join-sync-code-error" : undefined}
                placeholder="dohc-sync:…"
                spellCheck={false}
                // In view but fixed while a join runs, so its answer is about what shows.
                readOnly={joining}
                onKeyDown={onEnter}
                className={`h-9 w-full rounded-md border bg-bg px-3 font-mono text-[13px] text-ink placeholder:text-subtle ${fieldErrors.code ? "border-danger focus:border-danger!" : "border-line focus:border-ink"}`}
              />
            </>
          ) : (
            <button
              type="button"
              disabled={joining || picking}
              className="w-fit text-xs text-muted underline underline-offset-2 hover:text-ink"
              onClick={() => {
                selectCode("");
                setCodeTouched(false);
                setManual(true);
              }}
            >
              Use a workspace code
            </button>
          )}
          {fieldErrors.code ? (
            <FieldError id="join-sync-code-error">{fieldErrors.code}</FieldError>
          ) : null}
          {needsPassphrase ? (
            <>
              <label htmlFor="join-sync-passphrase" className="w-fit text-[12px] text-muted">
                Protected-file passphrase
              </label>
              <input
                ref={passphraseField}
                id="join-sync-passphrase"
                data-testid="join-sync-passphrase"
                value={passphrase}
                type="password"
                spellCheck={false}
                readOnly={joining}
                onChange={(event) => {
                  setPassphraseTouched(true);
                  setPassphrase(event.currentTarget.value);
                  setFieldError("passphrase", undefined);
                }}
                // Adds only the empty error: one that failed to unlock stays until edited.
                onBlur={() => {
                  if (!passphraseTouched && !passphrase) return;
                  if (!passphrase) setFieldError("passphrase", PASSPHRASE_ERROR);
                }}
                aria-invalid={fieldErrors.passphrase ? true : undefined}
                aria-describedby={fieldErrors.passphrase ? "join-sync-passphrase-error" : undefined}
                onKeyDown={onEnter}
                className={`h-9 w-full rounded-md border bg-bg px-3 text-[13px] text-ink placeholder:text-subtle ${fieldErrors.passphrase ? "border-danger focus:border-danger!" : "border-line focus:border-ink"}`}
              />
              {fieldErrors.passphrase ? (
                <FieldError id="join-sync-passphrase-error">{fieldErrors.passphrase}</FieldError>
              ) : null}
            </>
          ) : null}
        </Step>

        <Step number={3} title="Choose an empty folder on this computer" state={fieldState} last>
          <FolderChip
            ref={folderChip}
            folder={folder ? displayPath(folder) : null}
            placeholder={usedFolder ? "Choose another empty folder" : "Choose an empty folder"}
            testId="join-choose-folder"
            errorId={fieldErrors.folder ? "join-choose-folder-error" : undefined}
            disabled={joining || picking}
            onClick={() => void chooseFolder()}
          />
          {fieldErrors.folder ? (
            <FieldError id="join-choose-folder-error">{fieldErrors.folder}</FieldError>
          ) : null}
          {usedFolder ? (
            <p data-testid="join-used-folder" className="m-0 text-xs text-muted">
              Files from the last attempt stay in {displayPath(usedFolder)}.
            </p>
          ) : null}

          {error ? (
            <p
              data-testid="join-error"
              role="alert"
              className="m-0 text-xs leading-relaxed text-danger"
            >
              {error}
            </p>
          ) : null}
          <PrimaryButton
            type="button"
            data-testid="join-workspace-start"
            onClick={() => void join()}
            disabled={joining || picking || (!manual && !code)}
            className="mt-2"
          >
            {joining ? "Joining…" : "Join workspace"}
          </PrimaryButton>
        </Step>
      </div>
    </div>
  );
}
