import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ListedGrant } from "@dohc/automation-executor/roster-listing";
import type { ChatChannel } from "@dohc/workspace-contracts/engine";
import {
  AGENT_CHANNEL_WIRE_ID,
  GENERAL_CHANNEL_WIRE_ID,
} from "@dohc/security-contract/chat-wire-ids";
import { describe, expect, it } from "vitest";
import {
  assertPrivateRoom,
  CanvasBuildRefusal,
  canvasTitleOffer,
  createCanvasBuildCheck,
  offersCanvasTitle,
  roomChannel,
  roomOf,
  roomRunInstructions,
  type CanvasBuildHost,
  type RoomWorkspace,
} from "./room";
import { createTestScratch } from "./testTemp";

const ID = "311cc01e-efad-4dd1-8f21-78ed4ec9492f";
const FOLDER = "canvas-" + ID;
const WIRE = "channel_wire_shop";
const HOME = { workspaceId: "home", rootPath: "C:/home" };

const roster = (grants: ListedGrant[] = []) => ({
  version: 1 as const,
  listedAtMs: 1,
  grants,
  links: [],
  formerGrants: [],
  endedGrants: [],
});
const grant = (selector: ListedGrant["selector"]): ListedGrant =>
  ({
    granterUserId: "user-1",
    granterEmail: null,
    subjectName: null,
    sharerName: null,
    shareId: "share",
    grantId: "grant",
    generation: 1,
    status: "active",
    recipientUserId: "user-2",
    recipientEmail: null,
    selector,
    access: "read-write",
    fileScope: "served",
  }) as ListedGrant;
const remote = { serverUrl: "https://relay.test", ownerUserId: "owner" };

describe("which thread is a Room", () => {
  const group: Pick<ChatChannel, "id" | "kind" | "type" | "folderPath"> = {
    id: "channel",
    kind: "channel",
    type: "chat",
    folderPath: FOLDER,
  };
  const at = (
    lane: "chat" | "posts" | undefined,
    channel: Partial<typeof group> | null,
    wireId: string | null = WIRE,
  ) =>
    roomOf(roomChannel({ thread: { lane }, channel: channel && { ...group, ...channel } }), wireId);

  it("is the chat lane of a Workspace Group of type chat in a canvas folder", () => {
    expect(at("chat", {})).toEqual({ wireId: WIRE, folder: FOLDER });
    expect(roomChannel({ thread: { lane: "chat" }, channel: group })).toEqual({
      channelId: "channel",
      folder: FOLDER,
    });
  });

  it.each([
    ["the posts lane", at("posts", {})],
    ["a thread with no lane", at(undefined, {})],
    ["no channel", at("chat", null)],
    ["a posts Group", at("chat", { type: "posts" })],
    ["a Direct message", at("chat", { kind: "dm" })],
    ["a folder that is not a canvas", at("chat", { folderPath: "Trip" })],
    ["a Group with no folder", at("chat", { folderPath: undefined })],
    ["General", at("chat", {}, GENERAL_CHANNEL_WIRE_ID)],
    ["an agent chat", at("chat", {}, AGENT_CHANNEL_WIRE_ID + ":nova")],
    ["an unknown wire id", at("chat", {}, null)],
  ])("is not %s", (_, room) => {
    expect(room).toBeNull();
  });
});

