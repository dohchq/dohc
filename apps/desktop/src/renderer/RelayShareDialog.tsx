import { sharedCollectionFolders } from "@dohc/security-contract/share-selector";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { isMain } from "../canvasLayout";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { ArrowLeft, CloudOff, CloudUpload, Folder, LogIn, X, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { withErrorWords } from "../ipc/errorWords";
import { appShareNotices, type AppShareNotice } from "./appShareNotice";
import { bridge } from "./bridge";
import { CloudLogin } from "./CloudLogin";
import { SYNC_UNCONFIRMED_ACCOUNT } from "./cloudSyncWords";
import { useCanvasShareLists } from "./canvas/CanvasShareLists";
import { CanvasShareApps } from "./canvas/CanvasShareApps";
import { EmailShareForm } from "./EmailShareForm";
import { invitationCanBeBrowserLink, nextInvitationCopy, sharesCanvas } from "./invitationCopy";
import { notSentWords } from "./notSentWords";
import { ShareSettingRow } from "./shareAccess";
import {
  BROWSER_INVITATION_SECRET,
  INVITATION_SECRET,
  SHARE_CODE_SECRET,
} from "./shareCopySecrets";
import {
  isShareAccess,
  recipientOf,
  PersonAccessRow,
  PersonRemovalError,
  removePersonAccess,
  resendInvitationEntry,
  useInvitationResend,
  useLocalPeople,
  type ChangedAccess,
  type ListedPerson,
} from "./sharePerson";
import type { ShareRemovalNotices } from "./shell/useShareRemovalNotices";
import { GhostButton, IconButton, PrimaryButton, RetryRow } from "./ui/controls";
import { ObjectGlyph } from "./ui/KindGlyph";
import { useCopy } from "./ui/CopyButton";
import { PendingState } from "./ui/PendingState";
import { NameLine } from "./ui/NameLine";
import { isComposingKey } from "./ui/keys";
import { FolderLabel } from "./ui/PathLine";
import { basenameOf, dirnameOf } from "./path";
import {
  rowMatchesTarget,
  shareScope,
  targetLabel,
  useRelayShareLinkPane,
} from "./useRelayShareLinkPane";
import {
  accessReasonForLane,
  serverName,
  type AccessContext,
  type AccessReason,
} from "./workbench/accessReason";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";

export type RelayShareTarget =
  | {
      kind: "paths";
      paths: [string, ...string[]];
      label?: string;
      // Sharing a canvas folder: `label` is its title. The sheet reads its Room live.
      // `appsFor` opens Apps for the person with that grant.
      canvas?: { id: string; appsFor?: string | null };
    }
  | { kind: "version"; versionId: string; versionName?: string };

// Fits the dialog under Overlay's 6rem top and above its 1rem bottom and the
// toasts, so a long link pane grows it downward and its body scrolls.
const DIALOG_HEIGHT_CLASS = "max-h-[calc(100vh_-_7rem_-_var(--dohc-toast-room,0px))]";

const NO_PEOPLE: readonly ListedPerson[] = [];
const NO_APPS: readonly string[] = [];

type GrantsOfScope = { scope: string; grantIds: readonly string[] };
const grantsIn = (held: GrantsOfScope, scope: string) =>
  held.scope === scope ? held.grantIds : [];

// A canvas's invitation is the address that opens it, or its share code on an older server; "browser" is its browser link, and never falls back to the code.
type InvitationPart = "invitation" | "code" | "browser";

type InvitationClick = {
  part: InvitationPart;
  resolve: (text: string | null) => void;
  reject: (error: unknown) => void;
};

function useInvitation(
  person: Pick<ListedPerson, "shareId" | "grantId">,
  canvas: boolean,
  onEnded: () => void,
  onCodeOnly: () => void,
): (part: InvitationPart) => Promise<string | null> {
  const { shareId, grantId } = person;
  const asked = useRef<InvitationClick | null>(null);
  const { retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: `${shareId}\0${grantId}`,
    manual: true,
    load: async (signal) => {
      const click = asked.current;
      asked.current = null;
      signal.addEventListener("abort", () => click?.resolve(null), { once: true });
      try {
        const details = await bridge().getShareCopyDetails({ shareId, grantId });
        if (signal.aborted) return details.status;
        if (details.status === "ended") {
          onEnded();
          click?.resolve(null);
        } else {
          if (!details.browserInvitationUrl) onCodeOnly();
          if (click?.part === "browser" && !details.browserInvitationUrl)
            click.reject(new Error("This server does not support browser invitations."));
          else
            click?.resolve(
              click.part === "browser"
                ? details.browserInvitationUrl!
                : click.part === "code"
                  ? details.shareCode
                  : canvas
                    ? (details.canvasInvitationUrl ?? details.shareCode)
                    : (details.browserInvitationUrl ?? details.shareCode),
            );
        }
        return details.status;
      } catch (error) {
        if (!signal.aborted) click?.reject(error);
        throw error;
      }
    },
  });
  return (part) =>
    new Promise<string | null>((resolve, reject) => {
      const newest = nextInvitationCopy();
      const click: InvitationClick = {
        part,
        resolve: (text) => resolve(newest() ? text : null),
        reject: (error) => (newest() ? reject(error) : resolve(null)),
      };
      asked.current?.resolve(null);
      asked.current = click;
      void retry();
      if (asked.current === click) {
        asked.current = null;
        resolve(null);
      }
    });
}

