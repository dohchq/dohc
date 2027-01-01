import { Check } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  MAX_CANVAS_SHARE_LISTS,
  SHARE_ACCESS_VALUES,
} from "@dohc/security-contract/share-selector";
import { isComposingKey } from "./ui/keys";
import type {
  CreateRelaySharePayload,
  CreateRelayShareResult,
  ShareAccess,
} from "../ipc/bridgeContract";
import { AutomationShareNote, useAutomationShareCheck } from "./automationShareCheck";
import {
  CanvasShareLists,
  includedLists,
  pickedAt,
  type CanvasListsRead,
  type ListPick,
  type Picked,
} from "./canvas/CanvasShareLists";
import { CanvasInvitation } from "./canvas/CanvasInvitation";
import { CanvasShareFiles } from "./canvas/CanvasShareFiles";
import type { RelayShareTarget } from "./RelayShareDialog";
import { bridge } from "./bridge";
import { ipcErrorMessage } from "./ipcError";
import { FieldError, PrimaryButton, RetryRow } from "./ui/controls";
import { CopyButton } from "./ui/CopyButton";
import { nextInvitationCopy } from "./invitationCopy";
import { ShareAccessMenu } from "./shareAccess";
import { INVITATION_SECRET } from "./shareCopySecrets";
import { useRequestSequence } from "./useRequestSequence";
import { isEmail } from "./workbench/memberPicker";

const CORE_LEVELS = ["view", "edit"] as const;
const NO_LISTS: CanvasListsRead = {
  lists: [],
  collections: [],
  files: [],
  inventory: undefined,
  missed: false,
  retry: async () => undefined,
  pending: false,
  roomRead: { wire: null },
  roomFailed: false,
  retryRoom: () => undefined,
  readRoom: async () => null,
};
const NO_ROOM = "This canvas's Room isn't on your server yet. Share turns on when it arrives.";

// A canvas share also offers Comment, which lets the person post in its Room.
export function accessOptions(
  target: RelayShareTarget,
): ReadonlyArray<{ value: ShareAccess; testId: string }> {
  const levels = target.kind === "paths" && target.canvas ? SHARE_ACCESS_VALUES : CORE_LEVELS;
  return levels.map((value) => ({
    value,
    testId: `share-access-${value}`,
  }));
}

/** The picked folders that still hold a list on the canvas. */
const stillOffered = (offered: CanvasListsRead["collections"], picked: readonly string[]) =>
  picked.filter((path) => offered.some((list) => list.path === path));

export function invitationEmailLimitWords({
  sent,
  limit,
  windowHours,
}: NonNullable<CreateRelayShareResult["invitationEmailLimit"]>): string {
  return `No email sent. You used ${sent} of ${limit} invitation email attempts in the last ${windowHours} ${windowHours === 1 ? "hour" : "hours"}.`;
}

function whyNoEmail(result: CreateRelayShareResult): string {
  if (result.invitationEmail === "limit" && result.invitationEmailLimit)
    return invitationEmailLimitWords(result.invitationEmailLimit);
  if (result.invitationEmail === "failed")
    return "dohc could not send the email. In a minute, choose Resend invitation from their access menu.";
  return "Copy the invitation and send it to them.";
}

