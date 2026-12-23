import { describe, expect, it } from "vitest";
import type { RegistryEntry } from "./registryStore";
import { workspaceSummaryFor } from "./workspaceSummaryProjection";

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

  // A pin to any version id is a saved version, as the relay reads it for comments.
  it("marks a share of one saved version, and only one", () => {
    for (const versionId of ["v1", "main"]) {
      expect(
        workspaceSummaryFor(entry({ shareView: shareView({ ...goodSelector, versionId }) }))
          .shareView,
      ).toMatchObject({ savedVersion: true, access: "view" });
      expect(
        workspaceSummaryFor(
          entry({ shareView: shareView({ paths: [], versionId, access: "view" }) }),
        ).shareView?.savedVersion,
      ).toBe(true);
    }
    const whole = { paths: [], versionId: null, access: "view", wholeWorkspace: true };
    // An unreadable pin claims nothing.
    for (const selector of [goodSelector, whole, { ...goodSelector, versionId: "" }])
      expect(
        workspaceSummaryFor(entry({ shareView: shareView(selector) })).shareView?.savedVersion,
      ).toBeUndefined();
    // A readable version pin on a marker damaged otherwise still takes comments away.
    const lostIdentity = {
      ...shareView({ ...goodSelector, versionId: "v1" }),
      recipientUserId: undefined,
    };
    expect(workspaceSummaryFor(entry({ shareView: lostIdentity })).shareView).toMatchObject({
      damaged: true,
      savedVersion: true,
    });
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

  it("says a person can offer apps only on a canvas shared with them by name at Edit", () => {
    const canvas = "canvas-00000000-0000-4000-8000-000000000001";
    const named = (extra: Record<string, unknown> = {}, access = "edit") =>
      workspaceSummaryFor(
        entry({
          shareView: {
            ...shareView({ paths: [canvas], versionId: null, access }),
            fromLink: false,
            ...extra,
          },
        }),
      ).shareView?.canOfferApps;
    expect(named()).toBe(true);
    expect(named({}, "comment")).toBeUndefined();
    expect(named({ fromLink: true })).toBeUndefined();
    expect(named({ ended: true })).toBeUndefined();
    expect(named({ rebuild: { rebuildId: "r-1" } })).toBeUndefined();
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
});
