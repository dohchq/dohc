import { useCallback, useMemo, useState, type ComponentProps, type ComponentType } from "react";
import { X } from "lucide-react";
import { ErrorBoundary } from "../ErrorBoundary";
import { PreloadableFallback, preloadableLazy } from "../preloadableLazy";
import { PendingState } from "../ui/PendingState";
import type { SettingsDialog } from "./SettingsDialog";

export type DesktopSettingsProps = ComponentProps<typeof SettingsDialog>;
type DesktopSettingsLoader = () => Promise<{
  default: ComponentType<DesktopSettingsProps>;
}>;

const DefaultDesktopSettings = preloadableLazy<DesktopSettingsProps>(() =>
  import("./SettingsDialog").then((mod) => mod.SettingsDialog),
);

export function preloadDesktopSettings(): Promise<void> {
  return DefaultDesktopSettings.preload();
}

function CloseSettings(props: { onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="Close settings"
      title="Close settings"
      onClick={props.onClose}
      className="absolute right-3 top-3 grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
    >
      <X size={16} aria-hidden />
    </button>
  );
}

function SettingsLoading(props: { onClose: () => void }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      data-testid="settings-loading"
      className="dohc-elevated relative flex h-[min(760px,calc(100vh-112px))] w-[min(1040px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg p-2"
    >
      <PendingState layout="panel" label="Loading settings…" />
      <CloseSettings onClose={props.onClose} />
    </div>
  );
}

export function LazyDesktopSettings(
  props: DesktopSettingsProps & { loader?: DesktopSettingsLoader },
) {
  const { loader, ...settingsProps } = props;
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const View = useMemo(
    () =>
      loader
        ? preloadableLazy<DesktopSettingsProps>(() => loader().then((mod) => mod.default))
        : DefaultDesktopSettings,
    [loader, attempt],
  );

  return (
    <ErrorBoundary
      scope="settings"
      resetKeys={[settingsProps.workspaceId, attempt]}
      onRetry={retry}
      fallbackClassName="dohc-elevated relative h-[min(760px,calc(100vh-112px))] w-[min(1040px,calc(100vw-32px))] rounded-xl border border-line"
      recoveryMessage="The workspace is still available."
      closeControl={<CloseSettings onClose={settingsProps.onClose} />}
    >
      <PreloadableFallback fallback={<SettingsLoading onClose={settingsProps.onClose} />}>
        <View key={attempt} {...settingsProps} />
      </PreloadableFallback>
    </ErrorBoundary>
  );
}
