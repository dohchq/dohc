// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";
import { PreloadableFallback, preloadableLazy } from "./preloadableLazy";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function View(props: { name: string }) {
  return <p data-testid="view">{props.name}</p>;
}

describe("preloadableLazy", () => {
  it("loads a view nobody preloaded without Suspense and reveals it as soon as the promise settles", async () => {
    let resolve!: (component: typeof View) => void;
    const pending = new Promise<typeof View>((done) => {
      resolve = done;
    });
    const Lazy = preloadableLazy(() => pending);

    render(
      <PreloadableFallback fallback={<p data-testid="loading" />}>
        <Lazy name="notes" />
      </PreloadableFallback>,
    );
    expect(screen.getByTestId("loading")).toBeTruthy();

    await act(async () => {
      resolve(View);
      await pending;
    });
    expect(screen.queryByTestId("loading")).toBeNull();
    expect(screen.getByTestId("view").textContent).toBe("notes");
  });

  it("surfaces load failures to an ErrorBoundary and retries on remount", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let attempts = 0;
    const Lazy = preloadableLazy(() =>
      ++attempts === 1 ? Promise.reject(new Error("chunk failed")) : Promise.resolve(View),
    );

    render(
      <ErrorBoundary scope="lazy-test">
        <Lazy name="notes" />
      </ErrorBoundary>,
    );

    expect(await screen.findByTestId("error-boundary-lazy-test")).toBeTruthy();
    await userEvent.click(screen.getByTestId("error-boundary-lazy-test-retry"));
    expect((await screen.findByTestId("view")).textContent).toBe("notes");
    expect(attempts).toBe(2);
  });
});
