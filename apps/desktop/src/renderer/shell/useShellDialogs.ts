import { useCallback, useState } from "react";
import type { RelayShareTarget } from "../RelayShareDialog";
import type { AgentsOpen } from "../settings/AgentList";
import type { CustomizePart } from "../settings/customize";
import type { SettingsSectionId } from "../settings/settingsRegistry";
import type { WorkbenchTab } from "../workbench/workbenchState";
import type { NoticeShare } from "./useSentNoticeProps";

// The shell's own dialogs and what each one opens with. A kind is open while
// it has a payload; closing it drops the payload, so nothing it opened with
// outlives it.
export type ShellDialogPayloads = {
  palette: true;
  quickOpen: true;
  newFile: true;
  newApp: "choose" | "form";
  personalApps: true;
  workspaceApps: true;
  quickCapture: true;
  collectionRecovery: true;
  collectionConnections: true;
  conflictReview: true;
  newGroup: true;
  // The folder to create the Collection in; "" is the workspace root.
  newCollection: string;
  agentRunUndo: {
    agentRunId: string;
    kind: "agent-run" | "restore-batch";
    agentName: string | null;
  };
  proposalReview: string;
  // The tabs a close asked for, and the paths among them whose last save failed.
  unsavedClose: {
    targets: ReadonlyArray<{ groupId: string; tab: WorkbenchTab }>;
    paths: string[];
  };
  share: RelayShareTarget;
  openShare: NoticeShare | "blank";
  // The document a notice opened the list for, so the list shows that row.
  liveDocuments: { reveal: string | null };
  settings: {
    section: SettingsSectionId;
    fromCanvasSettings?: boolean;
    // The part a Customize… command opened Settings for, if one did.
    focus: CustomizePart | null;
    // The personal agent whose page Settings › Agents opens, or its Add agent sheet.
    agent: AgentsOpen | null;
  };
  // The address the sign-in opens with, and whether it signs in again to the
  // session's server.
  cloud: { serverUrl: string; renew: boolean };
};

export type ShellDialog = keyof ShellDialogPayloads;
export type ShownDialogs = Readonly<Partial<ShellDialogPayloads>>;
type Update<K extends ShellDialog> = (
  current: ShellDialogPayloads[K] | undefined,
) => ShellDialogPayloads[K] | null;
type Next<K extends ShellDialog> = ShellDialogPayloads[K] | null | Update<K>;

// Cloud and Live documents open above Settings. Settings asked for from
// anywhere else takes their place, so the dialog on top holds the keyboard,
// and while one is open Settings leaves the dimming to it.
const ABOVE_SETTINGS: readonly ShellDialog[] = ["cloud", "liveDocuments"];
// Settings and Cloud sign-in belong to the account, not the workspace, and a
// stopped window's Open a share only opens the share as its own workspace. So
// they stay open when the workspace stops. Every other kind closes.
const SURVIVES_STOP: readonly ShellDialog[] = ["settings", "cloud", "openShare"];

function without(shown: ShownDialogs, kinds: readonly ShellDialog[]): ShownDialogs {
  if (!kinds.some((kind) => shown[kind] !== undefined)) return shown;
  const next: Partial<ShellDialogPayloads> = { ...shown };
  for (const kind of kinds) delete next[kind];
  return next;
}

// `stopped` is read when a dialog is asked for: while the workspace is stopped
// only those dialogs open, so a Notice or menu can't reopen one that could
// write to it.
export function useShellDialogs(stopped: { readonly current: boolean }) {
  const [shown, setShown] = useState<ShownDialogs>({});
  const set = useCallback(
    <K extends ShellDialog>(kind: K, next: Next<K>) => {
      const refused = stopped.current && !SURVIVES_STOP.includes(kind);
      setShown((current) => {
        const value =
          typeof next === "function"
            ? (next as Update<K>)(current[kind])
            : (next as ShellDialogPayloads[K] | null);
        if (value === null) return without(current, [kind]);
        if (refused || Object.is(current[kind], value)) return current;
        const base = kind === "settings" ? without(current, ABOVE_SETTINGS) : current;
        return { ...base, [kind]: value };
      });
    },
    [stopped],
  );
  const stop = useCallback(() => {
    setShown((current) =>
      without(
        current,
        (Object.keys(current) as ShellDialog[]).filter((kind) => !SURVIVES_STOP.includes(kind)),
      ),
    );
  }, []);
  const settingsScrim = ABOVE_SETTINGS.every((kind) => shown[kind] === undefined);
  return { shown, set, stop, settingsScrim };
}
