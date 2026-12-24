// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LossyNoteNotice } from "./fileInspectorUi";

afterEach(cleanup);

describe("LossyNoteNotice Edit anyway", () => {
  const text = "# Readme\n";
  const hash = createHash("sha256").update(text).digest("hex");
  // History's answer for the note, as listFileChats and its latest moment give it.
  function history(answer: "kept" | "untracked" | "error") {
    const calls = {
      readExternalOpen: vi.fn(async () => ({ readOnlyCopy: false })),
      listFileChats: vi.fn(async () => {
        if (answer === "error") throw new Error("History is unavailable");
        return { fileObjectId: answer === "untracked" ? null : "object-1", threads: [] };
      }),
      listEngineMoments: vi.fn(async () => ({ moments: [{ id: "moment-1" }] })),
      readEngineMoment: vi.fn(async () => ({ moment: { afterText: text } })),
    };
    const all: Record<string | symbol, unknown> = calls;
    vi.stubGlobal(
      "dohcDesktop",
      new Proxy(all, { get: (target, key) => target[key] ?? (() => undefined) }),
    );
    return calls;
  }
  function notice(held = false) {
    const edit = vi.fn();
    const told = vi.fn();
    render(
      <LossyNoteNotice
        workspaceId="ws-1"
        path="a.md"
        contentHash={hash}
        held={held}
        onEditAnyway={edit}
        onNotice={told}
      />,
    );
    fireEvent.click(screen.getByTestId("lossy-note-edit-anyway"));
    return { edit, told };
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["untracked", "History does not track this file, so dohc cannot restore the original."],
    ["error", null],
  ] as const)("warns first when History answers %s", async (answer, line) => {
    const calls = history(answer);
    const { edit, told } = notice();
    const dialog = await screen.findByRole("dialog", { name: "Edit this note anyway?" });
    if (line) expect(dialog.textContent).toContain(line);
    else expect(dialog.textContent).not.toContain("History");
    expect(calls.listFileChats).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(told).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("lossy-note-edit-anyway-confirm"));
    expect(edit).toHaveBeenCalledOnce();
  });

  it("warns first about a held change even when History keeps the original", async () => {
    history("kept");
    const { edit } = notice(true);
    const dialog = screen.getByRole("dialog", { name: "Edit this note anyway?" });
    await waitFor(() => expect(dialog.textContent).toContain("History keeps the original."));
    expect(edit).not.toHaveBeenCalled();
  });
});
