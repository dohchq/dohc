import { TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { GroupRuleLevel, MemberLevel } from "@dohc/security-contract/workspace-members";
import { Overlay } from "../../../../desktop/src/renderer/Overlay";
import { GroupAccessPicker } from "./GroupSettingsDialog";
import {
  FieldError,
  PrimaryButton,
  SecondaryButton,
} from "../../../../desktop/src/renderer/ui/controls";
import { isComposingKey } from "../../../../desktop/src/renderer/ui/keys";

export type GroupType = "chat" | "posts" | "both";

/**
 * Whether New group offers the Members picker: the member level when it can,
 * "offline" when the relay can't be reached, and null when no one else is in
 * the workspace.
 */
export type NewGroupAccess = { memberLevel: MemberLevel } | "offline" | null;

const FIELD =
  "w-full rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] text-ink placeholder:text-subtle aria-invalid:border-danger aria-invalid:focus:border-danger! aria-invalid:focus:shadow-[inset_0_-1px_0_var(--dohc-danger)]!";

export function NewGroupDialog(props: {
  onCreate: (input: {
    name: string;
    type: GroupType;
    purpose: string;
    level?: GroupRuleLevel;
  }) => Promise<string | null>;
  access?: () => Promise<NewGroupAccess>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [access, setAccess] = useState<NewGroupAccess>(null);
  const [level, setLevel] = useState<GroupRuleLevel | null>(null);
  const accessRef = useRef(props.access);
  useEffect(() => {
    let current = true;
    accessRef.current?.().then(
      (answer) => {
        if (current) setAccess(answer);
      },
      () => {
        if (current) setAccess("offline");
      },
    );
    return () => {
      current = false;
    };
  }, []);
  const [nameMissing, setNameMissing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const id = useId();
  const named = name.trim().length > 0;

  async function create() {
    if (busyRef.current) return;
    if (!named) {
      setNameMissing(true);
      nameRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const failed = await props.onCreate({
        name: name.trim(),
        type: "both",
        purpose: purpose.trim(),
        ...(level !== null && access !== null && access !== "offline" ? { level } : {}),
      });
      if (failed !== null) setFailure(failed);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Overlay
      onClose={() => {
        if (!busyRef.current) props.onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        data-testid="chats-new-channel-dialog"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
        onKeyDown={(event) => {
          const { target } = event;
          const field =
            target instanceof HTMLInputElement ||
            (target instanceof HTMLElement && target.getAttribute("role") === "radio");
          if (event.key !== "Enter" || isComposingKey(event) || !field) return;
          event.preventDefault();
          void create();
        }}
        className="dohc-elevated flex w-[480px] max-w-[calc(100vw-2rem)] flex-col gap-6 rounded-xl border border-line bg-panel p-6"
      >
        <h2 id={`${id}-title`} className="m-0 text-base font-semibold text-ink">
          New Group
        </h2>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-name`} className="dohc-section-label">
              Name
            </label>
            <input
              ref={nameRef}
              id={`${id}-name`}
              data-testid="chats-new-channel-name"
              autoFocus
              value={name}
              maxLength={80}
              disabled={busy}
              aria-invalid={nameMissing && !named}
              aria-describedby={nameMissing && !named ? `${id}-name-error` : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setNameMissing(false);
              }}
              className={FIELD}
            />
            {nameMissing && !named ? (
              <FieldError id={`${id}-name-error`} testId="chats-new-channel-name-error">
                Give the Group a name.
              </FieldError>
            ) : null}
          </div>
          <div className="flex flex-col gap-2">
            <label htmlFor={`${id}-purpose`} className="dohc-section-label">
              What it&apos;s for <span className="ml-1 font-normal">Optional</span>
            </label>
            <input
              id={`${id}-purpose`}
              data-testid="chats-new-channel-purpose"
              value={purpose}
              maxLength={200}
              disabled={busy}
              onChange={(event) => setPurpose(event.target.value)}
              className={FIELD}
            />
          </div>
          {access !== null ? (
            <div data-testid="chats-new-channel-access" className="flex flex-col gap-2">
              <span className="dohc-section-label">Access</span>
              {access === "offline" ? (
                <p
                  data-testid="chats-new-channel-access-offline"
                  className="m-0 text-[12px] text-muted"
                >
                  Members will see this Group. Choose access in Group settings once you&apos;re
                  connected.
                </p>
              ) : (
                <GroupAccessPicker
                  level={level}
                  memberLevel={access.memberLevel}
                  disabled={busy}
                  onChange={setLevel}
                />
              )}
            </div>
          ) : null}
        </div>
        <div className="flex flex-col gap-3">
          {failure ? (
            <p
              role="alert"
              data-testid="chats-new-channel-error"
              className="m-0 flex items-start gap-2 text-[12px] text-danger"
            >
              <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0" />
              {failure}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <SecondaryButton
              data-testid="chats-new-channel-cancel"
              disabled={busy}
              onClick={props.onClose}
            >
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit" data-testid="chats-new-channel-submit" disabled={busy}>
              {busy ? "Creating…" : "Create Group"}
            </PrimaryButton>
          </div>
        </div>
      </form>
    </Overlay>
  );
}