describe("whether a Room is private", () => {
  it.each<[string, RoomWorkspace]>([
    ["a local home", {}],
    ["a synced home no one else reads", { remote, shareRoster: roster() }],
    ["a paused home no one else reads", { pausedRemote: remote, shareRoster: roster() }],
  ])("lets a local agent be asked in %s", (_, workspace) => {
    expect(() => assertPrivateRoom(workspace, WIRE)).not.toThrow();
  });

  it.each<[string, RoomWorkspace | null]>([
    ["no home", null],
    ["a received share", { shareView: {} as RoomWorkspace["shareView"] }],
    ["a synced home whose readers are unknown", { remote }],
    [
      "a home whose roster could not be read",
      {
        shareRoster: {
          version: 1,
          listedAtMs: 1,
          grants: null,
          problem: { kind: "unusable-listing" },
        },
      },
    ],
    [
      "a home shared whole",
      { shareRoster: roster([grant({ kind: "workspace", versionId: null } as never)]) },
    ],
    [
      "a home whose Room is shared",
      {
        shareRoster: roster([
          grant({ kind: "group", channelWireId: WIRE, paths: [FOLDER], versionId: null }),
        ]),
      },
    ],
  ])("refuses %s", (_, workspace) => {
    expect(() => assertPrivateRoom(workspace, WIRE)).toThrow(
      "You can only ask a local agent in a private room.",
    );
  });
});

describe("whether an agent may build on the canvas", () => {
  function host(overrides: Partial<CanvasBuildHost> = {}) {
    const state = {
      home: {} as RoomWorkspace | null,
      version: "main" as string | null,
      trusted: true,
      lookups: [] as string[],
    };
    const check = createCanvasBuildCheck({
      home: () => state.home,
      activeVersionId: async () => {
        state.lookups.push("version");
        return state.version;
      },
      assertTrusted: async () => {
        state.lookups.push("trust");
        if (!state.trusted) throw new Error("restricted");
        return () => {
          if (!state.trusted) throw new Error("restricted");
        };
      },
      ...overrides,
    });
    return {
      state,
      check: (trusted?: () => void) => check(HOME, WIRE, trusted),
    };
  }

  it("allows a trusted local home on Main with a private Room", async () => {
    const { check } = host();
    await expect(check().then((still) => still())).resolves.toBeUndefined();
  });

  it.each([
    ["a synced home", { remote, shareRoster: roster() }],
    ["a paused synced home", { pausedRemote: remote, shareRoster: roster() }],
  ])("refuses %s even when its Room is private, before a run's lookups", async (_, home) => {
    const { state, check } = host();
    state.home = home;
    expect(() => assertPrivateRoom(home, WIRE)).not.toThrow();
    await expect(check(() => {})).rejects.toThrow(
      new CanvasBuildRefusal("Choose a private local home."),
    );
    expect(state.lookups).toEqual([]);
    const still = await check();
    expect(state.lookups).toEqual(["version", "trust"]);
    expect(still).toThrow(new CanvasBuildRefusal("Choose a private local home."));
    state.version = "branch";
    await expect(check()).rejects.toThrow("Open the owning home on Main and ask again.");
  });

  it("uses a trust check the caller already holds instead of looking again", async () => {
    const { state, check } = host();
    let trusted = true;
    const still = await check(() => {
      if (!trusted) throw new Error("no longer trusted");
    });
    expect(state.lookups).toEqual(["version"]);
    still();
    trusted = false;
    expect(still).toThrow("no longer trusted");
  });

  it("refuses a home on a branch, and one whose engine isn't running", async () => {
    const { state, check } = host();
    for (const version of ["branch", null]) {
      state.version = version;
      await expect(check()).rejects.toThrow(
        new CanvasBuildRefusal("Open the owning home on Main and ask again."),
      );
    }
  });

  it("passes on the engine's own error", async () => {
    const failure = new Error("engine stopped");
    const { check } = host({
      activeVersionId: async () => {
        throw failure;
      },
    });
    await expect(check()).rejects.toBe(failure);
  });

  it("refuses a home in Restricted Mode", async () => {
    const { state, check } = host();
    state.trusted = false;
    await expect(check()).rejects.toThrow("restricted");
  });

  it("checks trust, the home and privacy again at the moment of the build", async () => {
    const { state, check } = host();
    const revoked = await check();
    state.trusted = false;
    expect(revoked).toThrow("restricted");
    state.trusted = true;
    const synced = await check();
    state.home = { remote, shareRoster: roster() };
    expect(synced).toThrow("Choose a private local home.");
    state.home = {};
    const shared = await check();
    state.home = {
      shareRoster: roster([
        grant({ kind: "group", channelWireId: WIRE, paths: [FOLDER], versionId: null }),
      ]),
    };
    expect(shared).toThrow("You can only ask a local agent in a private room.");
  });
});

