import { Component, type ErrorInfo, type ReactNode } from "react";
import { DohcMark } from "@dohc/brand";
import { requestGuardedReload } from "./RecoveryCloseGuard";
import { reportRendererError } from "./rendererErrorReport";
import { TITLEBAR_HEIGHT_PX } from "./tokens";
import { SecondaryButton } from "./ui/controls";

// Crash containment for the renderer. React unmounts the entire tree when a
// render/lifecycle error reaches the root with no boundary — the user sees a
// permanently blank window ("the app broke"). Two layers stop that:
//
//   1. Scoped <ErrorBoundary> around each risky island (each Widget, the
//      canvas drawing, each dialog): one island crashing renders a small inline
//      "this view hit an error" card with a Try again affordance while the
//      rest of the app keeps working. `resetKeys` clear the error when the
//      user navigates away (switch tab/view) — the crashed render is gone, so
//      the next one gets a clean start.
//   2. The app-level <AppErrorBoundary> (main.tsx) as the last line: a
//      branded full-window recovery screen with a Reload button — never a
//      blank window, whatever threw.
//
// Both log through the existing console path (main/e2e capture stderr and
// pageerror), including React's component stack, and hand the error to main
// for an error report.

function reportBoundaryError(scope: string, error: unknown, info?: ErrorInfo) {
  console.error(
    `[desktop] renderer crash contained by the "${scope}" boundary:`,
    error,
    info?.componentStack ?? "",
  );
  reportRendererError("boundary", error);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// Chromium keeps a view's failed load and gives it to every later try until
// the window reloads, so only a reload can try it again.
const failedToLoad = (error: unknown) =>
  error instanceof TypeError &&
  error.message.startsWith("Failed to fetch dynamically imported module");

function arraysDiffer(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean {
  return a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));
}

export type Retry = { label: string; run: () => void };

type ErrorBoundaryProps = {
  // Names the island in logs and testids ("widget", "drawing", "dialog").
  scope: string;
  // When any of these change (e.g. the active tab or view), a shown error is
  // cleared and the children re-render fresh — navigating away recovers.
  resetKeys?: ReadonlyArray<unknown>;
  // Lazy views use this to trigger a fresh load attempt before the boundary
  // renders its children again.
  onRetry?: () => void;
  // Dialog islands need the same visible card dimensions as their load state.
  fallbackClassName?: string;
  recoveryMessage?: ReactNode;
  // A dialog island's way out, where the loaded dialog puts its own.
  closeControl?: ReactNode;
  // Puts the card somewhere else, or shows something in its place.
  fallback?: (card: ReactNode, retry: Retry) => ReactNode;
  children: ReactNode;
};

type ErrorBoundaryState = { error: unknown; hasError: boolean };

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null, hasError: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error, hasError: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    reportBoundaryError(this.props.scope, error, info);
  }

  override componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.hasError && arraysDiffer(prev.resetKeys ?? [], this.props.resetKeys ?? [])) {
      // oxlint-disable-next-line react/no-did-update-set-state -- resets the boundary once when its reset keys change
      this.setState({ error: null, hasError: false });
    }
  }

  private reset = () => {
    this.props.onRetry?.();
    this.setState({ error: null, hasError: false });
  };

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const unloaded = failedToLoad(this.state.error);
    const retry: Retry = unloaded
      ? { label: "Reload dohc", run: requestGuardedReload }
      : { label: "Try again", run: this.reset };
    const card = (
      <div
        data-testid={`error-boundary-${this.props.scope}`}
        role="alert"
        className={`flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center-safe gap-2 overflow-auto bg-bg px-6 py-4 text-center${
          this.props.fallbackClassName ? ` ${this.props.fallbackClassName}` : ""
        }`}
      >
        <span className="text-sm font-semibold text-ink">This view ran into a problem</span>
        <span className="max-w-md break-words text-xs leading-relaxed text-muted">
          {unloaded ? "It didn’t load. Reload dohc to try again." : errorMessage(this.state.error)}
        </span>
        <span className="max-w-md text-[12px] text-subtle">
          {this.props.recoveryMessage ?? (
            <>The rest of dohc keeps working. Switch to another file or view.</>
          )}
        </span>
        <SecondaryButton
          size="compact"
          data-testid={`error-boundary-${this.props.scope}-retry`}
          onClick={retry.run}
          className="mt-1"
        >
          {retry.label}
        </SecondaryButton>
        {this.props.closeControl}
      </div>
    );
    return this.props.fallback ? this.props.fallback(card, retry) : card;
  }
}

type AppErrorBoundaryState = { error: unknown; hasError: boolean };

// The last line of defense at the root of the tree: whatever escaped every
// scoped boundary lands on a branded full-window recovery screen instead of a
// blank window. Reload restarts the renderer cleanly (workspace state is in
// main / on disk, so nothing is lost).
export class AppErrorBoundary extends Component<{ children: ReactNode }, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { error: null, hasError: false };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { error, hasError: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    reportBoundaryError("app", error, info);
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        data-testid="app-crash-screen"
        role="alert"
        className="relative flex h-screen flex-col items-center justify-center gap-3 bg-bg px-8 text-center"
      >
        {/* No title bar here, so this strip moves the window. */}
        <div
          aria-hidden
          className="titlebar-drag absolute inset-x-0 top-0"
          style={{ height: TITLEBAR_HEIGHT_PX }}
        />
        <DohcMark size={30} className="text-line" />
        <span className="text-sm font-semibold text-ink">dohc ran into an unexpected error</span>
        <span className="max-w-lg break-words text-xs leading-relaxed text-muted">
          {errorMessage(this.state.error)}
        </span>
        <span className="max-w-lg text-[12px] text-subtle">
          Your files are saved on this computer. Reload to continue.
        </span>
        <SecondaryButton
          size="compact"
          data-testid="app-crash-reload"
          // Through the guard, so a blocked reload resumes as a reload. The
          // set-aside-draft warning must not turn it into an exit.
          onClick={requestGuardedReload}
          className="mt-1"
        >
          Reload dohc
        </SecondaryButton>
      </div>
    );
  }
}

// Global reporters for errors React never sees: uncaught exceptions outside
// render (event handlers, timers) and unhandled promise rejections. They do
// not blank the app by themselves, but silently swallowing them hides the
// exact failures that precede "it just went blank" reports — log them through
// the same console path everything else uses (captured by e2e pageerror /
// main stderr), and hand them to main for an error report.
export function installGlobalErrorReporters(target: Window = window): void {
  target.addEventListener("error", (event) => {
    console.error("[desktop] uncaught renderer error:", event.error ?? event.message);
    reportRendererError("uncaught", event.error);
  });
  target.addEventListener("unhandledrejection", (event) => {
    console.error("[desktop] unhandled promise rejection:", event.reason);
    reportRendererError("rejection", event.reason);
  });
}
