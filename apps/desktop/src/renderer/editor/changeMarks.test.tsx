// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge, EngineMomentRecord } from "../../ipc/bridgeContract";
import type { AboutNotices } from "../workbench/About";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ChangeMarkPopover, type ChangeMarkPopoverState } from "./ChangeMarkPopover";
import { makeChangeMarksPlugin, setChangeMarks, type ChangeMarkOpenRequest } from "./changeMarks";
import {
  classifyMomentActor,
  computeBlockChangeMarks,
  resolveLiveBlockPositions,
  selectLatestExternalMoment,
} from "./changeMarksModel";
import {
  resetMarkdownChangeMarksCacheForTests,
  useMarkdownChangeMarks,
} from "./useMarkdownChangeMarks";

function makeMoment(overrides: Partial<EngineMomentRecord> = {}): EngineMomentRecord {
  return {
    id: "m-1",
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: Date.now() - 60_000,
    operation: "write",
    origin: "api",
    momentOrder: 10,
    authors: [{ kind: "agent", agentId: "agent-1", agentName: "Claude" }],
    authorPresentations: [{ group: "agent:1", hue: null, self: true }],
    agentAuthorName: "Claude",
    ...overrides,
  };
}

const editors: Editor[] = [];

afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) editor.destroy();
});

describe("changeMarksModel", () => {
  it("classifies personal agent edits (self: true) as agent and strips blue hue", () => {
    const moment = makeMoment({
      authorPresentations: [{ group: "agent:1", hue: "blue", self: true }],
    });
    const actor = classifyMomentActor(moment);
    expect(actor).toEqual({ actorKind: "agent", authorName: "Claude", hue: null });
  });

  it("classifies automations, named recipients, links, and relay-confirmed collaborators", () => {
    const automation = classifyMomentActor(
      makeMoment({
        authors: [{ kind: "automation", automationId: "a1", depth: 1 }],
        authorPresentations: [{ group: "", hue: null, self: false }],
        agentAuthorName: undefined,
        automationAuthor: { name: "Triage", collection: "Tasks" },
      }),
    );
    expect(automation?.actorKind).toBe("automation");
    expect(automation?.authorName).toBe("Triage in Tasks");

    const collaborator = classifyMomentActor(
      makeMoment({
        authors: [{ kind: "named", userId: "u-2", grantId: "g-1", grantGeneration: 1 }],
        authorPresentations: [{ group: "u-2", hue: "teal", self: false }],
        agentAuthorName: undefined,
        namedAuthor: { userId: "u-2", label: "Alex" },
      }),
    );
    expect(collaborator).toEqual({ actorKind: "collaborator", authorName: "Alex", hue: "teal" });

    const remoteHuman = classifyMomentActor(
      makeMoment({
        authors: [{ kind: "human", humanId: "u-3", humanName: "Sam", relayConfirmed: true }],
        authorPresentations: [{ group: "u-3", hue: "rust", self: false }],
        agentAuthorName: undefined,
        liveAuthorName: "Sam",
      }),
    );
    expect(remoteHuman).toEqual({ actorKind: "collaborator", authorName: "Sam", hue: "rust" });
  });

  it("skips local self edits, restores, protected moments, and received-share human edits", () => {
    expect(
      classifyMomentActor(
        makeMoment({
          authors: [{ kind: "human", humanId: "u-1", humanName: "Ice", relayConfirmed: true }],
          authorPresentations: [{ group: "u-1", hue: "teal", self: true }],
          agentAuthorName: undefined,
        }),
      ),
    ).toBeNull();

    expect(
      classifyMomentActor(
        makeMoment({
          authors: [{ kind: "human", humanId: "u-1", humanName: "Ice", relayConfirmed: true }],
          authorPresentations: [{ group: "u-1", hue: "teal", self: false }],
          agentAuthorName: undefined,
        }),
        { receivedShare: true },
      ),
    ).toBeNull();

    expect(classifyMomentActor(makeMoment({ origin: "restore" }))).toBeNull();
    expect(classifyMomentActor(makeMoment({ protected: true }))).toBeNull();
  });

  it("selects only the newest external moment and stops at self edits or seenUpToMs", () => {
    const now = Date.now();
    const selfMoment = makeMoment({
      id: "m-self",
      recordedAtMs: now,
      authors: [{ kind: "unattributed" }],
      authorPresentations: [{ group: "", hue: null, self: true }],
      agentAuthorName: undefined,
    });
    const agentMoment = makeMoment({ id: "m-agent", recordedAtMs: now - 5_000 });

    expect(selectLatestExternalMoment([selfMoment, agentMoment])).toBeNull();
    expect(selectLatestExternalMoment([agentMoment, selfMoment])?.id).toBe("m-agent");
    expect(selectLatestExternalMoment([agentMoment], { seenUpToMs: now - 1_000 })).toBeNull();
  });

  it("computes modified and added block marks and skips pure file creations and deletions", () => {
    const moment = makeMoment();
    const before = "# Roadmap\n\nShip Phase 1.\n\nKeep typing fast.";
    const after = "# Roadmap\n\nShip Phase 2 inline marks.\n\nKeep typing fast.\n\nAdded summary.";
    const marks = computeBlockChangeMarks("notes/plan.md", before, after, moment);

    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({
      afterIndex: 1,
      kind: "modified",
      beforeText: "Ship Phase 1.",
      afterText: "Ship Phase 2 inline marks.",
    });
    expect(marks[1]).toMatchObject({
      afterIndex: 3,
      kind: "added",
      beforeText: "",
      afterText: "Added summary.",
    });

    // Pure creation: skipped.
    expect(computeBlockChangeMarks("notes/plan.md", null, after, moment)).toEqual([]);
    // Pure deletion: skipped rather than mis-marking an unchanged neighbor.
    expect(
      computeBlockChangeMarks(
        "notes/plan.md",
        "Keep one.\n\nRemove two.\n\nKeep three.",
        "Keep one.\n\nKeep three.",
        moment,
      ),
    ).toEqual([]);
  });

  it("matches live ProseMirror blocks by exact index+text or unique text, dropping ambiguous duplicates", () => {
    const moment = makeMoment();
    const before = "Alpha\n\nOld beta\n\nGamma";
    const after = "Alpha\n\nNew beta\n\nGamma";
    const marks = computeBlockChangeMarks("notes/plan.md", before, after, moment);

    // User inserted a new paragraph at the top locally, shifting indices by +1.
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit],
      content: "<p>Local top</p><p>Alpha</p><p>New beta</p><p>Gamma</p>",
    });
    editors.push(editor);

    const resolved = resolveLiveBlockPositions(editor.state.doc, marks);
    expect(resolved).toHaveLength(1);
    expect(editor.state.doc.nodeAt(resolved[0]!.pos)?.textContent).toBe("New beta");

    // Drifted document with duplicate identical target blocks: ambiguous -> dropped safely.
    const duplicateEditor = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit],
      content: "<p>Local top</p><p>Alpha</p><p>New beta</p><p>New beta</p>",
    });
    editors.push(duplicateEditor);
    expect(resolveLiveBlockPositions(duplicateEditor.state.doc, marks)).toEqual([]);

    // Multi-item bullet list matches live ProseMirror bulletList reliably.
    const listMarks = computeBlockChangeMarks(
      "notes/plan.md",
      "- One\n- Two",
      "- One\n- Two\n- Three",
      moment,
    );
    const listEditor = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit],
      content: "<ul><li><p>One</p></li><li><p>Two</p></li><li><p>Three</p></li></ul>",
    });
    editors.push(listEditor);
    expect(resolveLiveBlockPositions(listEditor.state.doc, listMarks)).toHaveLength(1);
  });
});

