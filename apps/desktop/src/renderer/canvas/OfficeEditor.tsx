import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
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

const EditOffice = createContext<((path: string) => void) | null>(null);
type Destination = { workspaceId: string; showCopy?: (path: string) => void };

// The card may vanish during sync, a rename or a layout change. Keep the open
// file and its version in the home until the person saves or discards it.
export function OfficeHost({
  children,
  revisionFor,
  ...destination
}: Destination & { children: ReactNode; revisionFor: (path: string) => number }) {
  const [path, edit] = useState<string>();
  return (
    <EditOffice.Provider value={edit}>
      {children}
      {path &&
        createPortal(
          <OfficeEditor
            {...destination}
            path={path}
            revision={revisionFor(path)}
            close={() => edit(undefined)}
          />,
          document.body,
        )}
    </EditOffice.Provider>
  );
}

export function OfficeActions(props: { ctx: FileContext; path: string }) {
  const requests = useRequestSequence([props.ctx.workspaceId, props.path]);
  const edit = useContext(EditOffice);
  if (!edit) return null;
  return (
    <>
      <div className="cv-doc-bar">
        <button type="button" className="cv-btn" onClick={() => edit(props.path)}>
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
    </>
  );
}

function exportWarning(reason: unknown) {
  switch (reason) {
    case "formula":
      return "Some formulas still use the old sheet name. Check the totals in this copy.";
    case "formatting":
      return "Some paragraphs will keep their original formatting.";
    case "structure":
      return "Some document structure or formatting will be lost in this copy.";
    default:
      return "Some workbook references could not be updated in this copy.";
  }
}

function OfficeEditor({
  workspaceId,
  showCopy,
  path,
  revision,
  close,
}: Destination & { path: string; revision: number; close: () => void }) {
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
  const [review, setReview] = useState<{ message: string; write: () => void }>();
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
            request.current === "idle" ||
            (typeof request.current === "number" && request.current === data.id)
          ) {
            clearTimeout(deadline.current);
            request.current = "idle";
            setBusy(false);
            fail("The editor could not complete that action. Check the file in its default app.");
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
          if (data.bytes.byteLength > MAX_VERSIONED_BINARY_FILE_BYTES) {
            request.current = "idle";
            setBusy(false);
            fail(
              `Editing allows 10 MiB (10,485,760 bytes). This copy uses ${data.bytes.byteLength.toLocaleString("en-US")} bytes. Reduce its size before saving.`,
            );
            return;
          }
          const write = () => {
            if (port.current !== port1 || request.current !== data.id) return;
            setReview(undefined);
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
                    ipcErrorMessage(
                      reason,
                      "Could not save this copy. Check Files before retrying.",
                    ),
                  );
                },
              );
          };
          if (data.warning) setReview({ message: exportWarning(data.warning), write });
          else write();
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
            {showCopy && (
              <PrimaryButton
                onClick={() => {
                  close();
                  showCopy(result);
                }}
              >
                Show on canvas
              </PrimaryButton>
            )}
          </>
        ) : review ? (
          <>
            <span role="alert">{review.message}</span>
            <SecondaryButton
              onClick={() => {
                request.current = "idle";
                setReview(undefined);
                setBusy(false);
              }}
            >
              Keep editing
            </SecondaryButton>
            <PrimaryButton onClick={review.write}>Save anyway</PrimaryButton>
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
