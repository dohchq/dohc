// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorErrorBoundary } from "./EditorErrorBoundary";

function BrokenEditor(): never {
  throw new Error("broken editor");
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("EditorErrorBoundary", () => {
  it("contains an editor failure and can retry without blanking the workspace", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { rerender } = render(
      <EditorErrorBoundary resetKey="notes/test.md">
        <BrokenEditor />
      </EditorErrorBoundary>,
    );
    expect(screen.getByTestId("editor-crash-recovery")).toBeTruthy();
    rerender(<EditorErrorBoundary resetKey="notes/test.md">Editor ready</EditorErrorBoundary>);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Editor ready")).toBeTruthy();
  });
});
