// @vitest-environment jsdom
// A conflict side can be up to 10 MiB. Unguarded, the conflict surface would
// paint a whole side per `<pre>`, seed a whole side into a controlled
// textarea, and do both for every open conflict at once, two panes each.
// These pin all three bounds on the surface itself.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceVersionConflict } from "../../ipc/bridgeContract";

// The exact UTF-8 byte count is the one expensive thing this surface does to a
// whole side. Spy on it, so a test can see it being spent on cards the user
// cannot see — a render-count assertion cannot, and every bound test here
// passed while twenty collapsed 10 MiB cards cost 750 ms on mount.
const utf8ByteLengthSpy = vi.hoisted(() => vi.fn());
const exceedsUtf8BytesSpy = vi.hoisted(() => vi.fn());
vi.mock("../../workspaces/workspaceTextLimits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/workspaceTextLimits")>();
  utf8ByteLengthSpy.mockImplementation(actual.utf8ByteLength);
  exceedsUtf8BytesSpy.mockImplementation(actual.exceedsUtf8Bytes);
  return {
    ...actual,
    utf8ByteLength: utf8ByteLengthSpy,
    exceedsUtf8Bytes: exceedsUtf8BytesSpy,
  };
});

const { CONFLICT_COMBINED_EDIT_MAX_BYTES, CONFLICT_PREVIEW_MAX_CHARS } =
  await import("./conflictPane");
const { ConflictReviewDialog } = await import("./ConflictReviewDialog");
const { WorkspaceSessionProvider } = await import("../workspace/workspaceSession");

// 250,000 lines of 41 characters: over 10 MiB, the top of the range a
// conflict side can list.
//
// Built once per marker and shared by every fixture that needs one. Strings
// are immutable, so two conflicts holding the same body are indistinguishable
// from two holding equal copies — and the twenty-card test below wanted forty
// of these, which is 435 MiB of heap before the first render and a plausible
// way to OOM a CI worker.
function hugeBody(marker: string): string {
  const line = marker.repeat(40);
  const out: string[] = [];
  for (let index = 0; index < 250_000; index += 1) out.push(line);
  return out.join("\n") + "\n";
}

const HUGE_INCOMING = hugeBody("b");

function conflict(overrides: Partial<WorkspaceVersionConflict> = {}): WorkspaceVersionConflict {
  return {
    conflictId: "c-1",
    path: "notes.md",
    sourceVersionId: "v-1",
    targetVersionId: "main",
    origin: "merge",
    contentKind: "text",
    currentText: "main side\n",
    incomingText: "feature side\n",
    baseText: null,
    waitingVersion: null,
    ...overrides,
  };
}

const bridgeMock = {
  listWorkspaceVersionConflicts: vi.fn(),
  listWorkspaceVersions: vi.fn(),
  resolveWorkspaceVersionConflict: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};