// The people this selection was shared with, from the listing the Sharing
// view reads: `invited` by email, and `onLinkShares`, whom the links list.
// `check` asks the server first. Without it, this is whom main last listed.
function useListedPeople(input: {
  workspaceId: string;
  target: RelayShareTarget;
  key: string;
  manual: boolean;
  check: boolean;
}) {
  const { workspaceId, target, key, manual, check } = input;
  return useWorkspaceQuery(useWorkspaceSession(), {
    key,
    manual,
    load: async (signal) => {
      // A share made a moment ago is already being listed; this waits for it.
      if (check)
        await bridge()
          .requestAccessRefresh({ workspaceId, reason: "sharing-open" })
          .catch(() => undefined);
      const invited: ListedPerson[] = [];
      const onLinkShares: ListedPerson[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let restarted = false;
      while (!signal.aborted) {
        const answer = await bridge().listSharingAccess({
          workspaceId,
          lane: "granted",
          ...(cursor ? { cursor } : {}),
        });
        if (answer.coverage.kind === "unavailable") {
          // A page cursor belongs to the listing it came from. When that
          // listing changed, main refuses the cursor, so read from the start.
          if (cursor === undefined || restarted)
            throw new Error("dohc could not list this workspace's shares.");
          restarted = true;
          invited.length = 0;
          onLinkShares.length = 0;
          seen.clear();
          cursor = undefined;
          continue;
        }
        for (const row of answer.rows) {
          const { selector } = row.kind === "share" ? row : { selector: null };
          if (
            row.kind !== "share" ||
            (row.via !== "named" && row.via !== "dependent") ||
            row.status !== "active" ||
            selector === null ||
            selector.kind !== undefined
          )
            continue;
          if (
            !rowMatchesTarget(
              { selector: { paths: selector.paths, versionId: selector.versionId } },
              target,
            )
          )
            continue;
          (row.via === "named" ? invited : onLinkShares).push({
            shareId: row.shareId,
            grantId: row.grantId,
            name: recipientOf(row),
            email: row.recipientEmail,
            access: isShareAccess(row.access) ? row.access : null,
            generation: row.generation,
            signedIn: row.recipientUserId !== null,
            collections: sharedCollectionFolders(row),
          });
        }
        if (answer.nextCursor === null) break;
        if (seen.has(answer.nextCursor))
          throw new Error("dohc could not list all of this workspace's shares.");
        seen.add(answer.nextCursor);
        cursor = answer.nextCursor;
      }
      return { invited, onLinkShares };
    },
  });
}

// `scope` names the workspace and the selection. The list is read while
// sharing can work, and again whenever `revision` changes. `saved` is whom
// main last listed, and only while a check runs with no checked list to show.
function useSharedPeople(input: {
  workspaceId: string;
  target: RelayShareTarget;
  scope: string;
  read: boolean;
  revision: number;
}) {
  const { workspaceId, target, scope, read, revision } = input;
  const query = useListedPeople({
    workspaceId,
    target,
    // Sharing that stops retires the read under way.
    key: `${scope}\0${read ? "read" : "held"}`,
    manual: true,
    check: true,
  });
  // The check's end, answered or failed, retires this read and what it held.
  const unchecked = read && query.value === undefined && query.error === null;
  const saved = useListedPeople({
    workspaceId,
    target,
    key: `${scope}\0${unchecked ? "unchecked" : "checked"}`,
    manual: !unchecked,
    check: false,
  });
  const { retry } = query;
  useEffect(() => {
    if (read) void retry();
  }, [read, retry, revision]);
  return {
    people: query.value?.invited ?? NO_PEOPLE,
    saved: saved.value?.invited ?? NO_PEOPLE,
    onLinkShares: query.value?.onLinkShares ?? NO_PEOPLE,
    read: query.value != null,
    failed: query.error !== null,
    load: retry,
  };
}

export function RelayShareDialog(props: {
  workspaceId: string;
  target: RelayShareTarget;
  onClose: () => void;
  onStartSetup?: () => void;
  onConnected?: () => void;
  // Ending a link or a person's access: the shell shows the notice and its Undo.
  shareRemovals?: ShareRemovalNotices;
  // The shell's useDisconnectedLinkAgents set, so a link's Agents list leaves them out.
  disconnectedAgents?: ReadonlySet<string>;
  // What About's Access reads, so Share names the same cause.
  accessContext: AccessContext;
  server: string | null;
  // New notes the server has no file for until their open editor is left.
  notSentWhileOpen?: readonly string[];
}) {
  // Only the setup band shows while a cause dohc can name stops a share, or
  // while it is still read. Nothing is read from the server until
  // then. Main still refuses a share it cannot make, as when sync stops while
  // the dialog is open.
  const reason = accessReasonForLane(props.accessContext.facts, "granted");
  const held = reason !== "unexplained";
  const scope = shareScope(props.workspaceId, props.target);

  // Older whole-version shares carry an id. The share subject can be
  // the home folder, so use the workspace's own version name here.
  const unnamed =
    props.target.kind === "version" && !props.target.versionName ? props.target : null;
  const versionName = useWorkspaceQuery(useWorkspaceSession(), {
    key: unnamed ? scope : "no-version-lookup",
    manual: !unnamed,
    load: async () => {
      const { versions } = await bridge().listWorkspaceVersions({ workspaceId: props.workspaceId });
      return versions.find((row) => row.id === unnamed?.versionId)?.name;
    },
  });
  const target: RelayShareTarget = unnamed
    ? {
        ...unnamed,
        versionName:
          versionName.value ?? (unnamed.versionId === "main" ? "Main" : unnamed.versionId),
      }
    : props.target;
  // A version may have different files. A canvas leaves list folders out even
  // when an app in the shared folder uses them. Its invitation explains this separately.
  const sharedPaths = !held && target.kind === "paths" && !target.canvas ? target.paths : null;
  const noticeQuery = useWorkspaceQuery(useWorkspaceSession(), {
    key: sharedPaths === null ? "none" : scope,
    load: async (signal) => {
      if (sharedPaths === null) return [];
      const { sites } = await bridge().listSites({ workspaceId: props.workspaceId });
      if (signal.aborted) return [];
      return appShareNotices(
        sharedPaths,
        sites.filter((site) => site.authority.kind === "workspace"),
        (relativePath) =>
          bridge()
            .readWorkspaceText({ workspaceId: props.workspaceId, relativePath })
            .then((answer) => answer.text),
        signal,
      );
    },
  });
  const notices = noticeQuery.value ?? [];
  const canvas = target.kind === "paths" ? target.canvas : undefined;
  const canvasLists = useCanvasShareLists(props.workspaceId, held ? null : (canvas?.id ?? null));
  const [invitedRevision, setInvitedRevision] = useState(0);
  // Once this invitation is retried, its row owns the email status, even after a copy.
  const [initialEmailGrant, setInitialEmailGrant] = useState<string | null>(null);
  // The person just invited, who stays marked and keeps the offer of apps.
  const [freshGrant, setFreshGrant] = useState<string | null>(null);
  const [appsGrantId, setAppsGrantId] = useState<string | null>(null);
  // Each open brings its own canvas, also while this dialog shows.
  useEffect(() => {
    if (canvas?.appsFor) setAppsGrantId(canvas.appsFor);
  }, [canvas]);
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const [removedHere, setRemovedHere] = useState<GrantsOfScope>({ scope, grantIds: [] });
  const removedNow = grantsIn(removedHere, scope);
  const [invitedByCodeOnly, setInvitedByCodeOnly] = useState<GrantsOfScope>({
    scope,
    grantIds: [],
  });
  const invited = useSharedPeople({
    workspaceId: props.workspaceId,
    target,
    scope,
    read: !held,
    revision: invitedRevision,
  });
  const loadInvited = invited.load;
  const reloadInvited = () => setInvitedRevision((revision) => revision + 1);
  const local = useLocalPeople(scope, invited.people, invited.read);
  const independent = useLocalPeople(scope, invited.onLinkShares, invited.read);
  const linkPane = useRelayShareLinkPane({
    workspaceId: props.workspaceId,
    target,
    visible: !held,
    onClose: props.onClose,
    people: {
      answered: independent.answered,
      changed: (person) => {
        independent.keep(person);
        reloadInvited();
      },
      removed: (grantId) => {
        independent.retire(grantId);
        reloadInvited();
      },
    },
    ...(props.shareRemovals ? { shareRemovals: props.shareRemovals } : {}),
    ...(props.disconnectedAgents ? { disconnectedAgents: props.disconnectedAgents } : {}),
  });
  const knownPeople = [...local.answered(invited.people), ...local.unlisted(invited.people)];
  // Someone this dialog already has an answer for is not waiting for the check.
  const uncheckedPeople = invited.saved.filter(
    ({ grantId }) =>
      !local.retired.includes(grantId) && !knownPeople.some((known) => known.grantId === grantId),
  );
  const invitedPeople = (held ? [] : [...uncheckedPeople, ...knownPeople]).filter(
    (person) =>
      !linkPane.peopleGrantIds.has(person.grantId) && !removedNow.includes(person.grantId),
  );
  const invitedFailed = !held && invited.failed;
  // The owner's apps on this canvas, which an invitation never brings by itself.
  // A Notice opens someone's apps, which show with the people and not on a link's page.
  const leaveLinkPage = useRef(linkPane.leavePage);
  leaveLinkPage.current = linkPane.leavePage;
  useEffect(() => {
    if (canvas?.appsFor) leaveLinkPage.current();
  }, [canvas]);
  const placedApps = [...(canvasLists.inventory?.sources.values() ?? [])].flatMap((source) =>
    source.kind === "app" && isMain(source.versionId) && !isSharedWithMePath(source.path)
      ? [source.path]
      : [],
  );

  // While the body scrolls, the title sits in a band with a rule. The band
  // keeps the dialog's 20px inset, so only the rule comes in.
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!body || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setScrolls(body.scrollHeight > body.clientHeight));
    observer.observe(body);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      data-testid="share-dialog"
      data-scrolls={scrolls ? "" : undefined}
      // On a link's page Escape goes back, from the title bar too. The dialog leaves it to this.
      data-edit-in-place={linkPane.settings && !linkPane.settings.busy ? "" : undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !linkPane.settings || linkPane.settings.busy) return;
        if (isComposingKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        linkPane.settings.back();
      }}
      className={`dohc-elevated flex w-110 max-w-[calc(100vw-2rem)] flex-col rounded-xl border border-line bg-panel ${scrolls ? "" : "gap-3 p-5"} ${DIALOG_HEIGHT_CLASS}`}
    >
      <div
        className={`flex items-start gap-2 ${scrolls ? "border-b border-line px-5 pb-4 pt-5" : ""}`}
      >
        {linkPane.settings ? (
          <>
            <IconButton
              aria-label="Back to Share"
              title="Back"
              data-testid="share-link-back"
              className="-ml-1.5"
              disabled={linkPane.settings.busy}
              onClick={linkPane.settings.back}
            >
              <ArrowLeft size={15} aria-hidden />
            </IconButton>
            <h2 className="m-0 min-w-0 flex-1 text-base font-semibold text-ink">Link</h2>
          </>
        ) : (
          <ShareTitle target={target} />
        )}
        <IconButton aria-label="Close" title="Close" onClick={linkPane.close}>
          <X size={13} aria-hidden />
        </IconButton>
      </div>

      {/* A control's halo draws inset here, where the scroller would clip it. */}
      <div
        ref={bodyRef}
        data-testid="share-dialog-body"
        className={`relative min-h-0 overflow-y-auto [&_:focus-visible]:-outline-offset-2 ${scrolls ? "px-5 pb-5 pt-4" : "-mx-5 -my-1 px-5 py-1"}`}
      >
        <div ref={contentRef}>
          {linkPane.settings?.content}
          {/* Kept under a link's page, so an invitation begun here is still here after it. */}
          <div hidden={linkPane.settings !== null} className="flex flex-col gap-3">
            <ShareSetup
              reason={reason}
              context={props.accessContext}
              server={props.server}
              canvas={!!canvas}
              onConnected={props.onConnected}
              onStartSetup={
                props.onStartSetup ??
                (() => {
                  linkPane.close();
                  if (reason === "signed-out") props.accessContext.connect();
                  else props.accessContext.openSyncSettings();
                })
              }
            />
            {held ? null : <NotSent target={target} notSent={props.notSentWhileOpen ?? []} />}
            {held ? null : noticeQuery.error !== null && notices.length === 0 ? (
              <RetryRow testId="share-app-notice-failed" onRetry={() => void noticeQuery.retry()}>
                dohc could not check whether this share includes an app's Collection.
              </RetryRow>
            ) : notices.length === 0 ? null : (
              <div
                data-testid="share-app-notice"
                className="flex gap-2 rounded-lg bg-panel-2 p-2 text-[12px] leading-4 text-ink"
              >
                <ObjectGlyph kind="collection" size={14} className="mt-0.5 text-muted" />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  {notices.map((notice) => (
                    <p
                      key={`${notice.kind}\0${notice.kind === "dataset" ? notice.datasetPath : notice.collectionPath}`}
                      className="m-0 break-words"
                    >
                      {appNoticeWords(notice)}
                    </p>
                  ))}
                </div>
              </div>
            )}

            <div inert={held || undefined} className={held ? "hidden" : "flex flex-col"}>
              <EmailShareForm
                key={scope}
                workspaceId={props.workspaceId}
                target={target}
                retiredGrantIds={local.retired}
                showInitialEmailStatus={initialEmailGrant !== null}
                canvasLists={canvasLists}
                sharesRevision={`${invitedRevision} ${linkPane.linkHolders}`}
                onSent={() => {
                  props.shareRemovals?.changed?.(props.workspaceId);
                  reloadInvited();
                }}
                onCreated={({ browserInvitation, ...person }) => {
                  setInitialEmailGrant(person.grantId);
                  setFreshGrant(person.grantId);
                  local.keep({ ...person, email: person.name, generation: 1 });
                  if (!browserInvitation && invitationCanBeBrowserLink(person.access, target))
                    setInvitedByCodeOnly((current) => ({
                      scope,
                      grantIds: [...grantsIn(current, scope), person.grantId],
                    }));
                }}
              >
                {invitedPeople.length > 0 || invitedFailed || linkPane.people !== null ? (
                  <section
                    data-testid="share-people"
                    className="mb-2 flex flex-col border-b border-line pb-2"
                    aria-label="People with access"
                  >
                    {invitedFailed ? (
                      <RetryRow testId="share-people-failed" onRetry={() => void loadInvited()}>
                        dohc could not load the people you invited by email.
                      </RetryRow>
                    ) : null}
                    {invitedPeople.map((person) => {
                      const removed = (gone: boolean) => {
                        if (scopeNow.current !== scope) return;
                        setRemovedHere((current) => {
                          const others = grantsIn(current, scope).filter(
                            (grantId) => grantId !== person.grantId,
                          );
                          return { scope, grantIds: gone ? [...others, person.grantId] : others };
                        });
                        if (gone) local.retire(person.grantId);
                        reloadInvited();
                      };
                      return (
                        <InvitedPersonRow
                          key={person.grantId}
                          appsOpen={appsGrantId === person.grantId}
                          setAppsOpen={(open) => setAppsGrantId(open ? person.grantId : null)}
                          workspaceId={props.workspaceId}
                          target={target}
                          person={person}
                          apps={freshGrant === person.grantId ? placedApps : NO_APPS}
                          fresh={freshGrant === person.grantId}
                          onResend={
                            initialEmailGrant === person.grantId
                              ? () => setInitialEmailGrant(null)
                              : undefined
                          }
                          checking={uncheckedPeople.includes(person)}
                          shareRemovals={props.shareRemovals}
                          shareCodeToo={
                            invitationCanBeBrowserLink(person.access, target) &&
                            !grantsIn(invitedByCodeOnly, scope).includes(person.grantId)
                          }
                          onEnded={() => {
                            local.retire(person.grantId);
                            reloadInvited();
                          }}
                          onCodeOnly={() => {
                            if (scopeNow.current !== scope) return;
                            if (!invitationCanBeBrowserLink(person.access, target)) return;
                            setInvitedByCodeOnly((current) => {
                              const known = grantsIn(current, scope);
                              return known.includes(person.grantId)
                                ? current
                                : { scope, grantIds: [...known, person.grantId] };
                            });
                          }}
                          onAccessChanged={(changed) => {
                            props.shareRemovals?.changed?.(props.workspaceId);
                            local.keep({ ...person, ...changed });
                            reloadInvited();
                          }}
                          onRemoved={() => removed(true)}
                          onRestored={() => removed(false)}
                        />
                      );
                    })}
                    {linkPane.people}
                  </section>
                ) : null}

                {linkPane.content}
              </EmailShareForm>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ShareTitle(props: { target: RelayShareTarget }) {
  const { target } = props;
  const className = "m-0 flex min-w-0 flex-1 gap-1 text-base font-semibold text-ink";
  if (target.kind === "version") {
    const words = `Share version "${target.versionName ?? target.versionId}"`;
    return (
      <h2 className={className} title={words}>
        <span className="truncate">{words}</span>
      </h2>
    );
  }
  const [first, ...rest] = target.paths;
  const name =
    target.label ?? (rest.length > 0 ? `${target.paths.length} items` : fileDisplayName(first));
  const folder = rest.length ? "" : dirnameOf(first);
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <h2 className={className} aria-label={`Share ${name || first}`}>
        {"Share "}
        <NameLine name={name || first} title={target.paths.join(", ")} />
      </h2>
      {folder ? (
        <div title={folder} className="mt-0.5 flex min-w-0 items-center gap-1.5 text-muted">
          <Folder size={13} aria-hidden className="shrink-0" />
          <FolderLabel folder={folder} />
        </div>
      ) : null}
    </div>
  );
}

