import { FilePlus2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { bridge } from "./bridge";
import { Overlay } from "./Overlay";
import { ConfirmActions, ConfirmationCard, FOCUS_RING, confirmPanel } from "./ui/ConfirmDialog";
import { FieldError, PrimaryButton, SecondaryButton } from "./ui/controls";
import { withMarkdownDefault } from "./workbench/new-file-name";
import { ipcErrorMessage } from "./ipcError";
import { workspaceDestinationError } from "@dohc/workspace-contracts/workspace-paths";

export function NewFileDialog(props: {
  workspaceId: string;
  onClose: () => void;
  onCreated: (path: string) => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const id = useId();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  function close() {
    if (pendingRef.current) return;
    props.onClose();
  }

  async function create() {
    if (pendingRef.current) return;
    const relativePath = withMarkdownDefault(name.trim());
    if (!relativePath) {
      setError("Enter a file name.");
      return;
    }
    const platform = window.dohcDesktop?.platform ?? "";
    const invalidName =
      workspaceDestinationError(name, platform) ??
      workspaceDestinationError(relativePath, platform);
    if (invalidName) {
      setError(invalidName);
      return;
    }
    inputRef.current?.focus();
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await bridge().createWorkspaceFile({
        workspaceId: props.workspaceId,
        relativePath,
        initialText: "",
      });
      props.onCreated(result.path);
    } catch (cause) {
      setError(ipcErrorMessage(cause));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return (
    <Overlay onClose={close} panelProps={confirmPanel(`${id}-title`)}>
      <ConfirmationCard icon={FilePlus2} testId="new-file-dialog">
        <h2 id={`${id}-title`} className="m-0 break-words text-base font-semibold text-ink">
          New file
        </h2>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <div>
            <label
              htmlFor={`${id}-name`}
              className="mb-1.5 block text-[12px] font-medium text-muted"
            >
              File name
            </label>
            <input
              id={`${id}-name`}
              spellCheck={false}
              ref={inputRef}
              type="text"
              placeholder="e.g. notes/today.md"
              readOnly={pending}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : undefined}
              className={`w-full rounded-md border ${error ? "border-danger focus:border-danger! focus:shadow-[inset_0_-1px_0_var(--dohc-danger)]!" : "border-line"} bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle`}
            />
            {error ? (
              <FieldError id={`${id}-error`} className="mt-1.5">
                {error}
              </FieldError>
            ) : null}
          </div>
          <ConfirmActions>
            <SecondaryButton className={FOCUS_RING} onClick={close} disabled={pending}>
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit" className={FOCUS_RING} disabled={pending}>
              {pending ? "Creating…" : "Create file"}
            </PrimaryButton>
          </ConfirmActions>
        </form>
      </ConfirmationCard>
    </Overlay>
  );
}