beforeEach(() => {
  utf8ByteLengthSpy.mockClear();
  exceedsUtf8BytesSpy.mockClear();
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.onWorkspaceActivity.mockReturnValue(() => {});
  bridgeMock.listWorkspaceVersions.mockResolvedValue({
    versions: [
      { id: "main", name: "Main", kind: "main", createdAtMs: 0, canMergeIntoMain: false },
      { id: "v-1", name: "Feature", kind: "named", createdAtMs: 1, canMergeIntoMain: true },
    ],
    activeVersionId: "v-1",
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openReview(conflicts: WorkspaceVersionConflict[]) {
  bridgeMock.listWorkspaceVersionConflicts.mockResolvedValue({
    conflicts,
    nextAfterConflictId: null,
  });
  render(
    <WorkspaceSessionProvider workspaceId="ws-1">
      <ConflictReviewDialog
        beginLineageOperation={async () => () => {}}
        workspaceId="ws-1"
        onWorkspaceStateChanged={() => {}}
        onClose={() => {}}
      />
    </WorkspaceSessionProvider>,
  );
  await screen.findAllByTestId("version-conflict");
}

describe("a conflict side pane", () => {
  it("paints one window of a 10 MiB side and says what it held back", async () => {
    const incoming = HUGE_INCOMING;
    await openReview([conflict({ currentText: "main side\n", incomingText: incoming })]);

    const panes = screen.getAllByTestId("version-conflict-side-text");
    expect(panes).toHaveLength(2);
    const painted = panes[1].textContent ?? "";
    expect(painted.length).toBeLessThanOrEqual(CONFLICT_PREVIEW_MAX_CHARS);
    expect(painted.length).toBeGreaterThan(0);
    expect(panes[0].textContent).toBe("main side\n");

    const hidden = screen.getByTestId("version-conflict-side-hidden");
    expect(hidden.textContent).toContain("more characters hidden");
    expect(hidden.textContent).toContain(
      (incoming.length - painted.length).toLocaleString("en-US"),
    );
  });
});

describe("combine by hand", () => {
  it("keeps an over-cap paste out of the box, and names the size that was tried", async () => {
    await openReview([conflict()]);
    fireEvent.click(screen.getByTestId("version-conflict-combine"));
    const input = screen.getByTestId("version-conflict-combined-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "my own draft\n" } });

    // A 10 MiB paste. Stored first and checked afterwards, this both counted
    // every byte on the next render and handed the whole string to a
    // controlled textarea — the stall this surface exists to prevent.
    const paste = "x".repeat(10 * 1024 * 1024);
    fireEvent.change(input, { target: { value: paste } });

    const box = screen.getByTestId("version-conflict-combined-input") as HTMLTextAreaElement;
    expect(box.value).toBe("my own draft\n");
    expect(box.value.length).toBeLessThanOrEqual(CONFLICT_COMBINED_EDIT_MAX_BYTES);
    // The whole sentence, not just its numbers. The reason matters: the limit
    // is what this box will edit, not what the engine will apply, and a
    // `toContain` on the digits cannot tell the two apart.
    expect(screen.getByTestId("version-conflict-combined-too-large").textContent).toBe(
      `That change makes the combined copy ${paste.length.toLocaleString(
        "en-US",
      )} bytes, which exceeds the ` +
        `${CONFLICT_COMBINED_EDIT_MAX_BYTES.toLocaleString("en-US")}-byte limit for combining by hand. ` +
        `Add less text.`,
    );

    fireEvent.change(box, { target: { value: "combined\n" } });
    expect(
      (screen.getByTestId("version-conflict-combined-input") as HTMLTextAreaElement).value,
    ).toBe("combined\n");
    expect(screen.queryByTestId("version-conflict-combined-too-large")).toBeNull();
  });

  it("accepts a change exactly at the cap and refuses one byte more", async () => {
    await openReview([conflict()]);
    fireEvent.click(screen.getByTestId("version-conflict-combine"));
    const input = screen.getByTestId("version-conflict-combined-input");

    const atCap = "x".repeat(CONFLICT_COMBINED_EDIT_MAX_BYTES);
    fireEvent.change(input, { target: { value: atCap } });
    expect((input as HTMLTextAreaElement).value).toHaveLength(CONFLICT_COMBINED_EDIT_MAX_BYTES);
    expect(screen.queryByTestId("version-conflict-combined-too-large")).toBeNull();

    fireEvent.change(input, { target: { value: `${atCap}x` } });
    expect((input as HTMLTextAreaElement).value).toHaveLength(CONFLICT_COMBINED_EDIT_MAX_BYTES);
    expect(screen.getByTestId("version-conflict-combined-too-large").textContent).toContain(
      (CONFLICT_COMBINED_EDIT_MAX_BYTES + 1).toLocaleString("en-US"),
    );
  });
});

describe("a list of open conflicts", () => {
  const many = Array.from({ length: 40 }, (_, index) =>
    conflict({ conflictId: `c-${index}`, path: `file-${index}.md` }),
  );

  it("shows a failure even when the card was collapsed while it ran", async () => {
    await openReview(many);
    const cards = screen.getAllByTestId("version-conflict");
    let reject: (error: Error) => void = () => {};
    bridgeMock.resolveWorkspaceVersionConflict.mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      }),
    );

    fireEvent.click(within(cards[0]).getByTestId("version-conflict-keep-current"));
    expect(within(cards[0]).getByTestId("version-conflict-busy")).not.toBeNull();

    fireEvent.click(within(cards[4]).getByTestId("version-conflict-toggle"));
    expect(within(cards[0]).queryAllByTestId("version-conflict-side-text")).toHaveLength(0);
    expect(within(cards[0]).getByTestId("version-conflict-busy")).not.toBeNull();

    reject(new Error("Could not reach the engine."));
    const failure = await within(cards[0]).findByTestId("version-conflict-error");
    expect(failure.textContent).toContain("Could not reach the engine.");
    expect(within(cards[0]).queryByTestId("version-conflict-busy")).toBeNull();
  });

  it("opens the next conflict once the open one is resolved", async () => {
    await openReview(many);
    bridgeMock.resolveWorkspaceVersionConflict.mockResolvedValue({
      conflicts: many.slice(1),
      nextAfterConflictId: null,
    });
    fireEvent.click(screen.getByTestId("version-conflict-keep-current"));
    await screen.findByText("file-1");
    const cards = screen.getAllByTestId("version-conflict");
    expect(cards).toHaveLength(39);
    expect(
      within(cards[0]).getByTestId("version-conflict-toggle").getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getAllByTestId("version-conflict-side-text")).toHaveLength(2);
  });
});