function InvitedPersonRow(props: {
  appsOpen: boolean;
  setAppsOpen: (open: boolean) => void;
  workspaceId: string;
  target: RelayShareTarget;
  person: ListedPerson;
  // Just invited here, with the canvas's apps they don't have yet.
  fresh: boolean;
  apps: readonly string[];
  // From the saved list, so nothing changes their access until the check ends.
  checking: boolean;
  shareRemovals: ShareRemovalNotices | undefined;
  shareCodeToo: boolean;
  onResend: (() => void) | undefined;
  onEnded: () => void;
  onCodeOnly: () => void;
  onAccessChanged: (changed: ChangedAccess) => void;
  onRemoved: () => void;
  onRestored: () => void;
}) {
  const { person, workspaceId, shareRemovals, onResend } = props;
  const appCanvas = props.target.kind === "paths" && props.target.canvas;
  const { appsOpen, setAppsOpen } = props;
  // Offered once: from then on, Apps… in the access menu opens them.
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    if (appsOpen) setOffered(true);
  }, [appsOpen]);
  const canvas = props.target.kind === "paths" && sharesCanvas(props.target.paths);
  const second: InvitationPart = canvas ? "browser" : "code";
  const invitation = useInvitation(person, canvas, props.onEnded, props.onCodeOnly);
  const invitationCopy = useCopy({
    getText: () => invitation("invitation"),
    words: { copied: "Invitation copied" },
    sensitive: INVITATION_SECRET,
  });
  const secondCopy = useCopy({
    getText: () => invitation(second),
    words: { copied: canvas ? "Browser link copied" : "Share code copied" },
    sensitive: canvas ? BROWSER_INVITATION_SECRET : SHARE_CODE_SECRET,
  });
  const [copiedLast, setCopiedLast] = useState<InvitationPart>("invitation");
  const copied = copiedLast === "invitation" ? invitationCopy : secondCopy;
  const resend = useInvitationResend(workspaceId, person, "on-row");
  useEffect(() => {
    if (resend.words !== null) onResend?.();
  }, [resend.words, onResend]);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const subject = `${person.name}'s access to ${targetLabel(props.target)}`;

  async function remove() {
    setRemoving(true);
    setRemoveError(null);
    try {
      await removePersonAccess({
        workspaceId,
        person,
        subject,
        shareRemovals,
        restored: props.onRestored,
      });
      props.onRemoved();
    } catch (cause) {
      const message = `dohc could not end ${subject}.`;
      if (shown.current) setRemoveError(withErrorWords(message, cause));
      else shareRemovals?.failed({ workspaceId, message, cause, retry: () => void remove() });
    } finally {
      setRemoving(false);
    }
  }

  return (
    <PersonAccessRow
      testId={`share-invited-${person.grantId}`}
      workspaceId={workspaceId}
      target={props.target}
      person={person}
      fresh={props.fresh}
      detail={
        <>
          {copied.feedback !== null ? (
            <span className={copied.feedback === "failed" ? "text-danger" : undefined}>
              {copied.words[copied.feedback]}
            </span>
          ) : person.signedIn === false ? (
            "Pending"
          ) : null}
          <span role="status" aria-live="polite" className="sr-only">
            {copied.feedback === null && resend.words !== null ? resend.words : copied.announcement}
          </span>
        </>
      }
      busy={removing || props.checking}
      actions={[
        ...(appCanvas
          ? [
              {
                id: "apps",
                label: appsOpen ? "Hide apps" : "Apps…",
                onSelect: () => setAppsOpen(!appsOpen),
              },
            ]
          : []),
        {
          id: "copy-invitation",
          label: "Copy invitation",
          testId: `share-copy-invitation-${person.grantId}`,
          onSelect: () => {
            setCopiedLast("invitation");
            resend.forget();
            void invitationCopy.copy();
          },
        },
        resendInvitationEntry(resend, `share-resend-invitation-${person.grantId}`),
        ...(props.shareCodeToo
          ? [
              {
                id: `copy-${second}`,
                label: canvas ? "Copy browser link" : "Copy share code",
                testId: `share-copy-${second}-${person.grantId}`,
                onSelect: () => {
                  setCopiedLast(second);
                  resend.forget();
                  void secondCopy.copy();
                },
              },
            ]
          : []),
        {
          id: "remove",
          label: "Remove access",
          danger: true,
          testId: `share-remove-${person.grantId}`,
          onSelect: () => void remove(),
        },
      ]}
      onAccessChanged={props.onAccessChanged}
    >
      {copied.feedback === null && resend.words !== null ? (
        <p className={`m-0 text-[12px] leading-4 ${resend.failed ? "text-danger" : "text-muted"}`}>
          {resend.words}
        </p>
      ) : null}
      {props.apps.length > 0 && !offered && !appsOpen && !props.checking ? (
        <div data-testid="share-include-apps">
          <ShareSettingRow
            name={
              props.apps.length === 1 ? basenameOf(props.apps[0]!) : `${props.apps.length} apps`
            }
            title={props.apps.join(", ")}
          >
            <GhostButton className="-mr-2" onClick={() => setAppsOpen(true)}>
              Include…
            </GhostButton>
          </ShareSettingRow>
        </div>
      ) : null}
      {appCanvas && appsOpen && !removing && !props.checking ? (
        <CanvasShareApps
          key={`${workspaceId}:${appCanvas.id}:${person.grantId}:${person.generation}`}
          workspaceId={workspaceId}
          canvasId={appCanvas.id}
          person={person}
          focus={appCanvas.appsFor === person.grantId}
          close={() => setAppsOpen(false)}
        />
      ) : null}
      {removeError ? (
        <PersonRemovalError grantId={person.grantId} busy={removing} onRetry={() => void remove()}>
          {removeError}
        </PersonRemovalError>
      ) : null}
    </PersonAccessRow>
  );
}