describe("what a Room run is told", () => {
  it("names the MCP tools to a tool profile's run and the CLI to a person's command", () => {
    const mcp = roomRunInstructions("mcp", false);
    expect(mcp).toContain("dohc_read_canvas");
    expect(mcp).toContain("dohc_edit_drawing");
    expect(mcp).toContain("dohc_place_widget");
    expect(mcp).not.toContain("dohc canvas place");
    const cli = roomRunInstructions("argument", false);
    expect(cli).toContain("dohc canvas place <reference>");
    expect(cli).not.toContain("dohc_place_widget");
    for (const told of [mcp, cli]) {
      expect(told).toContain("You are working in a private canvas Room.");
      expect(told).toContain("Never edit canvas.dohc.json directly.");
      expect(told).not.toContain("project name");
    }
  });

  it("asks for a canvas name only when the run may give one", () => {
    expect(roomRunInstructions("mcp", true)).toContain("project name in `canvasTitle`");
    expect(roomRunInstructions("argument", true)).toContain(
      'project name in `--canvas-title "<name>"`',
    );
  });

  it("lets a run take its canvas name once, from its own thread", () => {
    const offer = canvasTitleOffer("run-1", "thread-1");
    expect(offer.take("run-2", "thread-1")).toBe(false);
    expect(offer.take("run-1", "another")).toBe(false);
    expect(offer.take("run-1", "thread-1")).toBe(true);
    expect(offer.take("run-1", "thread-1")).toBe(false);
  });

  describe("whether a run may name its canvas", () => {
    async function canvas(layout: Record<string, unknown> = {}) {
      const rootPath = await createTestScratch("dohc-room-");
      await mkdir(join(rootPath, FOLDER));
      await writeFile(
        join(rootPath, FOLDER, "canvas.dohc.json"),
        JSON.stringify({
          version: 1,
          id: ID,
          title: "Canvas",
          autoTitle: "available",
          channelName: "Canvas " + ID.slice(0, 12),
          roomId: WIRE,
          cards: [],
          ...layout,
        }),
      );
      return { workspaceId: "home", rootPath };
    }
    const runs = (counts: { dispatches?: number; otherRuns?: boolean } = {}) => ({
      recentDispatchCount: async () => counts.dispatches ?? 1,
      latestRunForThread: async (_: string, threadId: string) =>
        counts.otherRuns && threadId === "other" ? ({ runId: "earlier" } as never) : null,
    });
    const threads = {
      listChannelThreads: async () =>
        [{ thread: { id: "thread-1" } }, { thread: { id: "other" } }] as never,
    };
    const offers = (
      home: { workspaceId: string; rootPath: string },
      dispatch = runs(),
      wireId = WIRE,
    ) =>
      offersCanvasTitle(home, "thread-1", "channel", { wireId, folder: FOLDER }, threads, dispatch);

    it("offers a name on the Room's first run while the canvas keeps its starting title", async () => {
      expect(await offers(await canvas())).toBe(true);
    });

    it("offers none once the canvas has a name or another Room", async () => {
      expect(await offers(await canvas({ title: "Shop" }))).toBe(false);
      expect(await offers(await canvas({ autoTitle: "generated" }))).toBe(false);
      expect(await offers(await canvas(), runs(), "channel_wire_fair")).toBe(false);
    });

    it("offers none after an earlier run in this or another thread of the Room", async () => {
      const home = await canvas();
      expect(await offers(home, runs({ dispatches: 2 }))).toBe(false);
      expect(await offers(home, runs({ otherRuns: true }))).toBe(false);
    });
  });
});