export function EmailShareForm(props: {
  workspaceId: string;
  target: RelayShareTarget;
  // People whose invitation this form no longer offers to copy: their access
  // was removed here, or it ended.
  retiredGrantIds?: readonly string[];
  showInitialEmailStatus?: boolean;
  // With a canvas target: the lists on it that the owner can include.
  canvasLists?: CanvasListsRead;
  // Changes whenever this dialog changes who has the target, by email or link.
  sharesRevision?: string;
  // A share was made, so whoever lists this selection's people shows them.
  onCreated?: (person: {
    shareId: string;
    grantId: string;
    name: string;
    access: ShareAccess;
    collections?: readonly string[];
    browserInvitation: boolean;
  }) => void;
  onSent?: () => void;
  // Who has access now. It gives way to what an invitation includes while
  // someone is being invited.
  children?: ReactNode;
}) {
  const [email, setEmail] = useState("");
  const [access, setAccess] = useState<ShareAccess>("view");
  // A canvas's lists the owner includes, each with the actions chosen. None at first.
  const canvas = props.target.kind === "paths" ? props.target.canvas : undefined;
  const lists = props.canvasLists ?? NO_LISTS;
  const [picked, setPicked] = useState<Picked>({});
  // The folders of the Document Collections the owner includes.
  const [folders, setFolders] = useState<readonly string[]>([]);
  // Picks belong to one invite: once one is tried and doesn't go through, a new address starts over.
  const [tried, setTried] = useState(false);
  // A file is moving into or out of the canvas, which changes what Share sends.
  const [moving, setMoving] = useState(false);
  const [phase, setPhase] = useState<"idle" | "checking" | "creating">("idle");
  const [error, setError] = useState<{ words: string; address: boolean } | null>(null);
  const [made, setInvited] = useState<{
    result: CreateRelayShareResult;
    share: { recipientEmail: string; access: ShareAccess };
  } | null>(null);
  const invited = made && !props.retiredGrantIds?.includes(made.result.grantId) ? made : null;
  const initialEmail = props.showInitialEmailStatus === false ? null : invited?.result;
  const errorId = useId();
  const form = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // RelayShareDialog keys this form by the canonical target, so changing the
  // target unmounts it and drops its pending work.
  const requests = useRequestSequence([props.workspaceId]);
  const automations = useAutomationShareCheck(props.workspaceId, props.target);
  useEffect(() => {
    setInvited(null);
    setPhase("idle");
    setError(null);
  }, [props.workspaceId]);
  // Lists read again keep only the picks made under the rules they still have.
  useEffect(() => {
    setPicked((now) => pickedAt(lists.lists, now, access));
  }, [lists.lists, access]);
  useEffect(() => {
    setFolders((now) => stillOffered(lists.collections, now));
  }, [lists.collections]);
  // After a fresh Room read, its own status replaces any preflight warning.
  useEffect(() => {
    if (lists.roomRead) setError((now) => (now?.words === NO_ROOM ? null : now));
  }, [lists.roomRead]);
  // The lists a refusal was made under, until a read of them answers.
  const [refusedUnder, setRefusedUnder] = useState<CanvasListsRead["lists"] | null>(null);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const free = focused === null || focused === document.body;
    if ((made || error) && (free || form.current?.contains(focused))) field.current?.focus();
  }, [made, error]);

  const included = useMemo(
    () => includedLists(lists.lists, picked, access),
    [lists.lists, picked, access],
  );
  // A failed description can drop a pick, even if a retry later restores
  // the same rules. Only send the actions still shown after preflight.
  const collections = useMemo(
    () => stillOffered(lists.collections, folders),
    [lists.collections, folders],
  );
  const grant = JSON.stringify([included, collections]);
  const currentGrant = useRef(grant);
  useLayoutEffect(() => {
    currentGrant.current = grant;
  }, [grant]);
  const includedCount = included.length + collections.length;
  const overLimit = includedCount > MAX_CANVAS_SHARE_LISTS;
  const busy = phase !== "idle";
  const composing = email !== "";
  const noRoom = !!canvas && lists.roomRead?.wire === null;
  // Lists read again after a refusal hold Share, so it can't send the rules they replace.
  const waiting =
    noRoom ||
    (!!canvas &&
      (moving ||
        overLimit ||
        (lists.pending && !lists.inventory) ||
        (lists.missed && !lists.inventory) ||
        (refusedUnder !== null && refusedUnder === lists.lists)));
  const share = {
    recipientEmail: email.trim(),
    access,
    ...(collections.length ? { collections } : {}),
  };
  const note = automations.noteFor(share);
  const invitedNote = invited ? automations.noteFor(invited.share) : null;
  const options = accessOptions(props.target);

  // An edit during the automation check drops it, so Invite always acts on
  // the share on screen. Once the share is being made, the fields wait.
  function edit(apply: () => void) {
    if (phase === "checking") {
      requests.next();
      setPhase("idle");
    }
    apply();
  }

  // Picks belong to one invitation, so they go with its address.
  function startOver() {
    setPicked({});
    setFolders([]);
    setTried(false);
  }
  function clearAddress() {
    edit(() => {
      setEmail("");
      setError(null);
      startOver();
    });
  }

  // A notice opened this canvas for someone's apps, which show with the people.
  const appsFor = canvas?.appsFor;
  useEffect(() => {
    if (appsFor && phase !== "creating") clearAddress();
  }, [canvas]);

  async function createShare() {
    if (busy || waiting) return;
    // Any try at an address, even one that isn't an email, ties the picks to it.
    if (share.recipientEmail) setTried(true);
    if (!isEmail(share.recipientEmail)) {
      setError({ words: "Enter an email address, like name@example.com.", address: true });
      return;
    }
    const token = requests.next();
    const current = () => requests.isCurrent(token);
    const asked = { ...share };
    const warned = automations.noteFor(asked)?.warning != null;
    setError(null);
    if (automations.asks(asked)) {
      setPhase("checking");
      if (!(await automations.mayShare(asked, current))) {
        if (current()) setPhase("idle");
        return;
      }
      if (!current()) return;
    }
    setPhase("creating");
    let sent = false;
    try {
      const room = canvas ? await lists.readRoom() : null;
      // A sheet closed or changed while the Room was read sends nothing.
      if (!current()) return;
      if (canvas && currentGrant.current !== grant)
        throw new Error(
          "The lists you included changed. Check what’s included before sharing again.",
        );
      if (canvas && !room) throw new Error(NO_ROOM);
      const payload: CreateRelaySharePayload = {
        workspaceId: props.workspaceId,
        recipientEmail: asked.recipientEmail,
        access: asked.access,
        ...(props.target.kind === "version"
          ? { versionId: props.target.versionId }
          : { paths: props.target.paths }),
        ...(room && {
          canvas: {
            channelWireId: room,
            subjectName: props.target.kind === "paths" ? (props.target.label ?? "") : "",
            lists: included,
            // A server from before lists of files could come refuses a key it doesn't know.
            ...(asked.collections ? { collections: [...asked.collections] } : {}),
          },
        }),
      };
      sent = true;
      const result = await bridge()
        .createRelayShare(payload)
        .finally(() => props.onSent?.());
      if (current()) {
        if (warned) automations.forget();
        setInvited({ result, share: asked });
        setEmail("");
        startOver();
        props.onCreated?.({
          shareId: result.shareId,
          grantId: result.grantId,
          name: result.recipientEmail,
          access: asked.access,
          ...(asked.collections ? { collections: asked.collections } : {}),
          browserInvitation: result.browserInvitationUrl !== undefined,
        });
      }
    } catch (cause) {
      if (!current()) return;
      setError({ words: ipcErrorMessage(cause), address: false });
      // A stale layout or Room can be detected here before its activity arrives.
      // Refresh the preview without retrying the invitation.
      if (canvas) {
        if (sent) setRefusedUnder(lists.lists);
        else lists.retryRoom();
        void lists.retry();
      }
    } finally {
      if (current()) setPhase("idle");
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        ref={form}
        className="flex flex-col gap-3"
        // The dialog leaves Escape to what this marks.
        data-edit-in-place={composing && phase !== "creating" ? "" : undefined}
        onKeyDown={(event) => {
          // The first Escape takes back the address, and the next closes Share.
          if (event.key !== "Escape" || !composing || phase === "creating") return;
          if (isComposingKey(event)) return;
          event.preventDefault();
          event.stopPropagation();
          clearAddress();
          field.current?.focus();
        }}
      >
        <div className="flex flex-col gap-1">
          <div
            className={`flex h-10 items-center rounded-lg border bg-bg pr-1 focus-within:border-accent ${error?.address ? "border-danger" : "border-line"}`}
          >
            <input
              ref={field}
              data-testid="share-email"
              type="email"
              aria-label="Invite by email"
              value={email}
              disabled={phase === "creating"}
              aria-invalid={error?.address || undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                const next = event.currentTarget.value;
                edit(() => {
                  setEmail(next);
                  setError(null);
                  if (tried || next === "") startOver();
                });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isComposingKey(event)) void createShare();
              }}
              placeholder="Invite by email"
              spellCheck={false}
              className="h-full min-w-0 flex-1 rounded-lg bg-transparent px-3 text-[13px] text-ink outline-none placeholder:text-subtle disabled:opacity-50"
            />
            {composing ? (
              <ShareAccessMenu
                label="Access"
                access={access}
                options={options}
                disabled={phase === "creating"}
                testId="share-access"
                align="end"
                onPick={(next) => edit(() => setAccess(next))}
              />
            ) : null}
          </div>
          {error ? (
            <FieldError id={errorId} testId="share-error">
              {error.words}
            </FieldError>
          ) : null}
        </div>

        {/* Kept while hidden, so a file moved here can still go back. */}
        <div data-testid="share-compose" hidden={!composing} className="flex flex-col gap-3">
          {canvas && props.target.kind === "paths" ? (
            <div className="flex flex-col">
              <CanvasInvitation
                paths={props.target.paths}
                lists={lists}
                collections={collections}
              />
              <CanvasShareLists
                lists={lists.missed && !lists.inventory ? [] : lists.lists}
                collections={lists.missed && !lists.inventory ? [] : lists.collections}
                pickedFolders={collections}
                onPickFolder={(path, include) =>
                  edit(() =>
                    setFolders((now) => [
                      ...now.filter((each) => each !== path),
                      ...(include ? [path] : []),
                    ]),
                  )
                }
                missed={lists.missed}
                onRetry={lists.retry}
                access={access}
                picked={picked}
                disabled={phase === "creating"}
                onPick={(dataset, operationIds) =>
                  edit(() =>
                    setPicked((now) => {
                      const next: Record<string, ListPick> = { ...now };
                      const { datasetId, revision, revisionSha256 } = dataset;
                      if (operationIds === null) delete next[datasetId];
                      else next[datasetId] = { revision, revisionSha256, operationIds };
                      return next;
                    }),
                  )
                }
              />
              <CanvasShareFiles
                workspaceId={props.workspaceId}
                canvasId={canvas.id}
                files={lists.files}
                collections={collections}
                disabled={busy}
                revision={props.sharesRevision ?? ""}
                onMoving={setMoving}
                onMoved={lists.retry}
              />
              {overLimit ? (
                <p role="alert" className="m-0 text-[12px] text-ink">
                  You included {includedCount} lists. Include up to {MAX_CANVAS_SHARE_LISTS} per
                  invitation.
                </p>
              ) : null}
              {lists.roomFailed || noRoom ? (
                <RetryRow
                  testId={lists.roomFailed ? "canvas-share-room-failed" : "canvas-share-no-room"}
                  onRetry={lists.retryRoom}
                >
                  {lists.roomFailed ? "dohc couldn't read this canvas's Room." : NO_ROOM}
                </RetryRow>
              ) : null}
            </div>
          ) : null}
          {note?.warning || note?.failed ? <AutomationShareNote note={note} /> : null}
          <PrimaryButton
            type="button"
            className="self-end"
            data-testid="share-create"
            disabled={busy || waiting}
            onClick={() => void createShare()}
          >
            {phase === "checking"
              ? "Checking automations…"
              : phase === "creating"
                ? "Sharing…"
                : note?.warning
                  ? "Share anyway"
                  : "Share"}
          </PrimaryButton>
        </div>
      </div>

      <div
        data-testid="share-invited"
        className={invited && !composing ? "flex min-h-6 flex-wrap items-center gap-2" : "sr-only"}
      >
        <p
          role="status"
          className="m-0 flex min-w-40 flex-1 items-center gap-1.5 text-[12px] leading-4 text-muted"
        >
          {invited && !composing ? (
            <>
              <Check size={13} aria-hidden className="shrink-0 text-ink" />
              {initialEmail?.invitationEmail === "sent"
                ? "Invitation sent"
                : initialEmail
                  ? whyNoEmail(initialEmail)
                  : "Invited"}
            </>
          ) : null}
        </p>
        {invited && !composing ? (
          <CopyButton
            key={invited.result.grantId}
            label="Copy invitation"
            copiedLabel="Invitation copied"
            sensitive={INVITATION_SECRET}
            testId="share-invitation-copy"
            getText={() => {
              nextInvitationCopy();
              return canvas
                ? (invited.result.canvasInvitationUrl ?? invited.result.shareCode)
                : (invited.result.browserInvitationUrl ?? invited.result.shareCode);
            }}
          />
        ) : null}
      </div>
      {invitedNote?.failed && !composing ? <AutomationShareNote note={invitedNote} /> : null}

      <div data-testid="share-resting" hidden={composing} className="flex flex-col">
        {props.children}
      </div>
    </div>
  );
}
