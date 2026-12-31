import { useRef, type ComponentType, type ReactNode } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import { dialogPanel, Overlay } from "./Overlay";
import { PreloadableFallback, preloadableLazy } from "./preloadableLazy";
import { SecondaryButton } from "./ui/controls";
import { useFocusReturn } from "./ui/focusReturn";

// Keeps a dialog that fails from taking the window with it. Its note shows
// where the dialog's content would, or as a dialog of its own with `overlay`.
// A `hidden` dialog shows no note until it is seen.
export function DialogBoundary(props: {
  onClose?: () => void;
  overlay?: boolean;
  hidden?: boolean;
  children: ReactNode;
}) {
  const { onClose, overlay, hidden } = props;
  return (
    <ErrorBoundary
      scope="dialog"
      recoveryMessage="The rest of dohc keeps working."
      fallbackClassName={
        onClose && "dohc-elevated w-110 max-w-[85vw] rounded-xl border border-line"
      }
      closeControl={
        onClose && (
          <SecondaryButton size="compact" onClick={onClose}>
            Close
          </SecondaryButton>
        )
      }
      fallback={
        hidden
          ? () => null
          : overlay
            ? (card) => (
                <Overlay onClose={onClose} panelProps={dialogPanel("This view ran into a problem")}>
                  {card}
                </Overlay>
              )
            : undefined
      }
    >
      {props.children}
    </ErrorBoundary>
  );
}

type Closes = { onClose?: () => void; close?: () => void; visible?: boolean };

// A dialog that loads when it first opens and brings its own Overlay. One with
// no way to close is content in a panel that has its own.
export function preloadableDialog<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  loadingLabel?: string,
) {
  const View = preloadableLazy(load);
  function Dialog(props: Props) {
    const { close, onClose = close, visible = true }: Closes = props;
    // The loaded overlay can only remember the loading panel, which disappears
    // in the same commit. Keep the original opener across that handoff.
    const loadingPanel = useRef<HTMLDivElement>(null);
    useFocusReturn(!!(loadingLabel && visible && onClose), loadingPanel);
    return (
      <DialogBoundary onClose={onClose} overlay={!!onClose} hidden={!visible}>
        {loadingLabel && visible && onClose ? (
          // Keep Close Tab and Escape on this dialog while its code loads over another panel.
          <PreloadableFallback
            fallback={
              <Overlay
                panelRef={loadingPanel}
                onClose={onClose}
                panelProps={dialogPanel(loadingLabel)}
              >
                <div className="dohc-elevated flex items-center gap-4 rounded-xl border border-line bg-panel p-4 text-[13px]">
                  <span role="status">{loadingLabel}</span>
                  <SecondaryButton size="compact" onClick={onClose}>
                    Close
                  </SecondaryButton>
                </div>
              </Overlay>
            }
          >
            <View {...props} />
          </PreloadableFallback>
        ) : (
          <View {...props} />
        )}
      </DialogBoundary>
    );
  }
  return Object.assign(Dialog, { preload: View.preload });
}