describe("makeChangeMarksPlugin and ChangeMarkPopover", () => {
  it("renders margin mark triggers, maps across edits, and opens diff inspection popover", () => {
    const moment = makeMoment();
    const marks = computeBlockChangeMarks(
      "notes/plan.md",
      "Intro\n\nOld line",
      "Intro\n\nUpdated line",
      moment,
    );

    const onOpenRef = { current: vi.fn<(request: ChangeMarkOpenRequest) => void>() };
    const onHoverLeaveRef = { current: vi.fn() };
    const host = document.createElement("div");
    document.body.appendChild(host);

    const editor = new Editor({
      element: host,
      extensions: [
        StarterKit,
        Extension.create({
          name: "changeMarksTestExt",
          addProseMirrorPlugins: () => [
            makeChangeMarksPlugin({
              marks: () => [],
              onOpenRef,
              onHoverLeaveRef,
            }),
          ],
        }),
      ],
      content: "<p>Intro</p><p>Updated line</p>",
    });
    editors.push(editor);

    editor.view.dispatch(setChangeMarks(editor.state, marks));
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="editor-change-mark"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.dataset.changeKind).toBe("modified");
    expect(trigger?.dataset.changeActor).toBe("agent");

    // Local typing maps the decoration without crashing or removing it.
    editor.commands.insertContentAt(1, "Typed ");
    expect(host.querySelector('[data-testid="editor-change-mark"]')).not.toBeNull();

    // Clicking the trigger requests popover open.
    fireEvent.click(trigger!);
    expect(onOpenRef.current).toHaveBeenCalledWith(
      expect.objectContaining({ mark: marks[0], mode: "click" }),
    );

    // Popover shows author, diff lines, View full diff, and Dismiss marks.
    const onOpenMomentDiff = vi.fn();
    const onDismissMarks = vi.fn();
    const onClose = vi.fn();
    const popoverState: ChangeMarkPopoverState = {
      mark: marks[0]!,
      trigger: trigger!,
      mode: "click",
    };

    render(
      <ChangeMarkPopover
        state={popoverState}
        onClose={onClose}
        onOpenMomentDiff={onOpenMomentDiff}
        onDismissMarks={onDismissMarks}
      />,
    );

    expect(screen.getByTestId("editor-change-mark-popover")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("Edited")).toBeTruthy();

    fireEvent.click(screen.getByTestId("editor-change-mark-open-diff"));
    expect(onOpenMomentDiff).toHaveBeenCalledWith("m-1", "notes/plan.md");

    fireEvent.click(screen.getByTestId("editor-change-mark-dismiss"));
    expect(onDismissMarks).toHaveBeenCalledTimes(1);

    host.remove();
  });

  it("re-resolves marks when an initially empty collaborative doc hydrates later", () => {
    const moment = makeMoment();
    const marks = computeBlockChangeMarks(
      "notes/plan.md",
      "Intro\n\nOld line",
      "Intro\n\nHydrated line",
      moment,
    );
    const onOpenRef = { current: vi.fn<(request: ChangeMarkOpenRequest) => void>() };
    const onHoverLeaveRef = { current: vi.fn() };
    const host = document.createElement("div");
    document.body.appendChild(host);

    const editor = new Editor({
      element: host,
      extensions: [
        StarterKit,
        Extension.create({
          name: "changeMarksHydrateTestExt",
          addProseMirrorPlugins: () => [
            makeChangeMarksPlugin({ marks: () => [], onOpenRef, onHoverLeaveRef }),
          ],
        }),
      ],
      content: "",
    });
    editors.push(editor);

    // Dispatch marks BEFORE BodySequence hydrates content.
    editor.view.dispatch(setChangeMarks(editor.state, marks));
    expect(host.querySelector('[data-testid="editor-change-mark"]')).toBeNull();

    // Content arrives later -> decorations appear automatically.
    editor.commands.setContent("<p>Intro</p><p>Hydrated line</p>");
    expect(host.querySelector('[data-testid="editor-change-mark"]')).not.toBeNull();
    host.remove();
  });
});

