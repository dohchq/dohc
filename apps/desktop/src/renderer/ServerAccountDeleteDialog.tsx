import { CloudOff, Folder, UserX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatStoredBytes, type ServerAccountDeletionPreview } from "@dohc/cli/account";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { openLinkExternally } from "./linkActivation";
import { Overlay } from "./Overlay";
import { DangerButton, SecondaryButton } from "./ui/controls";
import {
  ConfirmActions,
  ConfirmationCard,
  ConfirmationHead,
  confirmPanel,
} from "./ui/ConfirmDialog";
import { PendingState } from "./ui/PendingState";

export interface ServerAccountDeleted {
  finished: boolean;
  email: string;
  server: string;
  disconnectError: string | null;
}

export interface ServerAccountDeleteDialogProps {
  // The account the panel shows. A different session gets a new dialog.
  email: string;
  server: string;
  onClose(): void;
  onDeleted(deleted: ServerAccountDeleted): void;
  // The owner raises the toast and the Notices row. Its Try again opens a
  // new review.
  onError(message: string, cause: unknown): void;
}

export function ServerAccountDeleteDialog(props: ServerAccountDeleteDialogProps) {
  return <Delete key={`${props.server}\n${props.email}`} {...props} />;
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function Delete(props: ServerAccountDeleteDialogProps) {
  const [preview, setPreview] = useState<ServerAccountDeletionPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState("");
  // Inline only for what the person can act on in this dialog.
  const [passwordProblem, setPasswordProblem] = useState<string | null>(null);
  const [changed, setChanged] = useState<string | null>(null);
  // Every response checks that it answers the newest request of a dialog
  // still open, so a slow answer never repaints a later one.
  const alive = useRef(true),
    request = useRef(0);
  // A review belongs to the session that produced it, so a session change
  // ends it. A sent delete still answers: the answer names the account it
  // deleted, and that deletion's own disconnect changes the session.
  const sent = useRef(false),
    sessionChanged = useRef(false);

  async function load(changedReason?: string) {
    const token = ++request.current;
    sent.current = false;
    setBusy(true);
    setDeleting(false);
    setPreview(null);
    setPassword("");
    setPasswordProblem(null);
    setChanged(changedReason ?? null);
    try {
      const result = await bridge().previewServerAccountDeletion({});
      if (!alive.current || request.current !== token) return;
      setPreview(result);
    } catch (cause) {
      if (!alive.current || request.current !== token) return;
      props.onError(
        ipcErrorMessage(cause, "dohc could not load what deleting this account removes."),
        cause,
      );
    } finally {
      if (alive.current && request.current === token) setBusy(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      request.current++;
    };
  }, []);

  useEffect(
    () =>
      bridge().onCloudSessionChanged(() => {
        if (sent.current) {
          sessionChanged.current = true;
          return;
        }
        request.current++;
        props.onClose();
      }),
    [],
  );

  async function deleteAccount() {
    if (!preview || busy || !password) return;
    const token = ++request.current;
    sent.current = true;
    sessionChanged.current = false;
    setBusy(true);
    setDeleting(true);
    setPasswordProblem(null);
    try {
      const result = await bridge().deleteServerAccount({
        server: preview.server,
        previewToken: preview.previewToken,
        password,
      });
      if (!alive.current || request.current !== token) return;
      if (result.ok) {
        props.onDeleted({
          finished: result.finished,
          email: result.email,
          server: result.server,
          disconnectError: result.disconnectError,
        });
        return;
      }
      if (sessionChanged.current) {
        props.onClose();
        return;
      }
      if (result.code === "preview-changed") {
        void load("The account data changed, or this review expired. Check the updated list.");
        return;
      }
      if (result.code === "rate-limited") {
        props.onError(result.reason, new Error(result.reason));
        return;
      }
      setPassword("");
      setPasswordProblem("The password is incorrect.");
    } catch (cause) {
      if (!alive.current || request.current !== token) return;
      props.onError(ipcErrorMessage(cause, "dohc could not delete this account."), cause);
    } finally {
      if (alive.current && request.current === token) {
        sent.current = false;
        setBusy(false);
        setDeleting(false);
      }
    }
  }

  const server = preview?.server ?? props.server;
  return (
    <Overlay
      appearance="warning"
      onClose={deleting ? undefined : props.onClose}
      panelProps={confirmPanel(
        "delete-server-account-title",
        preview
          ? "delete-server-account-server delete-server-account-facts"
          : "delete-server-account-server",
      )}
    >
      <ConfirmationCard icon={UserX} intent="danger" testId="server-account-delete">
        {/* `contents`, so each part stays a part of the card's column. */}
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void deleteAccount();
          }}
        >
          <ConfirmationHead
            titleId="delete-server-account-title"
            bodyId="delete-server-account-server"
            title={`Delete ${preview?.email ?? props.email} on this server?`}
          >
            <p className="text-[12px] text-subtle" data-testid="server-account-delete-server">
              {server}
            </p>
          </ConfirmationHead>
          {changed ? (
            <p
              role="status"
              data-testid="server-account-delete-changed"
              className="m-0 text-[13px] text-warning"
            >
              {changed}
            </p>
          ) : null}
          {!preview ? (
            <PendingState label="Loading deletion details…" />
          ) : (
            <>
              <section
                data-testid="server-account-delete-scope"
                className="flex flex-col gap-2 text-[13px]"
              >
                <h3 className="m-0 text-[12px] font-semibold">The server deletes</h3>
                {preview.workspaces.length === 0 && preview.workspacesElsewhere === 0 ? (
                  <p className="m-0 text-muted">Only this account, with no synced workspaces</p>
                ) : (
                  <ul
                    className="m-0 flex list-none flex-col gap-1 p-0"
                    aria-label="Workspaces the server deletes"
                  >
                    {preview.workspaces.map((workspace) => (
                      <li key={workspace.workspaceId} className="flex items-center gap-1.5">
                        <Folder size={13} aria-hidden className="shrink-0 text-subtle" />
                        <span className="truncate" title={workspace.name}>
                          {workspace.name}
                        </span>
                      </li>
                    ))}
                    {preview.workspacesElsewhere > 0 ? (
                      <li
                        data-testid="server-account-delete-elsewhere"
                        className="flex items-center gap-1.5 text-muted"
                      >
                        <CloudOff size={13} aria-hidden className="shrink-0 text-subtle" />
                        {counted(preview.workspacesElsewhere, "workspace", "workspaces")} not on
                        this computer
                      </li>
                    ) : null}
                  </ul>
                )}
                <p className="m-0 text-muted" data-testid="server-account-delete-size">
                  {formatStoredBytes(preview.storedBytes)} of files, data, apps, chats, and history
                </p>
                {preview.ownedShareCount > 0 ? (
                  <p className="m-0 text-muted" data-testid="server-account-delete-shares">
                    {preview.ownedShareCount === 1
                      ? "1 share you own ends."
                      : `${preview.ownedShareCount} shares you own end.`}{" "}
                    People you shared with lose access and keep their copies.
                  </p>
                ) : null}
                <p className="m-0 text-muted" data-testid="server-account-delete-grants">
                  Your access to received shares ends.
                </p>
              </section>
              <div
                id="delete-server-account-facts"
                className="flex flex-col gap-1 text-[13px] text-muted"
              >
                <p className="m-0">Workspaces on this computer stay, with their files.</p>
                <p className="m-0 text-danger">
                  This cannot be undone. If you create an account again later, this server will not
                  accept your old copies of these workspaces.
                </p>
                <p className="m-0">The server's backups keep this data until they expire.</p>
              </div>
              {preview.hasPassword === false ? (
                <p data-testid="server-account-delete-set-password" className="m-0 text-[13px]">
                  This account signs in without a password.{" "}
                  <button
                    type="button"
                    className="text-ink underline underline-offset-2"
                    onClick={() =>
                      void openLinkExternally(
                        `${preview.server.replace(/\/+$/u, "")}/account/forgot-password`,
                      )
                    }
                  >
                    Set a password first to confirm account deletion
                  </button>
                  . Setting one signs this computer out, so sign in again before you delete.
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  <label className="block text-[12px] font-medium text-subtle">
                    Server account password
                    <input
                      type="password"
                      autoComplete="current-password"
                      data-testid="server-account-delete-password"
                      value={password}
                      disabled={busy}
                      aria-invalid={passwordProblem !== null}
                      aria-describedby={
                        passwordProblem !== null
                          ? "server-account-delete-password-problem"
                          : undefined
                      }
                      onChange={(event) => {
                        setPassword(event.currentTarget.value);
                        setPasswordProblem(null);
                      }}
                      className="mt-1 w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle focus:border-ink"
                    />
                  </label>
                  {passwordProblem ? (
                    <p
                      id="server-account-delete-password-problem"
                      role="alert"
                      data-testid="server-account-delete-password-problem"
                      className="m-0 text-xs text-danger"
                    >
                      {passwordProblem}
                    </p>
                  ) : null}
                </div>
              )}
            </>
          )}
          <ConfirmActions>
            <SecondaryButton disabled={deleting} onClick={props.onClose}>
              Cancel
            </SecondaryButton>
            <DangerButton
              type="submit"
              data-testid="server-account-delete-confirm"
              disabled={busy || !preview || !password}
            >
              {deleting ? "Deleting…" : "Delete account"}
            </DangerButton>
          </ConfirmActions>
        </form>
      </ConfirmationCard>
    </Overlay>
  );
}
