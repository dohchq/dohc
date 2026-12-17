import { WORKSPACE_SETTINGS_DEFAULTS } from "@dohc/workspace-contracts/workspace-settings-values";
import { X } from "lucide-react";
import { useId, useState } from "react";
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

function WorkspaceLinksSettings({
  workspaceId,
  onError,
}: {
  workspaceId: string;
  onError: ReportsPrivacyProps["onError"];
}) {
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: `workspace-settings:${workspaceId}`,
    load: () => bridge().getWorkspaceSettings({ workspaceId }),
  });
  const [saved, setSaved] = useState<{ workspaceId: string; confirm: boolean } | null>(null);
  const requests = useRequestSequence([workspaceId]);
  const fallback = WORKSPACE_SETTINGS_DEFAULTS.privacy.confirmExternalLinks;
  const current =
    saved?.workspaceId === workspaceId
      ? saved.confirm
      : (query.value?.settings.privacy.confirmExternalLinks ?? fallback);

  const save = async (confirmExternalLinks: boolean) => {
    const token = requests.next();
    const previous = current;
    setSaved({ workspaceId, confirm: confirmExternalLinks });
    try {
      const result = await bridge().setWorkspaceSettings({
        workspaceId,
        patch: { privacy: { confirmExternalLinks } },
      });
      if (!requests.isCurrent(token)) return;
      if (result.refusal) {
        setSaved({ workspaceId, confirm: previous });
        return onError(result.refusal);
      }
      setSaved({ workspaceId, confirm: result.settings.privacy.confirmExternalLinks });
    } catch (error) {
      if (!requests.isCurrent(token)) return;
      setSaved({ workspaceId, confirm: previous });
      onError("dohc could not save your link setting.", error, () => save(confirmExternalLinks));
    }
  };

  return (
    <SettingRow
      title="Ask before opening external links"
      description="Show a confirmation prompt before opening a web or email link outside dohc in this workspace."
      modified={current !== fallback}
      onReset={() => void save(fallback)}
      testId="settings-row-confirm-external-links"
    >
      <SwitchControl
        label="Ask before opening external links"
        checked={current}
        disabled={query.value === undefined && !query.error}
        onChange={(checked) => void save(checked)}
      />
    </SettingRow>
  );
}

export function ReportsPrivacyContent({
  workspaceId,
  privacy,
  onChange,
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
            <WorkspaceLinksSettings workspaceId={workspaceId} onError={onError} />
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
