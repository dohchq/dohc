import { X } from "lucide-react";
import { useId } from "react";
import type { PrivacySettings } from "../../settings/userSettings";
import { Overlay } from "../Overlay";
import { ReportsSettings } from "./ReportsSettings";
import { SettingsSection } from "./SettingRow";
import { UsageRecordSettings } from "./UsageRecordSettings";

export interface ReportsPrivacyProps {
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

export function ReportsPrivacyContent({ privacy, onChange, onError }: ReportsPrivacyProps) {
  const titleId = useId();
  return (
    <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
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