describe("useMarkdownChangeMarks error routing", () => {
  it("reports history read failures to Notices with retry and clears on recovery", async () => {
    resetMarkdownChangeMarksCacheForTests();
    const listEngineMoments = vi
      .fn<DohcDesktopBridge["listEngineMoments"]>()
      .mockRejectedValueOnce(new Error("engine offline"))
      .mockResolvedValueOnce({
        moments: [],
        startCursor: {
          format: 1,
          engineUuid: "e-1",
          workspaceId: "ws-1",
          versionId: "main",
          operationId: null,
          objectId: "obj-1",
          pathPrefix: null,
          textFence: 0,
          protectedFence: 0,
          markerFence: 0,
          text: null,
          protected: null,
          marker: null,
        },
        nextCursor: null,
        versionMarkers: [],
        latestMomentOrder: -1,
        activeVersionId: "main",
      });
    const prevBridge = window.dohcDesktop;
    window.dohcDesktop = { listEngineMoments } as unknown as DohcDesktopBridge;
    const report = vi.fn<AboutNotices["report"]>();
    const clear = vi.fn<AboutNotices["clear"]>();
    const notices: AboutNotices = { report, clear };

    function Harness() {
      useMarkdownChangeMarks({
        workspaceId: "ws-1",
        path: "notes/plan.md",
        engineObjectId: "obj-1",
        enabled: true,
        notices,
      });
      return null;
    }

    try {
      render(
        <WorkspaceSessionProvider workspaceId="ws-1">
          <Harness />
        </WorkspaceSessionProvider>,
      );
      await waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      const reported = report.mock.calls[0]![0];
      expect(reported.identity).toBe("markdown-change-marks:notes/plan.md");
      expect(reported.retry).toBeTypeOf("function");

      reported.retry?.();
      await waitFor(() =>
        expect(clear).toHaveBeenCalledWith("markdown-change-marks:notes/plan.md"),
      );
      expect(listEngineMoments).toHaveBeenCalledTimes(2);
    } finally {
      window.dohcDesktop = prevBridge;
    }
  });
});
