import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FilePenLine, ArrowUpRight } from "lucide-react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { Overlay, dialogPanel } from "../Overlay";
import { basenameOf } from "../path";
import { registerPendingEditorDraft } from "../pendingEditorDrafts";
import { PrimaryButton, SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { useRequestSequence } from "../useRequestSequence";
import type { FileContext } from "./CanvasFile";

type Props = { ctx: FileContext; path: string; revision: number };

export function OfficeActions(props: Props) {
  const requests = useRequestSequence([props.ctx.workspaceId, props.path]);
  const [editing, setEditing] = useState(false);
  return (
    <>
      <div className="cv-doc-bar">
        <button type="button" className="cv-btn" onClick={() => setEditing(true)}>
          <FilePenLine size={15} /> Edit a copy
        </button>
        <button
          type="button"
          className="cv-btn"
          onClick={() => {
            const token = requests.next();
            void bridge()
              .openFileExternally({ workspaceId: props.ctx.workspaceId, relativePath: props.path })
              .catch((error) => {
                if (requests.isCurrent(token)) props.ctx.report("Could not open the file.", error);
              });
          }}
        >
          <ArrowUpRight size={15} /> Open in default app
        </button>
      </div>
      {editing &&
        createPortal(<OfficeEditor {...props} close={() => setEditing(false)} />, document.body)}
    </>
  );
}

function OfficeEditor({ ctx, path, revision, close }: Props & { close: () => void }) {
  const { workspaceId } = ctx;
  const name = basenameOf(path);
  const [origin] = useState(() => "dohc-office://" + crypto.randomUUID());
  const [initial] = useState(revision);
  const { value, error } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, path, origin]),
    load: () => bridge().readOfficeFile({ workspaceId, relativePath: path }),
  });
  const port = useRef<MessagePort | null>(null);
  const [ready, setReady] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, fail] = useState("");
  const [discard, setDiscard] = useState(false);
  const request = useRef<number | "idle" | "saving">("idle");
  const sequence = useRef(0);
  const deadline = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [result, saved] = useState<string>();
  const pending = useRef(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);

  // Closing the whole application or switching versions must also account
  // for edits that have not yet been committed as a separate file.
  useLayoutEffect(() => {
    const remove = registerPendingEditorDraft(
      () => pending.current,
      async () => {
        if (pending.current) throw new Error("Save or close the Office copy first.");
      },
      () => {},
      () => ({ workspaceId, path }),
    );
    return () => {
      pending.current = false;
      remove();
      clearTimeout(deadline.current);
      port.current?.close();
      port.current = null;
    };
  }, [workspaceId, path]);

  useEffect(() => {
    if (!value || ready || problem) return;
    const timeout = setTimeout(
      () => fail("The editor took more than 30 seconds to open. Try the default app."),
      30000,
    );
    return () => clearTimeout(timeout);
  }, [value, ready, problem]);

  function connect() {
    const target = frame.current?.contentWindow;
    if (!target || !value || port.current) return;
    const { port1, port2 } = new MessageChannel();
    port.current = port1;
    port1.onmessage = ({ data }) => {
      if (port.current !== port1) return;
      switch (data?.kind) {
        case "ready":
          pending.current = true;
          setReady(true);
          fail("");
          break;
        case "changed":
          pending.current = true;
          break;
        case "request":
          saveButton.current?.focus();
          setConfirm(true);
          break;
        case "error":
          if (
            request.current !== "saving" &&
            (data.id === undefined || request.current === data.id)
          ) {
            clearTimeout(deadline.current);
            request.current = "idle";
            setBusy(false);
            fail("The editor couldn’t complete that action. Check the file in its default app.");
          }
          break;
        case "export": {
          if (
            typeof request.current !== "number" ||
            data.id !== request.current ||
            !(data.bytes instanceof Uint8Array)
          )
            return;
          clearTimeout(deadline.current);
          request.current = "saving";
          void bridge()
            .saveOfficeCopy({
              workspaceId,
              relativePath: path,
              bytes: data.bytes,
              versionId: value.versionId,
            })
            .then(
              (copy) => {
                if (port.current !== port1) return;
                pending.current = false;
                port1.close();
                port.current = null;
                saved(copy.path);
                setBusy(false);
              },
              (reason) => {
                if (port.current !== port1) return;
                request.current = "idle";
                setBusy(false);
                fail(
                  ipcErrorMessage(reason, "Could not save this copy. Check Files before retrying."),
                );
              },
            );
          break;
        }
      }
    };
    target.postMessage({ name, bytes: value.bytes }, origin, [port2]);
  }
  function askClose() {
    if (busy) return;
    if (ready && !result) setDiscard(true);
    else close();
  }
  function save() {
    if (!ready || !port.current || request.current !== "idle") return;
    fail("");
    setConfirm(false);
    const id = ++sequence.current;
    request.current = id;
    pending.current = true;
    setBusy(true);
    deadline.current = setTimeout(() => {
      if (request.current !== id) return;
      request.current = "idle";
      setBusy(false);
      fail(
        "The editor took more than 30 seconds to export. Nothing was written. Try saving again.",
      );
    }, 30000);
    port.current.postMessage({ kind: "export", id });
  }
  return (
    <Overlay
      onClose={askClose}
      panelProps={{
        ...dialogPanel("Edit a copy of " + name),
        className:
          "flex h-[85vh] w-full min-w-0 flex-col overflow-hidden rounded-xl bg-panel text-ink shadow-xl",
      }}
    >
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3 text-sm">
        <strong className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </strong>
        {result ? (
          <>
            <span role="status">Saved {basenameOf(result)}</span>
            <SecondaryButton onClick={close}>Done</SecondaryButton>
            <PrimaryButton
              onClick={() => {
                close();
                ctx.open({ kind: "file", path: result });
              }}
            >
              Show on canvas
            </PrimaryButton>
          </>
        ) : discard ? (
          <>
            <span>Discard your edits? The original is unchanged.</span>
            <SecondaryButton onClick={() => setDiscard(false)}>Keep editing</SecondaryButton>
            <PrimaryButton onClick={close}>Discard edits</PrimaryButton>
          </>
        ) : (
          <>
            <SecondaryButton disabled={busy} onClick={askClose}>
              Close
            </SecondaryButton>
            <PrimaryButton ref={saveButton} disabled={!ready || busy} onClick={save}>
              {busy ? "Saving…" : "Save a copy"}
            </PrimaryButton>
          </>
        )}
      </div>
      {result ? (
        <div className="grid flex-1 place-items-center px-4 text-sm">
          Your copy is beside the original in Files. The original hasn’t changed.
        </div>
      ) : (
        <>
          <div className="px-4 py-2 text-xs text-muted">
            {initial !== revision && "The original changed while you were editing. "}
            {confirm && "Choose Save a copy to continue. "}
            Saves beside the original. People with access to the folder may see the copy. Check
            formatting and calculations before relying on it.
          </div>
          {error || problem ? (
            <div role="alert" className="px-4 py-2 text-sm">
              {problem || ipcErrorMessage(error, "Could not open this file.")}
            </div>
          ) : null}
          {value ? (
            <iframe
              ref={frame}
              title={"Edit " + name}
              className="min-h-0 w-full flex-1 border-0"
              inert={busy || discard}
              // oxlint-disable-next-line react/iframe-missing-sandbox -- Module workers need the editor's own origin. It is unique per file and never the desktop origin.
              sandbox="allow-scripts allow-same-origin"
              src={origin + "/index.html"}
              onLoad={connect}
            />
          ) : (
            !error && <div className="cv-doc-state">Opening…</div>
          )}
        </>
      )}
    </Overlay>
  );
}
