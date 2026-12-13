import { Component, type ReactNode } from "react";

type Props = {
  children: ReactNode;
  fallback?: ReactNode;
  inline?: boolean;
};

type State = { failed: boolean };

/**
 * Isolates lazy view chunk load failures so a transient network drop on one
 * panel or tab offers a local retry instead of replacing the whole demo.
 */
export class DemoChunkBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    console.error("Demo view failed to load", error);
  }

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
        <button
          type="button"
          onClick={() => this.setState({ failed: false })}
          className="cursor-pointer rounded-md border border-line bg-panel px-3 py-1 text-[12px] text-ink hover:bg-hover"
        >
          Try again
        </button>
      </div>
    );
  }
}
