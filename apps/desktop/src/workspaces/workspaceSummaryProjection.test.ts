import { describe, expect, it } from "vitest";
import type { RegistryEntry } from "./registryStore";
import { workspaceSummariesFrom, workspaceSummaryFor } from "./workspaceSummaryProjection";

const entry = (extra: Record<string, unknown> = {}): RegistryEntry =>
  ({
    workspaceId: "ws-1",
    rootPath: "/home/sam/dohc/ws",
    kind: "personal",
    mode: "local-first",
    ...extra,
  }) as unknown as RegistryEntry;

const goodSelector = { paths: ["docs"], versionId: null, access: "view" };
// A grant written before the level existed.
const staleSelector = { paths: ["docs"], versionId: null };

const shareView = (selector: unknown, genericChatWritable: unknown = false) => ({
  shareId: "share-1",
  recipientUserId: "recipient",
  granterEmail: "sam@dohc.test",
  genericChatWritable,
  grantedSelector: selector,
});

const mount = (id: string, label: string, selector: unknown) => ({
  shareId: id,
  label,
  granterEmail: "sam@dohc.test",
  relayUrl: "http://relay.test",
  grantedSelector: selector,
});

describe("workspace summary projection", () => {
  it("marks a received copy without a recipient pin as damaged", () => {
    const raw = { ...shareView(goodSelector), recipientUserId: undefined };
    expect(workspaceSummaryFor(entry({ shareView: raw })).shareView).toMatchObject({
      damaged: true,
    });
    expect(workspaceSummaryFor(entry({ shareView: raw })).shareView?.access).toBeUndefined();
    expect(
      workspaceSummaryFor(entry({ shareView: raw })).shareView?.recipientUserId,
    ).toBeUndefined();
  });

  // The shell names a joined workspace by what its pin says it is.
  it("marks a membership's view, and only a membership's", () => {
    const whole = { paths: [], versionId: null, access: "comment", wholeWorkspace: true };
    expect(workspaceSummaryFor(entry({ shareView: shareView(whole) })).shareView).toMatchObject({
      membership: true,
      access: "comment",
    });
    expect(
      workspaceSummaryFor(entry({ shareView: shareView(goodSelector) })).shareView?.membership,
    ).toBeUndefined();
    // A damaged pin claims nothing.
    expect(
      workspaceSummaryFor(entry({ shareView: shareView({ ...whole, paths: ["docs"] }) })).shareView,
    ).toMatchObject({ damaged: true });
    expect(
      workspaceSummaryFor(entry({ shareView: shareView({ ...whole, paths: ["docs"] }) })).shareView
        ?.membership,
    ).toBeUndefined();
  });

  // Chats offers posting in a Group only where the write gate takes it.
  it("carries a membership's Group levels, and none to post with from a reach it can't read", () => {
    const whole = { paths: [], versionId: null, access: "comment", wholeWorkspace: true };
    const reach = {
      signature: "s",
      visibilitySignature: "v",
      rootLevel: "comment",
      folders: [],
      groupDefault: "comment",
      groups: [{ channelWireId: "wire-team", level: "view" }],
    };
    const levels = (stored: Record<string, unknown>) =>
      workspaceSummaryFor(entry({ shareView: { ...shareView(whole), ...stored } })).shareView
        ?.groupLevels;
    expect(levels({ reach })).toEqual({
      groupDefault: "comment",
      groups: [{ channelWireId: "wire-team", level: "view" }],
    });
    // Before the relay lists a reach, Chats gives every Group the member level.
    expect(levels({})).toBeUndefined();
    // A copy that waits to send shows View, but its Groups keep the pinned level.
    expect(
      workspaceSummaryFor(
        entry({
          shareView: { ...shareView({ ...whole, access: "edit" }), editingNotReady: true },
        }),
      ).shareView,
    ).toMatchObject({ access: "view", groupLevels: { groupDefault: "edit", groups: [] } });
    expect(levels({ reach: { ...reach, groupDefault: "owner" } })).toEqual({
      groupDefault: "view",
      groups: [],
    });
  });

  it("projects canSendChanges and per-folder fileLevels from stored membership reach", () => {
    const whole = { paths: [], versionId: null, access: "view", wholeWorkspace: true };
    const reach = {
      signature: "s",
      visibilitySignature: "v",
      rootLevel: "view",
      folders: [{ path: "shared", level: "edit" }],
      groupDefault: "view",
      groups: [],
    };
    const folderEdit = workspaceSummaryFor(
      entry({ shareView: { ...shareView(whole), reach } }),
    ).shareView;
    expect(folderEdit).toMatchObject({
      access: "view",
      canSendChanges: true,
      fileLevels: { rootLevel: "view", folders: [{ path: "shared", level: "edit" }] },
    });
    // Ended, rebuilding, or editing-not-ready views cannot send changes.
    expect(
      workspaceSummaryFor(entry({ shareView: { ...shareView(whole), reach, ended: true } }))
        .shareView?.canSendChanges,
    ).toBe(false);
    expect(
      workspaceSummaryFor(
        entry({
          shareView: { ...shareView(whole), reach, rebuild: { rebuildId: "r-1" } },
        }),
      ).shareView?.canSendChanges,
    ).toBe(false);
    expect(
      workspaceSummaryFor(
        entry({
          shareView: { ...shareView(whole), reach, editingNotReady: true },
        }),
      ).shareView,
    ).toMatchObject({
      canSendChanges: false,
      fileLevels: { rootLevel: "view", folders: [{ path: "shared", level: "view" }] },
    });
  });

  it("carries the level from the pinned grant", () => {
    const summary = workspaceSummaryFor(
      entry({
        shareView: shareView({ ...goodSelector, access: "comment" }),
        shareMounts: [mount("m-1", "alex", { ...goodSelector, access: "edit" })],
      }),
    );
    expect(summary.shareView?.access).toBe("comment");
    expect(summary.shareMounts?.[0]?.access).toBe("edit");
  });

  // One unreadable share record must not throw out of the whole projection.
  // A single stale grant would answer "you have no workspaces", which is
  // false and has no way back from the UI.
  it("keeps every other workspace when one stored share record is unreadable", () => {
    const summaries = workspaceSummariesFrom([
      entry({ workspaceId: "ws-healthy" }),
      entry({ workspaceId: "ws-stale", shareView: shareView(staleSelector) }),
      entry({ workspaceId: "ws-also-healthy" }),
    ]);
    expect(
      summaries.map((summary) => summary.workspaceId),
      "one unreadable share record must not empty the workspace list",
    ).toEqual(["ws-healthy", "ws-stale", "ws-also-healthy"]);
  });

  // The share-view marker is restrictive: it is what makes the shell treat
  // the workspace as someone else's. Dropping it would present a share view
  // as an ordinary writable workspace — damage failing open, which is the one
  // direction this PR must never fail in.
  it("keeps the share-view marker when its grant is unreadable, and marks it damaged", () => {
    const summary = workspaceSummaryFor(entry({ shareView: shareView(staleSelector) }));
    expect(summary.workspaceId).toBe("ws-1");
    expect(
      summary.shareView,
      "dropping the marker presents a share view as an ordinary workspace",
    ).toBeDefined();
    expect(summary.shareView?.damaged).toBe(true);
    expect(summary.shareView?.shareId).toBe("share-1");
    // The level is dropped, never guessed. A level nobody granted must not
    // appear, and `damaged` is not a claim about WHY.
    expect(summary.shareView?.access).toBeUndefined();
    expect(summary.shareView?.ended).toBeUndefined();
  });

  // PRESENCE decides the restriction, not readability. A share-view field
  // that lost its value is a share view that lost its value — reading it as
  // "ordinary workspace" is the presentation failing OPEN.
  it("keeps a present-but-unreadable share view restricted", () => {
    for (const raw of [null, "nonsense", 7, [], true]) {
      const summary = workspaceSummaryFor(entry({ shareView: raw }));
      expect(
        summary.shareView?.damaged,
        `shareView ${JSON.stringify(raw)} must not present as an ordinary workspace`,
      ).toBe(true);
      expect(summary.shareView?.shareId).toBeUndefined();
      expect(summary.shareView?.granterEmail).toBeNull();
      expect(summary.shareView?.access).toBeUndefined();
    }
  });

  // The pinned grant is read back through the same function the refresh path
  // uses. A selector the pull permanently refuses must read as damaged here
  // too, or the shell presents (and retries) a share that can never load.
  it("marks every selector the pull would refuse as damaged", () => {
    const refusedByThePull = [
      { paths: [], versionId: null, access: "view" }, // selects nothing
      { paths: ["docs"], versionId: "", access: "view" }, // unissuable version
      { paths: ["docs"], versionId: " v1 ", access: "view" }, // padded version
      { paths: "docs", versionId: null, access: "view" }, // paths not an array
      { paths: ["docs", 7], versionId: null, access: "view" }, // non-string path
      { versionId: null, access: "view" }, // no paths at all
    ];
    for (const selector of refusedByThePull) {
      const summary = workspaceSummaryFor(entry({ shareView: shareView(selector) }));
      expect(
        summary.shareView?.damaged,
        `${JSON.stringify(selector)} loads here but is refused by the pull`,
      ).toBe(true);
    }
  });

  // Same completeness rule as the share view, same verdict as the pull: a
  // selector the pull refuses shows no level here. The row still stays, so
  // the mount stays removable.
  it("marks a mount whose pinned grant the pull would refuse", () => {
    const summary = workspaceSummaryFor(
      entry({
        shareMounts: [
          mount("m-good", "alex", goodSelector),
          mount("m-empty", "sam", { paths: [], versionId: null, access: "view" }),
          mount("m-badversion", "kim", {
            paths: ["docs"],
            versionId: " v1 ",
            access: "view",
          }),
        ],
      }),
    );
    expect(summary.shareMounts?.map((m) => m.shareId)).toEqual([
      "m-good",
      "m-empty",
      "m-badversion",
    ]);
    expect(summary.shareMounts?.filter((m) => m.damaged).map((m) => m.shareId)).toEqual([
      "m-empty",
      "m-badversion",
    ]);
    expect(summary.shareMounts?.[0]?.access).toBe("view");
  });

  // Damage to the WORKSPACE is not share-sized and must not be swallowed:
  // the refusal screen exists for exactly this, and silently hiding a
  // workspace would be an unrecoverable answer to a fault worth reporting.
  it("still throws when the workspace itself is unreadable", () => {
    expect(() => workspaceSummaryFor(entry({ workspaceId: "", shareView: undefined }))).toThrow();
  });
});
