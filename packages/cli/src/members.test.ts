import { describe, expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { CLI_PROTOCOL_VERSION, cliRequestSchema, parseCliResult } from "./protocol";

const view = {
  workspaceId: "ws-1",
  workspaceName: "Community",
  viewer: { memberId: "owner", role: "owner" },
  memberLevel: "comment",
  inviteLink: { enabled: true, url: "https://share.test/join#token" },
  groupRules: [{ channelWireId: "wire-news", level: "view" }],
  folderRules: [],
  people: [
    {
      memberId: "owner",
      role: "owner",
      state: "active",
      name: "Ice",
      paletteSlot: 0,
      email: "ice@test",
      invitedAtMs: null,
      joinedAtMs: 1,
      removedAtMs: null,
    },
    {
      memberId: "m-ana",
      role: "admin",
      state: "active",
      name: "Ana",
      paletteSlot: 0,
      email: "ana@test",
      invitedAtMs: 1,
      joinedAtMs: 2,
      removedAtMs: null,
    },
    {
      memberId: "m-bo",
      role: "member",
      state: "invited",
      name: null,
      paletteSlot: 0,
      email: "bo@test",
      invitedAtMs: 3,
      joinedAtMs: null,
      removedAtMs: null,
    },
    {
      memberId: "m-cy",
      role: "member",
      state: "removed",
      name: "Cy",
      paletteSlot: 0,
      email: "cy@test",
      invitedAtMs: 1,
      joinedAtMs: 2,
      removedAtMs: 4,
    },
  ],
};

describe("dohc members", () => {
  it("sends repeated folder person levels by path and prints the saved rule", async () => {
    const people = [
      { email: "bo@test", level: "comment" },
      { email: "cy@test", level: "edit" },
    ];
    const folder = "Research/Notes";
    const request = vi.fn(async () => ({
      status: "ready",
      view: {
        ...view,
        folderRules: [
          {
            ruleId: `fr_${"1".repeat(32)}`,
            revision: 1,
            members: null,
            people,
            folders: [{ path: folder, state: "covered" }],
          },
        ],
      },
    }));
    const result = await executeCli({
      argv: [
        "members",
        "folder",
        folder,
        "--members",
        "none",
        "--person",
        "bo@test=comment",
        "--person",
        "cy@test=edit",
      ],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "members",
        args: {
          cwd: expect.any(String),
          actor: "human",
          request: { action: "folder", change: { folder, members: null, people } },
        },
      }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Research/Notes · covered\n  Members: none\n  bo@test: comment\n  cy@test: edit",
    );
  });

  it("sends the request with no workspace, and prints people, invites, and removed accounts by name, with their ids last", async () => {
    const request = vi.fn(async () => ({ status: "ready", view }));
    const result = await executeCli({
      argv: ["members", "list"],
      cwd: "/workspace",
      env: {},
      request,
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        verb: "members",
        args: { cwd: expect.any(String), actor: "human", request: { action: "list" } },
      }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      [
        "Community: members can comment.",
        "Invite link: https://share.test/join#token",
        "",
        "Ice · Owner · ice@test",
        "Ana · Admin · ana@test · m-ana",
        "",
        "Invites (each joins when they sign in with that address)",
        "bo@test · Invited · m-bo",
        "",
        "Removed (dohc members let-back-in <id>)",
        "Cy · Removed · cy@test · m-cy",
        "",
      ].join("\n"),
    );
  });

  it("refuses a caller-supplied workspace or leave at socket parsing", () => {
    const base = { protocolVersion: CLI_PROTOCOL_VERSION, token: "a".repeat(64), verb: "members" };
    expect(
      cliRequestSchema.safeParse({
        ...base,
        args: { cwd: "/w", actor: "human", request: { action: "list" } },
      }).success,
    ).toBe(true);
    expect(
      cliRequestSchema.safeParse({
        ...base,
        args: { cwd: "/w", actor: "human", workspaceId: "ws-2", request: { action: "list" } },
      }).success,
    ).toBe(false);
    expect(
      cliRequestSchema.safeParse({
        ...base,
        args: { cwd: "/w", actor: "human", request: { action: "list", workspaceId: "ws-2" } },
      }).success,
    ).toBe(false);
    expect(
      cliRequestSchema.safeParse({
        ...base,
        args: { cwd: "/w", actor: "human", request: { action: "leave" } },
      }).success,
    ).toBe(false);
  });

  const owner = view.people[0]!;
  const sam = {
    memberId: "m1",
    role: "member",
    state: "active",
    name: "Sam",
    paletteSlot: 0,
    email: null,
    invitedAtMs: 2,
    joinedAtMs: 3,
    removedAtMs: null,
  };
  const memberView = {
    workspaceId: "w1",
    workspaceName: "Community",
    viewer: { memberId: "m1", role: "member" },
    memberLevel: "comment",
    inviteLink: null,
    groupRules: null,
    folderRules: null,
  };
  const ready = (value: unknown) => () =>
    parseCliResult("members", { status: "ready", view: value });

  it("refuses a member's view that carries emails, invites, or the invite link", () => {
    expect(ready({ ...memberView, people: [owner] })).toThrow();
    expect(ready({ ...memberView, people: [{ ...sam, state: "invited" }] })).toThrow();
    expect(
      ready({ ...memberView, inviteLink: { enabled: false, url: null }, people: [] }),
    ).toThrow();
  });

  it("refuses a manager's view without the invite link or Group rules, and a member's with them", () => {
    expect(ready({ ...view, inviteLink: null })).toThrow();
    expect(ready({ ...view, groupRules: null })).toThrow();
    expect(ready({ ...memberView, groupRules: [], people: [sam] })).toThrow();
    expect(ready({ ...view, folderRules: null })).toThrow();
    expect(ready({ ...memberView, people: [], folderRules: [] })).toThrow();
    expect(
      ready({
        ...memberView,
        people: [{ ...owner, email: null }, sam],
        brokenMarkers: [{ path: "secret", reason: "unreadable-marker" }],
      }),
    ).toThrow();
  });
});