// Why sharing cannot work yet, with the one action that changes it: the
// one About's Access offers for the same cause.
function ShareSetup(props: {
  reason: AccessReason;
  context: AccessContext;
  server: string | null;
  canvas: boolean;
  onConnected?: () => void;
  onStartSetup: () => void;
}) {
  const { context, server } = props;
  switch (props.reason) {
    case "checking":
      return <PendingState label="Checking your server connection…" testId="share-checking" />;
    case "unexplained":
      return null;
    case "not-synced":
      return (
        <SetupBand
          reason="not-synced"
          icon={CloudOff}
          action="Set up sync"
          onStartSetup={props.onStartSetup}
        >
          <p className="m-0">
            {props.canvas
              ? "Sync uploads your whole home to your server: every canvas, Room and file, with History. Files stay here too. Lists move to the server and stay there if you turn sync off, with an offline copy here. People you invite next get only this canvas."
              : "Sharing needs sync."}
          </p>
        </SetupBand>
      );
    case "signed-out":
      if (props.canvas && props.onConnected) {
        return (
          <div
            data-testid="share-setup"
            data-reason="signed-out"
            className="border-t border-line pt-3"
          >
            <p className="m-0 text-[13px] leading-5 text-ink">
              Sign in to share this canvas.{" "}
              {server ? "Use the account that syncs this home." : "Next, choose whether to sync."}{" "}
              This invites no one yet.
            </p>
            <CloudLogin
              embedded
              untitled
              handOffSession
              initialServerUrl={server ?? undefined}
              onlyThere={!!server}
              onConnected={props.onConnected}
            />
          </div>
        );
      }
      return (
        <SetupBand
          reason="signed-out"
          icon={LogIn}
          action="Sign in"
          onStartSetup={props.onStartSetup}
        >
          {server === null &&
          typeof context.facts.cloud === "object" &&
          !context.facts.cloud.workspaceSynced ? (
            <p className="m-0">Sign in to share.</p>
          ) : (
            <>
              <p className="m-0">
                Signed out of{" "}
                {server === null ? (
                  "this workspace's server"
                ) : (
                  <span className="font-medium">{serverName(server)}</span>
                )}
                .
              </p>
              <p className="m-0 text-muted">Others may have access.</p>
            </>
          )}
        </SetupBand>
      );
    case "other-account":
      return (
        <SetupBand
          reason="other-account"
          icon={CloudOff}
          action="Sync and sharing"
          onStartSetup={props.onStartSetup}
        >
          <p className="m-0">{SYNC_UNCONFIRMED_ACCOUNT} Resume sync to share.</p>
        </SetupBand>
      );
  }
}

