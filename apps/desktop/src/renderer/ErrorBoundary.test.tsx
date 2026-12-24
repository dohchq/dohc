// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary, installGlobalErrorReporters } from "./ErrorBoundary";
import { resetGuardedExits } from "./RecoveryCloseGuard";

function Bomb({ when = true }: { when?: boolean }) {
  if (when) throw new Error("kaboom in a view");
  return <div data-testid="bomb-recovered" />;
}

beforeEach(() => {
  // React logs caught boundary errors loudly; keep test output readable while
  // still asserting our own reporter ran.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  resetGuardedExits();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ErrorBoundary (scoped)", () => {
  it("contains a render crash to an inline card and logs it", () => {
    render(
      <div>
        <div data-testid="sibling">still here</div>
        <ErrorBoundary scope="editor">
          <Bomb />
        </ErrorBoundary>
      </div>,
    );
    expect(screen.getByTestId("error-boundary-editor")).toBeTruthy();
    expect(screen.getByText("kaboom in a view")).toBeTruthy();
    expect(screen.getByTestId("sibling")).toBeTruthy();
    expect(
      vi
        .mocked(console.error)
        .mock.calls.some((call) => String(call[0]).includes('contained by the "editor" boundary')),
    ).toBe(true);
  });

  it("offers a reload for a view whose file didn't load, as trying it again can't work", () => {
    const reloadRenderer = vi.fn(async () => undefined);
    vi.stubGlobal("dohcDesktop", { reloadRenderer });
    const Unloaded = () => {
      throw new TypeError("Failed to fetch dynamically imported module: file:///app/View.js");
    };
    render(
      <ErrorBoundary scope="widget">
        <Unloaded />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "It didn’t load. Reload dohc to try again.",
    );
    expect(screen.queryByText(/file:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload dohc" }));
    expect(reloadRenderer).toHaveBeenCalledOnce();
  });
});

describe("installGlobalErrorReporters", () => {
  it("logs uncaught errors and unhandled rejections", () => {
    // Not window: a listener there outlives the test, and vitest reports an
    // uncaught error only while no other listener handles it.
    const target = new EventTarget();
    installGlobalErrorReporters(target as unknown as Window);
    target.dispatchEvent(new ErrorEvent("error", { message: "loose error" }));
    const rejection = new Event("unhandledrejection") as Event & {
      reason?: unknown;
    };
    rejection.reason = new Error("loose rejection");
    target.dispatchEvent(rejection);
    const logged = vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
    expect(logged.some((entry) => entry.includes("uncaught renderer error"))).toBe(true);
    expect(logged.some((entry) => entry.includes("unhandled promise rejection"))).toBe(true);
  });
});
