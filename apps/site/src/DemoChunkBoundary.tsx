import { Component, type ReactNode } from "react";

type Props = {
  children: ReactNode;
  fallback?: ReactNode;
  inline?: boolean;
  onError?: () => void;
  onClose?: () => void;
  onReload?: () => void;
};

type State = { failed: boolean };

/**
 * Isolates lazy view chunk load failures so a transient network drop on one
 * panel, tab, or overlay offers an explicit reload (and dismiss for overlays)
 * instead of replacing or trapping the whole demo. Browsers permanently cache
 * rejected ES module fetches per URL, so reloading is the only reliable recovery.
 */
export class DemoChunkBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.error("Demo view failed to load", error);
    this.props.onError?.();
  }

  private reload = () => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div
        role="status"
        className={
          this.props.inline
            ? "flex items-center justify-between gap-2 px-3 py-2 text-[12px] text-muted"
            : "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-bg p-6 text-center text-[13px] text-muted"
        }
      >
        <span>This view could not load.</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={this.reload}
            className="cursor-pointer rounded-md border border-line bg-panel px-3 py-1 text-[12px] text-ink hover:bg-hover"
          >
            Reload page
          </button>
          {this.props.onClose ? (
            <button
              type="button"
              onClick={this.props.onClose}
              className="cursor-pointer rounded-md border border-line bg-bg px-3 py-1 text-[12px] text-muted hover:bg-hover hover:text-ink"
            >
              Close
            </button>
          ) : null}
        </div>
      </div>
    );
  }
}