// A link to a new note shows no file until its open editor's next edit, or until it is left.
function NotSent(props: { target: RelayShareTarget; notSent: readonly string[] }) {
  const words =
    props.target.kind === "paths" ? notSentWords(props.target.paths, props.notSent) : null;
  if (!words) return null;
  return (
    <div
      data-testid="share-not-sent"
      className="flex items-center gap-2 rounded-lg bg-panel-2 p-2 text-[12px] leading-4 text-ink"
    >
      <CloudUpload size={14} aria-hidden className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <p className="m-0">{words.state}</p>
        <p className="m-0 text-muted">{words.next}</p>
      </div>
    </div>
  );
}

function SetupBand(props: {
  reason: AccessReason;
  icon: LucideIcon;
  action: string;
  onStartSetup: () => void;
  children: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <div
      data-testid="share-setup"
      data-reason={props.reason}
      className="flex flex-wrap items-center gap-3 border-t border-line pt-4 text-[13px] leading-5 text-ink"
    >
      <Icon size={14} aria-hidden className="shrink-0 text-muted" />
      <div className="min-w-0 flex-1 basis-36">{props.children}</div>
      <PrimaryButton className="shrink-0" onClick={props.onStartSetup}>
        {props.action}
      </PrimaryButton>
    </div>
  );
}

