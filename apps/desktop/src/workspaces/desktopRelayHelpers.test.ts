import { describe, expect, it, vi } from "vitest";
import { fetchSharedChannelInfo } from "./sharedChannelInfo";
import { ShareSelectorInvalidError, fetchShareViewInfo } from "./shareViewInfo";

function relay(fetch: typeof globalThis.fetch) {
  return {
    baseUrl: "https://relay.test/",
    token: "relay-token",
    fetch,
  };
}

describe("desktop relay helpers", () => {
  // The fetched selector becomes the grant every later pull is enforced
  // against, so an unreadable one is refused instead of softened. Every
  // permissive reading lands on the widest grant — empty paths with no
  // version is "the whole tracked workspace" to the engine — so a relay that
  // merely omits or corrupts the field would disarm the containment.
  it("refuses a share whose selector it cannot read, instead of widening the grant", async () => {
    const valid = {
      shareId: "share-a",
      genericChatWritable: true,
      access: "view",
      selector: { paths: ["docs"], versionId: null },
    };
    const { selector, ...withoutSelector } = valid;
    const { access: _access, ...withoutAccess } = valid;
    const { genericChatWritable: _writable, ...withoutWritable } = valid;
    await expect(
      fetchShareViewInfo({
        relay: relay(vi.fn<typeof globalThis.fetch>(async () => Response.json(valid))),
        shareId: valid.shareId,
      }),
    ).resolves.toMatchObject({ selector });
    const unreadable = [
      withoutSelector,
      ...[
        null,
        "docs",
        { versionId: "v1" },
        { paths: ["docs", 7], versionId: null },
        { paths: [""], versionId: null },
        { paths: ["docs"], versionId: "" },
        { paths: [], versionId: null },
      ].map((selector) => ({ ...valid, selector })),
      withoutAccess,
      // A retired nested level cannot substitute for the required top-level access.
      { ...withoutAccess, selector: { ...selector, access: "edit" } },
      ...["View", " view", "read-only", null].map((access) => ({ ...valid, access })),
      withoutWritable,
      { ...valid, genericChatWritable: "yes" },
    ];
    for (const body of unreadable) {
      await expect(
        fetchShareViewInfo({
          relay: relay(vi.fn<typeof globalThis.fetch>(async () => Response.json(body))),
          shareId: "share-a",
        }),
        `unreadable share ${JSON.stringify(body)}`,
      ).rejects.toBeInstanceOf(ShareSelectorInvalidError);
    }
  });

  it("reads a group grant as its folder half, at the access the group states", async () => {
    const body = (access: string) =>
      Response.json({
        shareId: "share-group",
        granterUserId: "user-a",
        granterEmail: "owner@example.com",
        genericChatWritable: true,
        selector: { kind: "group", channelWireId: "wire-g", paths: ["team"], versionId: null },
        access,
        createdAtMs: 84,
      });
    await expect(
      fetchShareViewInfo({
        relay: relay(vi.fn<typeof globalThis.fetch>(async () => body("read-write"))),
        shareId: "share-group",
      }),
    ).resolves.toMatchObject({ selector: { paths: ["team"], versionId: null, access: "edit" } });
    await expect(
      fetchShareViewInfo({
        relay: relay(vi.fn<typeof globalThis.fetch>(async () => body("read-only"))),
        shareId: "share-group",
      }),
    ).resolves.toMatchObject({ selector: { paths: ["team"], versionId: null, access: "view" } });
    // A file access word on a group is not a group the relay issued.
    await expect(
      fetchShareViewInfo({
        relay: relay(vi.fn<typeof globalThis.fetch>(async () => body("edit"))),
        shareId: "share-group",
      }),
    ).rejects.toThrow();
    await expect(
      fetchSharedChannelInfo({
        relay: relay(vi.fn<typeof globalThis.fetch>(async () => body("read-write"))),
        shareId: "share-group",
      }),
    ).resolves.toMatchObject({ channelWireId: "wire-g", access: "read-write", kind: "group" });
  });

  it("reads a membership as the whole workspace, with the workspace name", async () => {
    const body = (
      selector: unknown,
      access = "comment",
      workspaceId: unknown = "owner-workspace",
    ) =>
      Response.json({
        shareId: "share-member",
        workspaceId,
        granterUserId: "owner",
        granterEmail: null,
        sharerName: "Ana",
        subjectName: "Community",
        genericChatWritable: false,
        selector,
        access,
        createdAtMs: 7,
      });
    const read = (selector: unknown, access?: string, workspaceId?: unknown) =>
      fetchShareViewInfo({
        relay: relay(
          vi.fn<typeof globalThis.fetch>(async () => body(selector, access, workspaceId)),
        ),
        shareId: "share-member",
      });
    await expect(read({ kind: "workspace", role: "member" })).resolves.toMatchObject({
      subjectName: "Community",
      sharerName: "Ana",
      selector: { paths: [], versionId: null, access: "comment", wholeWorkspace: true },
    });
    await expect(read({ kind: "workspace", role: "admin" }, "edit")).resolves.toMatchObject({
      selector: { paths: [], versionId: null, access: "edit", wholeWorkspace: true },
    });
    // A role or level the relay could not have issued is not a membership.
    for (const [selector, access] of [
      [{ kind: "workspace" }, "comment"],
      [{ kind: "workspace", role: "owner" }, "comment"],
      [{ kind: "workspace", role: "member" }, "read-write"],
      [{ kind: "workspace", role: "member", paths: ["docs"] }, "comment"],
    ] as const) {
      await expect(read(selector, access)).rejects.toBeInstanceOf(ShareSelectorInvalidError);
    }
    // Members is reached by the workspace's id, so a membership needs one.
    for (const workspaceId of [null, "", 7]) {
      await expect(
        read({ kind: "workspace", role: "member" }, "comment", workspaceId),
      ).rejects.toBeInstanceOf(ShareSelectorInvalidError);
    }
  });
});
