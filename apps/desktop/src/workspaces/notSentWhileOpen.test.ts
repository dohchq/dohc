import { describe, expect, it } from "vitest";
import type { ListedGrant, RosterListing } from "@dohc/automation-executor/roster-listing";
import { sharedByListing } from "./notSentWhileOpen";

describe("whether a listing shares a note", () => {
  const grant = {
    granterUserId: "owner",
    granterEmail: null,
    subjectName: null,
    sharerName: null,
    shareId: "share",
    grantId: "grant",
    generation: 1,
    status: "active",
    recipientUserId: null,
    recipientEmail: "friend@example.com",
  } as const;
  const granted = (entry: ListedGrant): RosterListing => ({
    grants: [entry],
    links: [],
    formerGrants: [],
    endedGrants: [],
  });
  const named = (
    selector: { paths: string[]; versionId: string | null },
    status: "active" | "revoked" = "active",
  ): RosterListing => granted({ ...grant, status, selector, access: "view" });

  it("counts a person's canvas share for the lists it still includes", () => {
    const canvas = granted({
      ...grant,
      selector: { paths: ["canvas-1"], versionId: null, collections: ["Tasks", "Contacts"] },
      endedCollections: ["Contacts"],
      access: "view",
    });
    expect(sharedByListing(canvas, "Tasks/new.md")).toBe(true);
    expect(sharedByListing(canvas, "Contacts/new.md")).toBe(false);
    expect(sharedByListing(canvas, "Tasks/Done/new.md")).toBe(false);
  });

  it("does not count a person's revoked share, their share of a version, or a Group's files", () => {
    expect(
      sharedByListing(named({ paths: ["notes"], versionId: null }, "revoked"), "notes/a.md"),
    ).toBe(false);
    expect(sharedByListing(named({ paths: ["notes"], versionId: "v1" }), "notes/a.md")).toBe(false);
    const group = granted({
      ...grant,
      selector: { kind: "group", channelWireId: "channel", paths: ["notes"], versionId: null },
      access: "read-write",
      fileScope: "served",
    });
    expect(sharedByListing(group, "notes/a.md")).toBe(false);
  });
});