// What sharing an app folder does with the Collection its app uses.
function appNoticeWords(notice: AppShareNotice): string {
  const one = notice.apps.length === 1 ? notice.apps[0]! : null;
  const app =
    one === null
      ? "apps in this share"
      : one === "."
        ? "this workspace's app"
        : `the app in ${one}`;
  if (notice.kind === "collection") {
    if (notice.records === "all")
      return `Recipients can read the records ${app} saves to ${notice.collectionPath}, with all fields.`;
    if (notice.records === "some")
      return `Recipients can read selected records ${app} saves to ${notice.collectionPath}, with all fields.`;
    return `Records ${app} saves to ${notice.collectionPath} stay outside this share.`;
  }
  const collection = notice.name === null ? "a Collection" : `the ${notice.name} Collection`;
  const lead =
    one === null
      ? "Apps in this share use"
      : one === "."
        ? "This workspace's app uses"
        : `The app in ${one} uses`;
  if (notice.unresolved) {
    const descriptor =
      notice.shared.length > 0
        ? `${notice.datasetPath} is in this share, but dohc could not check its other rules files.`
        : `${notice.datasetPath} stays outside this share, and dohc could not check its other rules files.`;
    return `${lead} ${collection}. Recipients get app files, not live records. ${descriptor} Any shared rules files can include values written in them; rule changes apply only after the owner approves them.`;
  }
  const missing = notice.unshared.length > 0 ? ` (${notice.unshared.join(", ")})` : "";
  if (notice.shared.length === 0)
    return `${lead} ${collection}. Recipients get app files, not live records. Its rules files stay outside this share${missing}.`;
  const coverage =
    notice.unshared.length > 0
      ? `Some rules files stay outside this share${missing}.`
      : "Its rules files are in this share.";
  return `${lead} ${collection}. Recipients get app files, not live records. ${coverage} Shared rules files can include values written in them; rule changes apply only after the owner approves them.`;
}
