import { describe, expect, it } from "vitest";
import { chatFileFolder, ownedChatFileLinkScope, refuseChatFileLinks } from "./chatFileLinkScope";
import type { RosterListing } from "./rosterListing";

const group = { kind: "channel" };
const roster = (
  grants: Array<{ status: string; fileScope?: string; selector: Record<string, unknown> }>,
  links: Array<{ ended: boolean; grant: Record<string, unknown> }> = [],
) => ({ grants, links, formerGrants: [], endedGrants: [] }) as unknown as RosterListing;
const groupGrant = (channelWireId: string, paths: string[], fileScope = "served") => ({
  status: "active",
  fileScope,
  selector: { kind: "group", channelWireId, paths },
});

describe("ownedChatFileLinkScope", () => {
  it("links any file in an agent's chat, a Group no one shares, or with no roster, and none in a DM", () => {
    expect(ownedChatFileLinkScope(roster([]), { kind: "agent" }, "w")).toEqual({ kind: "any" });
    expect(ownedChatFileLinkScope(roster([]), group, "w")).toEqual({ kind: "any" });
    expect(ownedChatFileLinkScope(null, group, "w")).toEqual({ kind: "any" });
    expect(ownedChatFileLinkScope(roster([]), { kind: "dm" }, "w")).toEqual({ kind: "none" });
  });

  it("links only what every active share and open link of the Group covers", () => {
    const scope = ownedChatFileLinkScope(
      roster(
        [
          groupGrant("w", ["trip"]),
          groupGrant("other", ["private"]),
          { ...groupGrant("w", ["gone"]), status: "ended" },
        ],
        [{ ended: false, grant: { selector: { kind: "chat", channelWireId: "w" } } }],
      ),
      group,
      "w",
    );
    expect(scope).toEqual({ kind: "shared", shares: [["trip"], []] });
    expect(() => refuseChatFileLinks(scope, ["@[trip/a.png]"])).toThrow(/doesn't include/u);
  });

  it("refuses a link outside a Group's shared folder and takes one inside it", () => {
    const scope = ownedChatFileLinkScope(roster([groupGrant("w", ["trip"])]), group, "w");
    expect(() => refuseChatFileLinks(scope, ["Look @[trip/a.png]"])).not.toThrow();
    expect(() => refuseChatFileLinks(scope, ["@[private/b.pdf]"])).toThrow(
      "This Group's share doesn't include private/b.pdf. Remove the link or share the file first.",
    );
    expect(() => refuseChatFileLinks({ kind: "none" }, ["@[a.png]"])).toThrow(
      "Files can't be linked in a direct message.",
    );
  });
});

describe("chatFileFolder", () => {
  it("adds files to the chat's folder, or the workspace's root, only where its rule covers it", () => {
    expect(chatFileFolder({ kind: "any" }, "trip")).toBe("trip");
    expect(chatFileFolder({ kind: "any" }, null)).toBe("");
    expect(chatFileFolder({ kind: "none" }, "trip")).toBeNull();
    expect(chatFileFolder({ kind: "shared", shares: [["trip"]] }, "trip")).toBe("trip");
    expect(chatFileFolder({ kind: "shared", shares: [["trip"], []] }, "trip")).toBeNull();
  });
});
