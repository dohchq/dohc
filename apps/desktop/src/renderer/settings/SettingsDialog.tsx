import { DohcMark } from "@dohc/brand";
import { shortcutKeys } from "../../shortcuts/shortcutRegistry";
import { desktopPins, settingsSectionPin } from "../../testPins";
import { useRequestSequence } from "../useRequestSequence";
import { CopyField } from "../ui/CopyButton";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { PendingState } from "../ui/PendingState";
import { EmptyState, PrimaryButton, SecondaryButton } from "../ui/controls";
import { StateMark } from "../ui/StateMark";
import { AlertTriangle, RotateCcw, Search, X } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_USER_SETTINGS,
  EDITOR_FONTS,
  type DesktopUserSettingsResult,
  MAX_EDITOR_FONT_SIZE,
  MAX_ZOOM_LEVEL,
  MIN_EDITOR_FONT_SIZE,
  MIN_ZOOM_LEVEL,
  type DesktopUserSettings,
  zoomPercent,
} from "../../settings/userSettings";
import {
  ATTACHMENT_FOLDER_NAME_MAX_LENGTH,
  DEFAULT_WORKSPACE_SETTINGS,
  mergeWorkspaceSettings,
  type WorkspaceSettingsPatch,
  type WorkspaceSettingsResult,
} from "../../workspaces/workspaceSettings";
import { bridge } from "../bridge";
import { withErrorWords } from "../../ipc/errorWords";
import { ipcErrorMessage } from "../ipcError";
import { applyLookSettings, currentLookRevision } from "../theme";
import { reportInstallationFailure } from "../shell/installationNotices";
import { workspaceName } from "../Titlebar";
import { palette } from "../tokens";
import { ACK_MS } from "../reducedMotion";
import { useColorScheme } from "../useColorScheme";
import { UpdateStepLabel, updateStatusLine, useDesktopUpdate } from "../UpdateButton";
import { ShellErrorReporter } from "../shell/useShellError";
import { AgentsMcpSettings } from "./AgentsMcpSettings";
import { isPersonalAgentId } from "../workbench/chosenColors";
import { AppsSettings } from "./AppsSettings";
import { pinnedAppsFor } from "../../settings/pinnedApps";
import { CloudSyncSettings, type CloudSettings } from "./CloudSyncSettings";
import type { CustomizeTarget } from "./customize";
import { KeyboardSettings } from "./KeyboardSettings";
import { MembersSettings } from "./MembersSettings";
import { ProfileHeader } from "./ProfileHeader";
import { ScheduleHostRow } from "./ScheduleHostRow";
import { WorkspaceSecretsSettings } from "./WorkspaceSecretsSettings";
import { WorkspaceWebhooksSettings } from "./WorkspaceWebhooksSettings";
import {
  ColorControl,
  HueControl,
  ResetButton,
  SettingRow,
  SettingsSection,
  StepperControl,
  SwitchControl,
  TextControl,
  ChatLayoutControl,
  ThemeControl,
} from "./SettingRow";
import { SettingsNav } from "./SettingsNav";
import { AttachmentLocationControl } from "./AttachmentLocationControl";
import type { ErrorDetailField } from "../shell/copyDetails";
import { ReportsSettings } from "./ReportsSettings";
import { UsageRecordSettings } from "./UsageRecordSettings";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useWorkspaceTrust } from "../useWorkspaceTrust";
import type { SharingFocus } from "../workbench/SharingView";
import type { AgentsOpen } from "./AgentList";
import { SharingSearchResults, useSharingSearch } from "./SharingSearchResults";
import {
  DEFAULT_SETTINGS_SECTION,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from "./settingsRegistry";

export type SettingsSaveState = "idle" | "saving" | "saved" | "error";

function sectionMatches(section: (typeof SETTINGS_SECTIONS)[number], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [section.id, section.label, section.scope, ...section.keywords]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function isModified(value: unknown, defaultValue: unknown): boolean {
  // Settings schemas are strict serializable POJOs, so stable stringify is enough
  // for reset badges without pulling a deep-equality helper into preload-bound code.
  return JSON.stringify(value) !== JSON.stringify(defaultValue);
}

// The document chip's "your edits are still here" is false here: a failed
// save goes back to the settings the file holds.
export const SETTINGS_SAVE_ERROR_TITLE = "dohc could not save this setting. Try changing it again.";

function StatusPill(props: { state: SettingsSaveState }) {
  if (props.state === "idle") return null;
  return (
    <StateMark
      testId="settings-save-state"
      state={props.state}
      shown={props.state}
      title={props.state === "error" ? SETTINGS_SAVE_ERROR_TITLE : undefined}
      className="ml-auto"
    />
  );
}

// A user settings write that closing Settings cut off. User settings belong to
// every workspace, so its failure goes to the notices of the workspace open
// when it fails, and its Try again sends the same write. A save sends only its
// change, which main writes onto the file as it is then. Main's broadcast of
// the file brings the look, so an answer that arrives late can't undo a newer one.
function reportCutOffWrite(
  send: () => Promise<unknown>,
  words: (cause: unknown) => string,
  cause: unknown,
): void {
  reportInstallationFailure({
    message: words(cause),
    cause,
    serverUrl: null,
    retry: () => {
      void send().catch((next: unknown) => reportCutOffWrite(send, words, next));
      return true;
    },
  });
}
const saveWords = (cause: unknown) => ipcErrorMessage(cause, "dohc could not save your settings.");

export function SettingsDialog(props: {
  // `details` are facts for Copy details, one line each. A report with an
  // `identity` replaces the row of that identity, and `onClearError` takes it back.
  onError?: (
    message: string,
    cause?: unknown,
    retry?: () => Promise<void>,
    details?: ReadonlyArray<ErrorDetailField>,
    identity?: string,
  ) => void;
  onClearError?: (identity: string) => void;
  /** Opens New message in Chats with this workspace member chosen. */
  onMessageMember?: (memberId: string) => void;
  /** The title bar says the server is unreachable. */
  serverNamed?: boolean;
  /** A change that went through, with its Undo. */
  onNotice?: (message: string, undo?: () => void) => void;
  /** Each workspace settings answer, so the shell can say what the file ignored. */
  onWorkspaceSettingsRead?: (read: WorkspaceSettingsResult) => void;
  workspaceId: string;
  workspaceIsReady: boolean;
  workspaceOpenFailed?: boolean;
  workspacePath: string;
  /** What the workspace goes by, which for a shared view is what it shares. Its folder's name when absent. */
  workspaceName?: string;
  /**
   * True when this workspace is a shared view. See the Advanced
   * section: the engine toggle asserts a choice and a recording that a
   * shared view never has.
   */
  sharedView?: boolean;
  membership?: boolean;
  // A joined workspace's id on the relay, which its agent link names.
  membersWorkspaceId?: string;
  sessionRecorderOn?: boolean;
  initialSection?: SettingsSectionId;
  onSectionChange?: (section: SettingsSectionId) => void;
  // The part a Customize… command opened Settings for: its row is marked and
  // takes focus.
  focus?: CustomizeTarget;
  // The personal agent whose page Settings › Agents opens, by id, such as
  // the one a sign-in notice names, or its Add agent sheet. Each request is a
  // new object.
  openAgent?: AgentsOpen;
  onClose: () => void;
  cloud?: CloudSettings;
  /** Closes Settings and opens the Sharing view on a lane or a share search found. */
  onOpenSharing?: (target: SharingFocus) => void;
  /**
   * Opens this workspace's live documents. Owned workspaces only: a shared
   * view runs no owner live delivery, so it has no such list to manage.
   */
  onOpenLiveDocuments?: () => void;
  /** Closes Settings and opens one of this workspace's apps in its tab. */
  onOpenApp?: (appRoot: string) => void;
  /** Pins an app to the sidebar or unpins it. The shell reports a failure. */
  onSetAppPinned?: (appRoot: string, pinned: boolean) => void;
}) {
  const { onWorkspaceSettingsRead } = props;
  // A shared view never runs app code, so it has no trust to change.
  const workspaceTrust = useWorkspaceTrust(
    props.workspaceId,
    props.workspaceIsReady && !props.sharedView,
  );
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const userSaveRequestRef = useRequestSequence();
  const workspaceSaveRequestRef = useRequestSequence();
  // Workspace identity token. The request-id refs above only order responses
  // within one workspace; they say nothing about which workspace a response
  // belongs to. This is bumped whenever props.workspaceId changes, and every
  // workspace-scoped response (load, save, reset) is dropped unless the token it
  // captured still matches — so a slow response for workspace A can never repaint
  // (or, via the next full-settings save, overwrite) workspace B. Mirrors the
  // token guard DesktopWorkspaceShell uses for engine history.
  const workspaceTokenRef = useRequestSequence();
  // A workspace write's failure shows while it is the newest write for this
  // workspace, or when closing Settings cut it off. A newer write or another
  // workspace keeps it quiet.
  const workspaceWriteFailureShows = (token: number, requestId: number) =>
    (workspaceTokenRef.isCurrent(token) && workspaceSaveRequestRef.isCurrent(requestId)) ||
    (workspaceTokenRef.isCutOff(token) && workspaceSaveRequestRef.isCutOff(requestId));
  // A zoom broadcast arriving while the initial Promise.all load is in flight
  // is newer than the user-settings snapshot that load retained, and must not
  // be painted over.
  const settingsEventFiredRef = useRef(false);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    props.initialSection ?? DEFAULT_SETTINGS_SECTION,
  );
  const onSectionChangeRef = useRef(props.onSectionChange);
  onSectionChangeRef.current = props.onSectionChange;
  const selectSection = useCallback((section: SettingsSectionId) => {
    setActiveSection(section);
    onSectionChangeRef.current?.(section);
  }, []);
  const [query, setQuery] = useState("");
  const [userResult, setUserResult] = useState<DesktopUserSettingsResult | null>(null);
  const [workspaceResult, setWorkspaceResult] = useState<WorkspaceSettingsResult | null>(null);
  const [saveState, setSaveState] = useState<SettingsSaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const update = useDesktopUpdate(useContext(ShellErrorReporter));
  const updateState = update.state;
  const saveStateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceWritesRef = useRef<{
    save: (patch: WorkspaceSettingsPatch) => Promise<void>;
    reset: () => Promise<void>;
  }>({ save: async () => undefined, reset: async () => undefined });
  const [settingsFilePath, setSettingsFilePath] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState<"user" | "workspace" | null>(null);

  const clearSaveStateTimer = useCallback(() => {
    if (saveStateTimerRef.current) {
      clearTimeout(saveStateTimerRef.current);
      saveStateTimerRef.current = null;
    }
  }, []);

  const markSaving = useCallback(() => {
    clearSaveStateTimer();
    setSaveState("saving");
  }, [clearSaveStateTimer]);

  const markSaved = useCallback(() => {
    clearSaveStateTimer();
    setSaveState("saved");
    saveStateTimerRef.current = setTimeout(() => {
      saveStateTimerRef.current = null;
      setSaveState((current) => (current === "saved" ? "idle" : current));
    }, ACK_MS);
  }, [clearSaveStateTimer]);

  useEffect(() => {
    const row = props.focus
      ? dialogRef.current?.querySelector<HTMLElement>(`[data-testid="${props.focus.row}"]`)
      : null;
    if (!row) {
      const search = dialogRef.current?.querySelector<HTMLElement>(
        `[data-testid="${desktopPins.settingsSearch}"]`,
      );
      (search ?? closeRef.current)?.focus();
      return;
    }
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: "center" });
  }, []);

  useEffect(() => () => clearSaveStateTimer(), [clearSaveStateTimer]);

  useEffect(() => {
    let active = true;
    void bridge()
      .getUserSettingsFilePath()
      .then((path) => {
        if (active) setSettingsFilePath(path);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const openSettingsFile = useCallback(async () => {
    try {
      await bridge().openUserSettingsFile();
    } catch (cause) {
      props.onError?.(ipcErrorMessage(cause, "dohc could not open the settings file."));
    }
  }, [props.onError]);

  useEffect(
    () =>
      bridge().onUserSettingsChanged((result) => {
        settingsEventFiredRef.current = true;
        // A broadcast is newer than any request still in flight: bumping the
        // request counter drops those pending responses, so an older save's
        // answer cannot overwrite this result. The write behind the broadcast
        // already succeeded, so the saved state is honest.
        userSaveRequestRef.next();
        setUserResult(result);
        markSaved();
      }),
    [markSaved],
  );

  useEffect(() => {
    if (props.initialSection) setActiveSection(props.initialSection);
  }, [props.initialSection]);

  useEffect(() => {
    let cancelled = false;
    // New workspace → new token, and drop the previous workspace's settings.
    // Holding on to them would let a control edited before the new workspace's
    // settings arrive merge workspace A's values into a save aimed at B; with no
    // result, saveWorkspaceSettings refuses ("still loading") instead.
    const token = workspaceTokenRef.next();
    settingsEventFiredRef.current = false;
    setWorkspaceResult(null);
    void Promise.all([
      bridge().getUserSettings(),
      props.workspaceIsReady
        ? bridge().getWorkspaceSettings({ workspaceId: props.workspaceId })
        : undefined,
    ])
      .then(([nextUser, nextWorkspace]) => {
        if (cancelled) return;
        // The window already shows these settings: DesktopRoot applies each
        // read and each change. Applying this read again could undo a change
        // that arrived while it was in flight.
        if (!settingsEventFiredRef.current) setUserResult(nextUser);
        if (!workspaceTokenRef.isCurrent(token) || !nextWorkspace) return;
        setWorkspaceResult(nextWorkspace);
        onWorkspaceSettingsRead?.(nextWorkspace);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(ipcErrorMessage(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [props.workspaceId, props.workspaceIsReady]);

  // A shared view lists no Members or Secrets: the workspace it came from does.
  // A joined workspace lists the owner's Members.
  const listsMembers = !props.sharedView || !!props.membership;
  const availableSections = useMemo(
    () =>
      SETTINGS_SECTIONS.filter(
        (section) =>
          (listsMembers || section.id !== "members") &&
          (!props.sharedView || section.id !== "secrets"),
      ),
    [listsMembers, props.sharedView],
  );
  const filteredSections = useMemo(
    () => availableSections.filter((section) => sectionMatches(section, query)),
    [availableSections, query],
  );
  const sharingResults = useSharingSearch(
    props.workspaceId,
    !!props.sharedView,
    props.workspaceIsReady && props.onOpenSharing ? query : "",
  );

  useEffect(() => {
    if (
      !availableSections.some((section) => section.id === activeSection) &&
      availableSections[0]
    ) {
      selectSection(availableSections[0].id);
      return;
    }
    if (
      query.trim() &&
      !filteredSections.some((section) => section.id === activeSection) &&
      filteredSections[0]
    ) {
      selectSection(filteredSections[0].id);
    }
  }, [activeSection, availableSections, filteredSections, query, selectSection]);

  // Answers with what main saved, or null. A failed save reports why and puts back what the file holds.
  const saveUserSettings = useCallback(
    async (settings: DesktopUserSettings): Promise<DesktopUserSettingsResult | null> => {
      if (!userResult) {
        setError("User settings are still loading.");
        return null;
      }
      const requestId = userSaveRequestRef.next();
      const previous = userResult;
      setUserResult((current) => ({
        settings,
        source: current?.source ?? "default",
        ...(current?.warning ? { warning: current.warning } : {}),
        // The entries dohc could not use stay in their rows while it saves.
        ...(current?.agentProblems ? { agentProblems: current.agentProblems } : {}),
      }));
      applyLookSettings(settings);
      const look = currentLookRevision();
      markSaving();
      setError(null);
      try {
        const saved = await bridge().setUserSettings({ settings, base: previous.settings });
        if (!userSaveRequestRef.isCurrent(requestId)) return saved;
        setUserResult(saved);
        markSaved();
        return saved;
      } catch (cause) {
        // Closing Settings can cut a save off. Its failure still reports.
        const cutOff = userSaveRequestRef.isCutOff(requestId);
        if (!cutOff && !userSaveRequestRef.isCurrent(requestId)) return null;
        setSaveState("error");
        setError(ipcErrorMessage(cause));
        const change = { settings, base: previous.settings };
        if (cutOff) reportCutOffWrite(() => bridge().setUserSettings(change), saveWords, cause);
        else props.onError?.(saveWords(cause), cause);
        // `previous` can hold a change an earlier save failed to make, so the
        // dialog goes back to the settings the file holds. A cut-off save puts
        // back the look only while no newer look, from a reopened Settings or
        // another window, has replaced its own.
        const restored = await bridge()
          .getUserSettings()
          .catch(() => previous);
        if (cutOff ? currentLookRevision() !== look : !userSaveRequestRef.isCurrent(requestId))
          return null;
        setUserResult(restored);
        applyLookSettings(restored.settings);
        return null;
      }
    },
    [markSaved, markSaving, props.onError, userResult],
  );

  // Moves agents to the front of the file. A later save outranks it, as saves do.
  const orderAgents = useCallback(
    async (order: readonly string[], failure?: string): Promise<boolean> => {
      const requestId = userSaveRequestRef.next();
      markSaving();
      setError(null);
      try {
        const saved = await bridge().orderAgents({ order: [...order] });
        if (!userSaveRequestRef.isCurrent(requestId)) return true;
        setUserResult(saved);
        markSaved();
        return true;
      } catch (cause) {
        const cutOff = userSaveRequestRef.isCutOff(requestId);
        if (!cutOff && !userSaveRequestRef.isCurrent(requestId)) return false;
        setSaveState("error");
        setError(ipcErrorMessage(cause));
        const words = (reason: unknown) =>
          failure ? withErrorWords(failure, reason) : saveWords(reason);
        if (cutOff)
          reportCutOffWrite(() => bridge().orderAgents({ order: [...order] }), words, cause);
        else props.onError?.(words(cause), cause);
        return false;
      }
    },
    [markSaved, markSaving, props.onError],
  );

  // Takes the changed controls, not the whole file. Main merges them onto the
  // settings on disk, so an edit made outside this dialog (or a file the user
  // repaired after a refusal) survives the next save. The merge here is only
  // the optimistic paint.
  const saveWorkspaceSettings = useCallback(
    async (patch: WorkspaceSettingsPatch) => {
      if (!workspaceResult) {
        setError("Workspace settings are still loading.");
        return;
      }
      const requestId = workspaceSaveRequestRef.next();
      // Capture the workspace this save belongs to. Everything after the await
      // is only allowed to touch state if we are still on that workspace.
      const token = workspaceTokenRef.current();
      const previous = workspaceResult;
      setWorkspaceResult((current) => ({
        settings: mergeWorkspaceSettings(current?.settings ?? DEFAULT_WORKSPACE_SETTINGS, patch),
        source: current?.source ?? "default",
        ...(current?.warning ? { warning: current.warning } : {}),
      }));
      markSaving();
      setError(null);
      try {
        const saved = await bridge().setWorkspaceSettings({
          workspaceId: props.workspaceId,
          patch,
        });
        if (!workspaceTokenRef.isCurrent(token) || !workspaceSaveRequestRef.isCurrent(requestId)) {
          return;
        }
        // A refusal means main wrote nothing: it holds the settings file dohc
        // could not read. Take main's answer — the controls snap back to what
        // is really on disk — and never say "Saved".
        setWorkspaceResult(saved);
        onWorkspaceSettingsRead?.(saved);
        if (saved.refusal) setSaveState("error");
        else markSaved();
      } catch (cause) {
        if (!workspaceWriteFailureShows(token, requestId)) return;
        setWorkspaceResult(previous);
        setSaveState("error");
        setError(ipcErrorMessage(cause));
        props.onError?.(
          ipcErrorMessage(cause, "dohc could not save this workspace's settings."),
          cause,
          () => workspaceWritesRef.current.save(patch),
        );
      }
    },
    [
      markSaved,
      markSaving,
      onWorkspaceSettingsRead,
      props.onError,
      props.workspaceId,
      workspaceResult,
    ],
  );

  // Zoom goes through main's one serialized mutation instead of a full-file
  // save: main persists the level before re-tinting the windows, and its
  // answer is the settings now on disk, so the row paints the level actually
  // in effect.
  const stepZoomSetting = useCallback(
    async (step: "in" | "out" | "reset") => {
      const requestId = userSaveRequestRef.next();
      markSaving();
      setError(null);
      try {
        const saved = await bridge().stepWindowZoom({ step });
        if (!userSaveRequestRef.isCurrent(requestId)) return;
        setUserResult(saved);
        markSaved();
      } catch (cause) {
        // Open Settings shows the refusal, which names the file and the way
        // out. Once closing Settings cut the step off, it reports instead.
        if (userSaveRequestRef.isCutOff(requestId)) {
          reportCutOffWrite(
            () => bridge().stepWindowZoom({ step }),
            (reason) => ipcErrorMessage(reason, "dohc could not change the window zoom."),
            cause,
          );
        }
        if (!userSaveRequestRef.isCurrent(requestId)) return;
        setSaveState("error");
        setError(ipcErrorMessage(cause));
      }
    },
    [markSaved, markSaving],
  );

  const resetUserSettings = useCallback(async () => {
    const requestId = userSaveRequestRef.next();
    const before = userResult?.settings;
    markSaving();
    setError(null);
    try {
      const next = await bridge().resetUserSettings();
      // Undo writes back what the reset cleared, over what the file holds then.
      if (before)
        props.onNotice?.("Reset user settings", () => {
          const undoId = userSaveRequestRef.next();
          void bridge()
            .setUserSettings({ settings: before, base: next.settings })
            .then((restored) => {
              if (!userSaveRequestRef.isCurrent(undoId)) return;
              setUserResult(restored);
              applyLookSettings(restored.settings);
            })
            .catch((cause: unknown) =>
              props.onError?.(
                ipcErrorMessage(cause, "dohc could not undo the reset of your settings."),
                cause,
              ),
            );
        });
      if (!userSaveRequestRef.isCurrent(requestId)) return;
      setUserResult(next);
      applyLookSettings(next.settings);
      markSaved();
    } catch (cause) {
      const cutOff = userSaveRequestRef.isCutOff(requestId);
      if (!cutOff && !userSaveRequestRef.isCurrent(requestId)) return;
      setSaveState("error");
      setError(ipcErrorMessage(cause));
      const words = (reason: unknown) =>
        ipcErrorMessage(reason, "dohc could not reset your settings.");
      if (cutOff) reportCutOffWrite(() => bridge().resetUserSettings(), words, cause);
      else props.onError?.(words(cause), cause);
    }
  }, [markSaved, markSaving, props.onError, props.onNotice, userResult]);

  const resetWorkspaceSettings = useCallback(async () => {
    const requestId = workspaceSaveRequestRef.next();
    const token = workspaceTokenRef.current();
    markSaving();
    setError(null);
    try {
      const next = await bridge().resetWorkspaceSettings({
        workspaceId: props.workspaceId,
      });
      if (!workspaceTokenRef.isCurrent(token) || !workspaceSaveRequestRef.isCurrent(requestId)) {
        return;
      }
      setWorkspaceResult(next);
      onWorkspaceSettingsRead?.(next);
      markSaved();
    } catch (cause) {
      if (!workspaceWriteFailureShows(token, requestId)) return;
      setSaveState("error");
      setError(ipcErrorMessage(cause));
      props.onError?.(
        ipcErrorMessage(cause, "dohc could not reset this workspace's settings."),
        cause,
        () => workspaceWritesRef.current.reset(),
      );
    }
  }, [markSaved, markSaving, onWorkspaceSettingsRead, props.onError, props.workspaceId]);
  // Try again runs the save or reset this dialog would run now, so a retried
  // save merges onto the settings shown then.
  workspaceWritesRef.current = { save: saveWorkspaceSettings, reset: resetWorkspaceSettings };

  // Trusted opens main's dialog, and the person answers there. Restricted
  // Mode also stops the workspace's running app commands.
  const { requestTrust, restrict } = workspaceTrust;
  const changeWorkspaceTrust = useCallback(
    async (value: "trusted" | "restricted") => {
      try {
        if (value === "trusted") await requestTrust();
        else await restrict();
      } catch (cause) {
        props.onError?.(
          ipcErrorMessage(
            cause,
            value === "trusted"
              ? "dohc could not trust this workspace."
              : "dohc could not put this workspace in Restricted Mode.",
          ),
          cause,
          () => changeWorkspaceTrust(value),
        );
      }
    },
    [props.onError, requestTrust, restrict],
  );

  const userSettings = userResult?.settings ?? DEFAULT_USER_SETTINGS;
  const colorScheme = useColorScheme();
  const workspaceSettings = workspaceResult?.settings ?? DEFAULT_WORKSPACE_SETTINGS;
  const activeMeta =
    SETTINGS_SECTIONS.find((section) => section.id === activeSection) ?? SETTINGS_SECTIONS[0];
  const zoomModified = isModified(
    userSettings.appearance.zoomLevel,
    DEFAULT_USER_SETTINGS.appearance.zoomLevel,
  );
  const editorSizeModified = isModified(
    userSettings.editor.fontSize,
    DEFAULT_USER_SETTINGS.editor.fontSize,
  );
  const shortcutPlatform = window.dohcDesktop?.platform;

  const warnings = [
    userResult?.warning,
    workspaceResult?.warning,
    workspaceResult?.refusal,
    error || null,
  ].filter((message): message is string => Boolean(message));

  const saveAppearance = (patch: Partial<DesktopUserSettings["appearance"]>) =>
    saveUserSettings({ ...userSettings, appearance: { ...userSettings.appearance, ...patch } });
  const saveEditor = (patch: Partial<DesktopUserSettings["editor"]>) =>
    saveUserSettings({ ...userSettings, editor: { ...userSettings.editor, ...patch } });
  const customizeRow = (row: string) => (props.focus?.row === row ? { highlighted: true } : {});
  const searchTerm = query.trim().toLowerCase();
  const rowSearchMatch = (...terms: string[]) =>
    searchTerm.length > 0 && terms.join(" ").toLowerCase().includes(searchTerm);

  const renderSection = () => {
    if (query.trim() && filteredSections.length === 0) {
      if (sharingResults.length > 0) return null;
      return (
        <div className="py-12">
          <EmptyState
            data-testid={desktopPins.settingsEmptySearch}
            icon={Search}
            title={`No settings match "${query}".`}
          />
        </div>
      );
    }

    if (!props.workspaceIsReady && activeMeta.scope !== "User") {
      if (props.workspaceOpenFailed) {
        return (
          <p className="text-sm text-muted">
            dohc could not open this workspace. Close Settings to try again.
          </p>
        );
      }
      return <PendingState layout="panel" label="Loading settings…" />;
    }

    switch (activeSection) {
      case "appearance":
        return (
          <div data-testid={settingsSectionPin("appearance")}>
            <SettingsSection title="App">
              <SettingRow
                title="Theme"
                fullWidth
                searchMatch={rowSearchMatch("Theme", "light", "dark", "system")}
                modified={isModified(
                  userSettings.appearance.themeMode,
                  DEFAULT_USER_SETTINGS.appearance.themeMode,
                )}
                onReset={() =>
                  void saveUserSettings({
                    ...userSettings,
                    appearance: {
                      ...userSettings.appearance,
                      themeMode: DEFAULT_USER_SETTINGS.appearance.themeMode,
                    },
                  })
                }
                testId="settings-row-theme"
              >
                <ThemeControl
                  value={userSettings.appearance.themeMode}
                  onChange={(themeMode) =>
                    void saveUserSettings({
                      ...userSettings,
                      appearance: { ...userSettings.appearance, themeMode },
                    })
                  }
                />
              </SettingRow>
              <SettingRow
                title="Zoom"
                searchMatch={rowSearchMatch("Zoom", "scale")}
                modified={zoomModified}
                onReset={() => void stepZoomSetting("reset")}
                testId="settings-row-zoom"
              >
                <StepperControl
                  setting="zoom"
                  value={`${zoomPercent(userSettings.appearance.zoomLevel)}%`}
                  decrease={{
                    label: "Zoom out",
                    keys: shortcutKeys("zoom-out", shortcutPlatform),
                    disabled: userSettings.appearance.zoomLevel <= MIN_ZOOM_LEVEL,
                    onClick: () => void stepZoomSetting("out"),
                  }}
                  reset={{
                    label: `Reset to ${zoomPercent(DEFAULT_USER_SETTINGS.appearance.zoomLevel)}%`,
                    to: `${zoomPercent(DEFAULT_USER_SETTINGS.appearance.zoomLevel)}%`,
                    keys: shortcutKeys("zoom-reset", shortcutPlatform),
                    onClick: () => {
                      if (zoomModified) void stepZoomSetting("reset");
                    },
                  }}
                  increase={{
                    label: "Zoom in",
                    keys: shortcutKeys("zoom-in", shortcutPlatform),
                    disabled: userSettings.appearance.zoomLevel >= MAX_ZOOM_LEVEL,
                    onClick: () => void stepZoomSetting("in"),
                  }}
                />
              </SettingRow>
              <SettingRow
                title="Accent color"
                searchMatch={rowSearchMatch("Accent color", "color", "hue")}
                modified={userSettings.appearance.accentColor !== null}
                onReset={() => void saveAppearance({ accentColor: null })}
                testId="settings-row-accent"
              >
                <ColorControl
                  label="Accent color"
                  value={userSettings.appearance.accentColor ?? palette[colorScheme].accent}
                  onChange={(accentColor) =>
                    void saveAppearance({
                      accentColor:
                        accentColor.toLowerCase() === palette[colorScheme].accent.toLowerCase()
                          ? null
                          : accentColor,
                    })
                  }
                />
              </SettingRow>
            </SettingsSection>
            <SettingsSection title="Editor">
              <SettingRow
                title="Editor font"
                searchMatch={rowSearchMatch("Editor font", "sans", "serif", "mono", "typography")}
                modified={isModified(
                  userSettings.editor.fontFamily,
                  DEFAULT_USER_SETTINGS.editor.fontFamily,
                )}
                onReset={() =>
                  void saveEditor({ fontFamily: DEFAULT_USER_SETTINGS.editor.fontFamily })
                }
                testId="settings-row-editor-font"
                {...customizeRow("settings-row-editor-font")}
              >
                <div className="[&_[role=radio]:nth-child(2)]:font-serif [&_[role=radio]:nth-child(3)]:font-mono">
                  <SegmentedControl
                    label="Editor font"
                    value={userSettings.editor.fontFamily}
                    options={[
                      { value: "sans", label: "Sans" },
                      { value: "serif", label: "Serif" },
                      { value: "mono", label: "Mono" },
                      // A font installed on this computer that the file names.
                      ...((EDITOR_FONTS as readonly string[]).includes(
                        userSettings.editor.fontFamily,
                      )
                        ? []
                        : [
                            {
                              value: userSettings.editor.fontFamily,
                              label: userSettings.editor.fontFamily,
                            },
                          ]),
                    ]}
                    onChange={(fontFamily) => void saveEditor({ fontFamily })}
                  />
                </div>
              </SettingRow>
              <SettingRow
                title="Editor text size"
                searchMatch={rowSearchMatch("Editor text size", "font size")}
                modified={editorSizeModified}
                onReset={() => void saveEditor({ fontSize: DEFAULT_USER_SETTINGS.editor.fontSize })}
                testId="settings-row-editor-size"
              >
                <StepperControl
                  setting="editor text size"
                  value={`${userSettings.editor.fontSize}px`}
                  decrease={{
                    label: "Smaller editor text",
                    disabled: userSettings.editor.fontSize <= MIN_EDITOR_FONT_SIZE,
                    onClick: () => void saveEditor({ fontSize: userSettings.editor.fontSize - 1 }),
                  }}
                  reset={{
                    label: `Reset to ${DEFAULT_USER_SETTINGS.editor.fontSize}px`,
                    to: `${DEFAULT_USER_SETTINGS.editor.fontSize}px`,
                    onClick: () => {
                      if (editorSizeModified)
                        void saveEditor({ fontSize: DEFAULT_USER_SETTINGS.editor.fontSize });
                    },
                  }}
                  increase={{
                    label: "Larger editor text",
                    disabled: userSettings.editor.fontSize >= MAX_EDITOR_FONT_SIZE,
                    onClick: () => void saveEditor({ fontSize: userSettings.editor.fontSize + 1 }),
                  }}
                />
              </SettingRow>
            </SettingsSection>
          </div>
        );
      case "keyboard":
        return (
          <div data-testid={settingsSectionPin("keyboard")}>
            <KeyboardSettings
              platform={shortcutPlatform}
              devTools={bridge().devTools}
              query={query}
            />
          </div>
        );
      case "agents":
        return (
          <div data-testid={settingsSectionPin("agents")}>
            <AgentsMcpSettings
              onError={props.onError}
              workspaceId={props.workspaceId}
              {...(props.membersWorkspaceId
                ? { membersWorkspaceId: props.membersWorkspaceId }
                : {})}
              workspaceName={
                props.workspaceName ?? workspaceName({ rootPath: props.workspacePath })
              }
              {...(props.openAgent &&
              (userResult !== null ||
                !("agentId" in props.openAgent) ||
                isPersonalAgentId(props.openAgent.agentId))
                ? { openAgent: props.openAgent }
                : {})}
              settings={userSettings}
              agentProblems={userResult?.agentProblems}
              onSave={saveUserSettings}
              onOrder={orderAgents}
              {...(props.onNotice ? { onNotice: props.onNotice } : {})}
              onOpenSettingsFile={() => void openSettingsFile()}
              sharedView={props.sharedView}
              sessionRecorderOn={props.sessionRecorderOn}
              {...(props.onClearError ? { onClearError: props.onClearError } : {})}
              trust={{
                trusted: workspaceTrust.trusted,
                asking: workspaceTrust.asking,
                onTrust: () => void changeWorkspaceTrust("trusted"),
              }}
            />
          </div>
        );
      case "cloud":
        return (
          <div data-testid={settingsSectionPin("cloud")}>
            <SettingsSection>
              {props.cloud ? (
                <CloudSyncSettings
                  workspaceId={props.workspaceId}
                  sharedView={props.sharedView}
                  cloud={props.cloud}
                  agents={userSettings.agents}
                />
              ) : null}
              {!props.sharedView && props.onOpenLiveDocuments ? (
                <SettingRow
                  title="Live documents"
                  searchMatch={rowSearchMatch("Live documents", "editing", "live")}
                  description="Manage live editing for pages in this workspace. Stopping one keeps the file and its History."
                  testId="settings-row-live-documents"
                >
                  <PrimaryButton
                    aria-label="Open live documents"
                    onClick={props.onOpenLiveDocuments}
                  >
                    Open
                  </PrimaryButton>
                </SettingRow>
              ) : null}
            </SettingsSection>
          </div>
        );
      case "members":
        return (
          <div data-testid={settingsSectionPin("members")}>
            {listsMembers ? (
              <MembersSettings
                workspaceId={props.workspaceId}
                {...(props.membership ? { joined: true } : {})}
                workspaceName={
                  props.workspaceName ?? workspaceName({ rootPath: props.workspacePath })
                }
                {...(props.cloud ? { cloud: props.cloud } : {})}
                onOpenSync={() => {
                  setQuery("");
                  selectSection("cloud");
                }}
                {...(props.onError ? { onError: props.onError } : {})}
                {...(props.onClearError ? { onClearError: props.onClearError } : {})}
                {...(props.onMessageMember ? { onMessage: props.onMessageMember } : {})}
                {...(props.serverNamed ? { serverNamed: true } : {})}
              />
            ) : null}
          </div>
        );
      case "apps":
        return (
          <div data-testid={settingsSectionPin("apps")}>
            <AppsSettings
              workspaceId={props.workspaceId}
              sharedView={!!props.sharedView}
              defaultPreviewMode={workspaceSettings.sites.defaultPreviewMode}
              defaultModified={isModified(
                workspaceSettings.sites.defaultPreviewMode,
                DEFAULT_WORKSPACE_SETTINGS.sites.defaultPreviewMode,
              )}
              onDefaultChange={(defaultPreviewMode) =>
                void saveWorkspaceSettings({ sites: { defaultPreviewMode } })
              }
              onDefaultReset={() =>
                void saveWorkspaceSettings({
                  sites: {
                    defaultPreviewMode: DEFAULT_WORKSPACE_SETTINGS.sites.defaultPreviewMode,
                  },
                })
              }
              {...(!props.sharedView
                ? {
                    trust: {
                      trusted: workspaceTrust.trusted,
                      onOpen: () => {
                        setQuery("");
                        selectSection("privacy");
                      },
                    },
                  }
                : {})}
              pinned={pinnedAppsFor(userSettings, props.workspaceId)}
              sendToPhones={userSettings.apps.sendToPhones}
              onSendToPhonesChange={(sendToPhones) =>
                void saveUserSettings({
                  ...userSettings,
                  apps: { ...userSettings.apps, sendToPhones },
                })
              }
              {...(props.onSetAppPinned ? { onSetPinned: props.onSetAppPinned } : {})}
              {...(props.onOpenApp ? { onOpenApp: props.onOpenApp } : {})}
              {...(props.onError ? { onError: props.onError } : {})}
              {...(props.onClearError ? { onClearError: props.onClearError } : {})}
            />
          </div>
        );
      case "files":
        return (
          <div data-testid={settingsSectionPin("files")}>
            <SettingsSection>
              <SettingRow
                title="Attachments"
                searchMatch={rowSearchMatch("Attachments", "images", "paste", "drop")}
                modified={isModified(
                  workspaceSettings.files.attachmentLocation,
                  DEFAULT_WORKSPACE_SETTINGS.files.attachmentLocation,
                )}
                onReset={() =>
                  void saveWorkspaceSettings({
                    files: {
                      attachmentLocation: DEFAULT_WORKSPACE_SETTINGS.files.attachmentLocation,
                    },
                  })
                }
                testId="settings-row-attachment-location"
                description="Where dohc saves an image you paste, drop, or insert into a page."
                top
                aside={
                  <AttachmentLocationControl
                    value={workspaceSettings.files.attachmentLocation}
                    folderName={workspaceSettings.files.attachmentFolderName}
                    onChange={(attachmentLocation) =>
                      void saveWorkspaceSettings({ files: { attachmentLocation } })
                    }
                  />
                }
              />
              <SettingRow
                title="Folder name"
                searchMatch={rowSearchMatch("Folder name", "assets", "attachment")}
                description={
                  workspaceSettings.files.attachmentLocation === "same-folder" ? (
                    <span id="attachment-folder-unused">
                      Not used when images go beside the page.
                    </span>
                  ) : undefined
                }
                modified={isModified(
                  workspaceSettings.files.attachmentFolderName,
                  DEFAULT_WORKSPACE_SETTINGS.files.attachmentFolderName,
                )}
                onReset={() =>
                  void saveWorkspaceSettings({
                    files: {
                      attachmentFolderName: DEFAULT_WORKSPACE_SETTINGS.files.attachmentFolderName,
                    },
                  })
                }
                testId="settings-row-attachment-folder"
              >
                <TextControl
                  label="Attachment folder name"
                  value={workspaceSettings.files.attachmentFolderName}
                  placeholder="assets"
                  testId="attachment-folder-input"
                  disabled={workspaceSettings.files.attachmentLocation === "same-folder"}
                  describedBy={
                    workspaceSettings.files.attachmentLocation === "same-folder"
                      ? "attachment-folder-unused"
                      : undefined
                  }
                  maxLength={ATTACHMENT_FOLDER_NAME_MAX_LENGTH}
                  onChange={(attachmentFolderName) =>
                    void saveWorkspaceSettings({
                      files: {
                        // mergeWorkspaceSettings re-parses and throws past the
                        // schema bound, and this is a plain change handler — an
                        // over-long value must be clamped, not thrown. `maxLength`
                        // already stops typing and pasting; this is the belt to
                        // its braces (a longer value can only arrive if the two
                        // ever drift).
                        attachmentFolderName: attachmentFolderName.slice(
                          0,
                          ATTACHMENT_FOLDER_NAME_MAX_LENGTH,
                        ),
                      },
                    })
                  }
                />
              </SettingRow>
            </SettingsSection>
          </div>
        );
      case "privacy":
        return (
          <div data-testid={settingsSectionPin("privacy")}>
            <SettingsSection title="This workspace">
              {!props.sharedView ? (
                <SettingRow
                  title="Workspace trust"
                  searchMatch={rowSearchMatch("Workspace trust", "restricted", "trusted")}
                  description="A trusted workspace runs its apps' dev and build commands, and starts agents, on this computer."
                  testId="settings-row-workspace-trust"
                >
                  <div className="shrink-0 whitespace-nowrap">
                    <SegmentedControl
                      label="Workspace trust"
                      testId="workspace-trust-control"
                      value={workspaceTrust.trusted ? "trusted" : "restricted"}
                      options={[
                        { value: "trusted", label: "Trusted" },
                        { value: "restricted", label: "Restricted Mode" },
                      ]}
                      disabled={workspaceTrust.trusted === null || workspaceTrust.asking}
                      onChange={(value) => void changeWorkspaceTrust(value)}
                    />
                  </div>
                </SettingRow>
              ) : null}
              <SettingRow
                title="Confirm external links"
                searchMatch={rowSearchMatch("Confirm external links", "links")}
                description="Ask before dohc opens a link in another app."
                modified={isModified(
                  workspaceSettings.privacy.confirmExternalLinks,
                  DEFAULT_WORKSPACE_SETTINGS.privacy.confirmExternalLinks,
                )}
                onReset={() =>
                  void saveWorkspaceSettings({
                    privacy: {
                      confirmExternalLinks: DEFAULT_WORKSPACE_SETTINGS.privacy.confirmExternalLinks,
                    },
                  })
                }
              >
                <SwitchControl
                  label="Confirm external links"
                  checked={workspaceSettings.privacy.confirmExternalLinks}
                  onChange={(confirmExternalLinks) =>
                    void saveWorkspaceSettings({ privacy: { confirmExternalLinks } })
                  }
                />
              </SettingRow>
            </SettingsSection>
            <SettingsSection title="Reports">
              <ReportsSettings
                privacy={userSettings.privacy}
                onChange={(privacy) => void saveUserSettings({ ...userSettings, privacy })}
                onError={props.onError}
              />
            </SettingsSection>
            <UsageRecordSettings onError={props.onError} />
          </div>
        );
      case "secrets":
        return (
          <div data-testid={settingsSectionPin("secrets")} className="flex flex-col gap-10">
            <WorkspaceSecretsSettings
              workspaceId={props.workspaceId}
              {...(props.onError ? { onError: props.onError } : {})}
            />
            <WorkspaceWebhooksSettings
              workspaceId={props.workspaceId}
              {...(props.onError ? { onError: props.onError } : {})}
            />
          </div>
        );
      case "advanced":
        return (
          <div data-testid={settingsSectionPin("advanced")}>
            <SettingsSection>
              <ScheduleHostRow
                workspaceId={props.workspaceId}
                {...(props.onError ? { onError: props.onError } : {})}
              />
              <SettingRow
                title="Settings file"
                searchMatch={rowSearchMatch("Settings file", "json")}
                description="Changes apply when you save the file."
                testId="settings-row-settings-file"
              >
                {settingsFilePath ? (
                  <div className="min-w-0 max-w-70">
                    <CopyField
                      label="Copy settings file path"
                      copiedLabel="Path copied"
                      copyTestId="settings-file-path-copy"
                      getText={() => settingsFilePath}
                    >
                      <code title={settingsFilePath} className="font-sans">
                        {settingsFilePath}
                      </code>
                    </CopyField>
                  </div>
                ) : null}
                <SecondaryButton
                  aria-label="Open settings file"
                  onClick={() => void openSettingsFile()}
                  className="shrink-0"
                >
                  Open
                </SecondaryButton>
              </SettingRow>
              <SettingRow
                title="Reset user settings"
                searchMatch={rowSearchMatch("Reset user settings", "defaults")}
                description="Clears your name and agents, and puts other user settings on this computer back to their defaults."
                modified={isModified(userSettings, DEFAULT_USER_SETTINGS)}
                testId="settings-row-reset-user"
              >
                <SecondaryButton onClick={() => setConfirmReset("user")}>
                  Reset user
                </SecondaryButton>
              </SettingRow>
              <SettingRow
                title="Reset workspace settings"
                searchMatch={rowSearchMatch("Reset workspace settings", "defaults")}
                description="Restore this workspace's settings to defaults. Your files stay untouched."
                modified={isModified(workspaceSettings, DEFAULT_WORKSPACE_SETTINGS)}
                testId="settings-row-reset-workspace"
              >
                <SecondaryButton onClick={() => setConfirmReset("workspace")}>
                  Reset workspace
                </SecondaryButton>
              </SettingRow>
            </SettingsSection>
          </div>
        );
      case "general":
      default:
        return (
          <div data-testid={settingsSectionPin("general")}>
            <SettingsSection title="Chat profile">
              <div
                data-testid="settings-row-preferred-name"
                {...(props.focus?.row === "settings-row-preferred-name"
                  ? {
                      "data-highlighted": true,
                      role: "group",
                      "aria-label": "Profile",
                      tabIndex: -1,
                    }
                  : {})}
                className={`py-5 ${props.focus?.row === "settings-row-preferred-name" ? "-mx-2 my-2 rounded-md bg-selected px-2 py-3" : ""}`}
              >
                <ProfileHeader
                  value={userSettings.profile.preferredName}
                  onChange={async (preferredName) => {
                    await saveUserSettings({
                      ...userSettings,
                      profile: { ...userSettings.profile, preferredName },
                    });
                  }}
                  testIdPrefix="general-preferred-name"
                >
                  <div
                    data-testid="settings-row-your-color"
                    className="flex flex-wrap items-center gap-2"
                  >
                    {/* Reset gives the choice back to dohc. */}
                    <ResetButton
                      onReset={
                        userSettings.appearance.yourColor === null
                          ? undefined
                          : () => void saveAppearance({ yourColor: null })
                      }
                    />
                    <HueControl
                      label="Your color"
                      shape="person"
                      value={userSettings.appearance.yourColor}
                      onChange={(yourColor) => void saveAppearance({ yourColor })}
                    />
                  </div>
                </ProfileHeader>
              </div>
            </SettingsSection>
            <SettingsSection title="App">
              <SettingRow
                title="Open chats in"
                description={
                  userSettings.chats.openIn === "tab"
                    ? "Open each conversation in its own tab."
                    : "Keep your file visible beside the conversation."
                }
                testId="settings-row-chats-open-in"
                searchMatch={rowSearchMatch("Open chats in", "Tab", "Side pane", "Conversation")}
                modified={userSettings.chats.openIn !== DEFAULT_USER_SETTINGS.chats.openIn}
                onReset={() => {
                  void saveUserSettings({ ...userSettings, chats: DEFAULT_USER_SETTINGS.chats });
                }}
              >
                <ChatLayoutControl
                  value={userSettings.chats.openIn}
                  onChange={(openIn) => {
                    if (openIn !== userSettings.chats.openIn)
                      void saveUserSettings({ ...userSettings, chats: { openIn } });
                  }}
                />
              </SettingRow>
              <SettingRow
                title="dohc"
                searchMatch={rowSearchMatch("dohc", "update", "version")}
                lead={
                  <span
                    aria-hidden
                    className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-bg text-ink"
                  >
                    <DohcMark size={18} />
                  </span>
                }
                // No channel: a nightly's version names it, and "latest"
                // beside a failure reads as up to date.
                detail={
                  updateState?.currentVersion ? (
                    <span
                      data-testid="desktop-updates-version"
                      className="select-text text-[12px] tabular-nums text-muted"
                    >
                      <span className="sr-only">Version </span>
                      {updateState.currentVersion}
                    </span>
                  ) : null
                }
                description={
                  <span
                    data-testid="desktop-updates-status"
                    data-state={updateState?.status ?? "unknown"}
                    className={updateState?.failure ? "text-danger" : undefined}
                  >
                    {updateState ? updateStatusLine(updateState) : "Update status is unavailable."}
                  </span>
                }
                aside={
                  updateState?.installCommand ? (
                    <CopyField
                      label="Copy install command"
                      copiedLabel="Install command copied"
                      copyTestId="desktop-updates-install-command-copy"
                      getText={() => updateState.installCommand ?? null}
                    >
                      <code
                        data-testid="desktop-updates-install-command"
                        title={updateState.installCommand}
                      >
                        {updateState.installCommand}
                      </code>
                    </CopyField>
                  ) : undefined
                }
                testId="settings-row-desktop-updates"
              >
                {/* One button for every step. It fills once the next step is
                    the person's: Update, then Restart to update. */}
                {update.step ? (
                  update.step.action === "download" || update.step.action === "install" ? (
                    <PrimaryButton
                      data-testid="desktop-updates-step"
                      disabled={update.step.action === null}
                      onClick={() => {
                        const action = update.step?.action;
                        if (action) void update.run(action);
                      }}
                      className="flex shrink-0 items-center gap-2"
                    >
                      {update.step.Icon ? <update.step.Icon size={12} aria-hidden /> : null}
                      <UpdateStepLabel step={update.step} />
                    </PrimaryButton>
                  ) : (
                    <SecondaryButton
                      data-testid="desktop-updates-step"
                      disabled={update.step.action === null}
                      onClick={() => {
                        const action = update.step?.action;
                        if (action) void update.run(action);
                      }}
                      className="flex shrink-0 items-center gap-2"
                    >
                      {update.step.Icon ? <update.step.Icon size={12} aria-hidden /> : null}
                      <UpdateStepLabel step={update.step} />
                    </SecondaryButton>
                  )
                ) : null}
              </SettingRow>
            </SettingsSection>
          </div>
        );
    }
  };

  const visibleSections = query.trim() ? filteredSections : availableSections;

  // Toasts don't move Settings. The panel gives back the room Overlay leaves
  // for them, and its content leaves that room instead, so the last controls
  // scroll clear of the toasts.
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      tabIndex={-1}
      data-testid={desktopPins.settingsDialog}
      data-active-section={activeSection}
      className="group/settings dohc-elevated relative -mb-[var(--dohc-toast-room,0px)] flex h-[min(760px,calc(100vh-112px))] w-[min(1040px,calc(100vw-32px))] overflow-hidden rounded-2xl border border-line bg-bg max-[720px]:flex-col"
    >
      <SettingsNav
        workspacePath={props.workspacePath}
        workspaceName={props.workspaceName}
        sections={visibleSections}
        activeSection={activeSection}
        onSelect={selectSection}
        query={query}
        onQuery={setQuery}
        status={<StatusPill state={saveState} />}
      />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {warnings.length > 0 ? (
          <div className="flex shrink-0 flex-col gap-1 border-b border-line bg-panel px-12 py-2 max-[720px]:px-4">
            {warnings.map((warning, index) => (
              <div
                key={`${index}-${warning}`}
                data-testid={desktopPins.settingsWarning}
                className="flex items-center gap-2 text-[12px] text-warning"
              >
                <AlertTriangle size={12} aria-hidden />
                {warning}
              </div>
            ))}
          </div>
        ) : null}

        {/* The right padding keeps the title clear of the close button. */}
        <section className="min-h-0 flex-1 overflow-auto px-12 pt-10 pb-[calc(var(--dohc-toast-room,0px)+3rem)] scroll-pb-[var(--dohc-toast-room,0px)] max-[720px]:px-4 max-[720px]:pt-4 max-[720px]:pb-[calc(var(--dohc-toast-room,0px)+1rem)]">
          {/* Only Sharing matched: no section's heading stands over its results. */}
          <h3
            // The Agents and Apps pages show their own titles.
            hidden={
              activeSection === "agents" ||
              activeSection === "apps" ||
              (!!query.trim() && filteredSections.length === 0 && sharingResults.length > 0)
            }
            className="m-0 mb-6 pr-8 font-serif text-[32px] leading-tight tracking-tight text-ink max-[720px]:text-2xl"
          >
            {activeMeta.label}
          </h3>
          {props.onOpenSharing ? (
            <SharingSearchResults results={sharingResults} onOpen={props.onOpenSharing} />
          ) : null}
          {renderSection()}
        </section>
      </main>

      <button
        ref={closeRef}
        type="button"
        aria-label="Close settings"
        title="Close settings"
        onClick={props.onClose}
        className="absolute right-3 top-3 grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
      >
        <X size={16} aria-hidden />
      </button>

      {confirmReset === "user" ? (
        <ConfirmDialog
          title="Reset user settings?"
          icon={RotateCcw}
          intent="danger"
          confirmLabel="Reset user"
          testId="settings-confirm-reset-user"
          cancelTestId="settings-cancel-reset-user"
          confirmTestId="settings-confirm-reset-user-action"
          onCancel={() => setConfirmReset(null)}
          onConfirm={() => {
            setConfirmReset(null);
            void resetUserSettings();
          }}
        >
          <p className="m-0">
            This clears your name and agents and puts every other user setting on this computer back
            to its default.
          </p>
        </ConfirmDialog>
      ) : null}
      {confirmReset === "workspace" ? (
        <ConfirmDialog
          title="Reset workspace settings?"
          icon={RotateCcw}
          intent="danger"
          confirmLabel="Reset workspace"
          testId="settings-confirm-reset-workspace"
          cancelTestId="settings-cancel-reset-workspace"
          confirmTestId="settings-confirm-reset-workspace-action"
          onCancel={() => setConfirmReset(null)}
          onConfirm={() => {
            setConfirmReset(null);
            void resetWorkspaceSettings();
          }}
        >
          <p className="m-0">
            Restore local settings for this workspace without touching workspace content.
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
