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
  const [pending, setPending] = useState<{
    workspaceId: string;
    confirm: boolean;
    queryValue: typeof query.value;
  } | null>(null);
  const [confirmed, setConfirmed] = useState<{
    workspaceId: string;
    confirm: boolean;
    queryValue: typeof query.value;
  } | null>(null);
  const requests = useRequestSequence([workspaceId]);
  const fallback = WORKSPACE_SETTINGS_DEFAULTS.privacy.confirmExternalLinks;
  const recovered = query.value?.source === "recovered";
  const unreadable = recovered || query.error !== null;
  const loaded = query.value?.settings.privacy.confirmExternalLinks;
  const pendingValue =
    pending?.workspaceId === workspaceId && pending.queryValue === query.value
      ? pending.confirm
      : undefined;
  const confirmedValue =
    confirmed?.workspaceId === workspaceId && confirmed.queryValue === query.value
      ? confirmed.confirm
      : undefined;
  const effective = unreadable ? true : (pendingValue ?? confirmedValue ?? loaded ?? fallback);

  const save = async (confirmExternalLinks: boolean) => {
    const token = requests.next();
    const queryValue = query.value;
    setPending({ workspaceId, confirm: confirmExternalLinks, queryValue });
    try {
      const result = await bridge().setWorkspaceSettings({
        workspaceId,
        patch: { privacy: { confirmExternalLinks } },
      });
      if (!requests.isCurrent(token)) return;
      if (result.refusal) {
        setPending(null);
        return onError(result.refusal);
      }
      setConfirmed({
        workspaceId,
        confirm: result.settings.privacy.confirmExternalLinks,
        queryValue,
      });
      setPending(null);
      void query.retry();
    } catch (error) {
      if (!requests.isCurrent(token)) return;
      setPending(null);
      onError("dohc could not save your link setting.", error, () => save(confirmExternalLinks));
    }
  };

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
