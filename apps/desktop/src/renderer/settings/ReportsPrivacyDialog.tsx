import { WORKSPACE_SETTINGS_DEFAULTS } from "@dohc/workspace-contracts/workspace-settings-values";
import { X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { WorkspaceSettingsResult } from "../../ipc/bridgeContract";
import { runInKeyedLane } from "../../keyedLane";
import type { PrivacySettings } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { Overlay } from "../Overlay";
import { useRequestSequence } from "../useRequestSequence";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { ReportsSettings } from "./ReportsSettings";
import { SettingRow, SettingsSection, SwitchControl } from "./SettingRow";
import { UsageRecordSettings } from "./UsageRecordSettings";

export interface ReportsPrivacyProps {
  workspaceId?: string | undefined;
  onWorkspaceSettingsRead?: (read: WorkspaceSettingsResult) => void;
  privacy?: PrivacySettings | null | undefined;
  onChange?: ((privacy: PrivacySettings) => void) | undefined;
  onError(message: string, cause?: unknown, retry?: () => Promise<void>): void;
}

export function ReportsPrivacyDialog(props: ReportsPrivacyProps & { onClose(): void }) {
  const titleId = useId();
  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        role: "dialog",
        "aria-modal": true,
        "aria-labelledby": titleId,
      }}
    >
      <div
        data-testid="first-run-privacy-dialog"
        className="dohc-elevated relative flex max-h-[calc(100vh-112px)] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-6 py-4">
          <h2 id={titleId} className="m-0 text-base font-semibold text-ink">
            Privacy
          </h2>
          <button
            type="button"
            aria-label="Close privacy settings"
            title="Close privacy settings"
            onClick={props.onClose}
            className="grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden />
          </button>
        </div>
        <ReportsPrivacyContent {...props} />
      </div>
    </Overlay>
  );
}

// Closing Privacy does not cancel choices already made in this workspace.
const linkSaves = new Map<string, Promise<void>>();

function WorkspaceLinksSettings({
  workspaceId,
  onError,
  onWorkspaceSettingsRead,
}: Pick<ReportsPrivacyProps, "onError" | "onWorkspaceSettingsRead"> & { workspaceId: string }) {
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `workspace-settings:${workspaceId}`,
    load: () => bridge().getWorkspaceSettings({ workspaceId }),
  });
  useEffect(() => {
    if (query.value) onWorkspaceSettingsRead?.(query.value);
  }, [onWorkspaceSettingsRead, query.value]);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const retry = query.retry;
  useEffect(() => {
    // The first read after reopening can predate the last save.
    const pending = linkSaves.get(workspaceId);
    if (pending) void pending.then(retry);
  }, [workspaceId, retry]);
  const requests = useRequestSequence([workspaceId]);
  const fallback = WORKSPACE_SETTINGS_DEFAULTS.privacy.confirmExternalLinks;
  const recovered = query.value?.source === "recovered";
  const unreadable = recovered || query.error !== null;
  const loaded = query.value?.settings.privacy.confirmExternalLinks;
  const effective = unreadable ? true : (chosen ?? loaded ?? fallback);
  function save(confirmExternalLinks: boolean): Promise<void> {
    const token = requests.next();
    setChosen(confirmExternalLinks);
    // Apply rapid clicks in order. On refusal the previous click may
    // already have been stored, so read back the saved choice either way.
    return runInKeyedLane(linkSaves, workspaceId, async () => {
      try {
        const result = await bridge().setWorkspaceSettings({
          workspaceId,
          patch: { privacy: { confirmExternalLinks } },
        });
        if (!requests.isCurrent(token)) return;
        onWorkspaceSettingsRead?.(result);
        setChosen(result.settings.privacy.confirmExternalLinks);
        if (result.refusal) onError(result.refusal);
      } catch (error) {
        if (requests.isCurrent(token))
          onError("dohc could not save your link setting.", error, () =>
            save(confirmExternalLinks),
          );
      }
      if (requests.isCurrent(token))
        void retry().then(() => {
          if (requests.isCurrent(token)) setChosen(null);
        });
    });
  }

  const description = unreadable
    ? (query.value?.warning ??
      "dohc could not read this workspace’s link setting, so links will ask before opening until the file can be read.")
    : "Show a confirmation prompt before opening a web or email link outside dohc in this workspace.";

  return (
    <SettingRow
      title="Ask before opening external links"
      description={description}
      modified={!unreadable && effective !== fallback}
      onReset={() => void save(fallback)}
      testId="settings-row-confirm-external-links"
    >
      <SwitchControl
        label="Ask before opening external links"
        checked={effective}
        disabled={query.value === undefined || unreadable}
        onChange={(checked) => void save(checked)}
      />
    </SettingRow>
  );
}

export function ReportsPrivacyContent({
  workspaceId,
  privacy,
  onChange,
  onWorkspaceSettingsRead,
  onError,
}: ReportsPrivacyProps) {
  const titleId = useId();
  return (
    <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
      {workspaceId ? (
        <section aria-labelledby={`${titleId}-links`}>
          <h3 id={`${titleId}-links`} className="m-0 mb-2.5 text-sm font-semibold text-ink">
            Links
          </h3>
          <SettingsSection>
            <WorkspaceLinksSettings
              key={workspaceId}
              workspaceId={workspaceId}
              onError={onError}
              onWorkspaceSettingsRead={onWorkspaceSettingsRead}
            />
          </SettingsSection>
        </section>
      ) : null}
      {privacy && onChange ? (
        <section aria-labelledby={`${titleId}-reports`}>
          <h3 id={`${titleId}-reports`} className="m-0 mb-2.5 text-sm font-semibold text-ink">
            Reports
          </h3>
          <SettingsSection>
            <ReportsSettings privacy={privacy} onChange={onChange} onError={onError} />
          </SettingsSection>
        </section>
      ) : null}
      <section aria-labelledby={`${titleId}-usage-record`}>
        <h3 id={`${titleId}-usage-record`} className="m-0 mb-2.5 text-sm font-semibold text-ink">
          Usage record
        </h3>
        <UsageRecordSettings onError={onError} />
      </section>
    </div>
  );
}
