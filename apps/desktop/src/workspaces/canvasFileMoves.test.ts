import { existsSync } from "node:fs";
import { mkdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";
import { canvasFolder } from "@dohc/workspace-contracts/canvas";
import type { WorkReferenceView } from "@dohc/workspace-contracts/links";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasFile } from "../ipc/canvasFileMoveOperations";
import { deferred } from "../testing/deferred";
import { createCanvasFileMoves } from "./canvasFileMoves";
import { createShareChangeGate } from "./shareChangeGate";
import { createTestScratch } from "./testTemp";
import { withExclusiveWorkspaceOperation } from "./workspaceAssets";
import { createWorkspaceFileMutationOwner } from "./workspaceFileMutationOwner";

const CANVAS = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const folder = canvasFolder(CANVAS);
const MENU = "m".repeat(43);
const BUDGET = "b".repeat(43);
const menu: CanvasFile = { reference: MENU, path: "Trips/Menu.md" };
const menuBack: CanvasFile = {
  reference: MENU,
  path: `${folder}/Menu.md`,
  backTo: "Trips/Menu.md",
};

type Selector =
  | { paths: string[]; versionId: string | null; collections?: string[] }
  | { kind: "workspace"; role: "member" };
const person = {
  granterUserId: "owner",
  granterEmail: null,
  subjectName: null,
  sharerName: null,
  generation: 1,
  status: "active" as const,
  recipientUserId: "ben",
  recipientEmail: "ben@dohc.test",
  access: "view" as const,
};
/** The shares the server lists: each to a named person, or to whoever holds a link. */
function shares(...selectors: Selector[]): RosterListing {
  return {
    grants: selectors.map((selector, n) => ({
      ...person,
      shareId: `s${n}`,
      grantId: `g${n}`,
      selector,
      ...("kind" in selector && {
        memberReach: { role: "member", level: "view", rules: [], groups: [] },
      }),
    })),
    links: [],
    formerGrants: [],
    endedGrants: [],
    canvasListFolders: [],
  } as unknown as RosterListing;
}
const on = (...paths: string[]) => shares({ paths, versionId: null });

async function home(at = "Trips/Menu.md") {
  const rootPath = await createTestScratch("canvas-file-moves");
  const write = async (path: string, text = path) => {
    await mkdir(dirname(join(rootPath, path)), { recursive: true });
    await writeFile(join(rootPath, path), text);
  };
  const layout = (...references: string[]) =>
    write(
      `${folder}/canvas.dohc.json`,
      JSON.stringify({
        version: 1,
        id: CANVAS,
        title: "Print fair",
        channelName: "print-fair",
        roomId: null,
        cards: references.map((reference, n) => ({
          id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
          reference,
          z: n,
          bounds: { x: 0, y: 0, width: 320, height: 240 },
        })),
      }),
    );
  await layout(MENU, BUDGET);
  await mkdir(join(rootPath, "Trips"), { recursive: true });
  await write(at, "Soup at noon.");
  const workspace = { workspaceId: "home", rootPath };
  // What the engine says each widget's reference names now.
  const names = new Map([[MENU, at]]);
  const world = {
    version: "main" as string | null,
    listing: shares() as RosterListing | null,
    unsaved: false,
  };
  const gate = createShareChangeGate(async (_input, init) => {
    world.listing = on(JSON.parse(String(init?.body)).path as string);
    return new Response("{}");
  });
  const asked: { save: boolean; path: string }[] = [];
  const sharesNow = vi.fn(async () => world.listing);
  const draftsSaved = vi.fn(async (ask: { save: boolean; path: string }) => {
    asked.push(ask);
    return !world.unsaved;
  });
  const owner = createWorkspaceFileMutationOwner<object, typeof workspace>({
    historyFor: () => ({}) as never,
    assertTrustedSender: () => undefined,
    withRendererWorkspaceOperation: async (_event, _id, work) =>
      work({
        authorityId: Symbol("attachment"),
        workspace,
        signal: new AbortController().signal,
        capture: {
          changePathsAs: async (_paths: unknown, _change: unknown, run: (e: null) => unknown) =>
            run(null),
          beginFileRename: async () => async () => undefined,
        } as never,
        yDocSessions: {} as never,
        assertCurrent: () => undefined,
      }),
    shareViewFiles: {} as never,
    trashItem: async () => undefined,
    localPerson: async () => ({ kind: "human", humanId: "owner" }),
    notifyRenderer: () => undefined,
    shareViewEdited: () => undefined,
    logError: () => undefined,
  });
  const moves = createCanvasFileMoves<object, typeof workspace>({
    describe: async (_workspace, references) =>
      references.map((reference): WorkReferenceView => {
        const path = names.get(reference);
        return path === undefined
          ? { reference, kind: null, label: "", open: null }
          : { reference, kind: "file", label: path, open: { to: "file", path } };
      }),
    openVersion: async () => world.version,
    sharesNow,
    holdShares: gate.hold,
    draftsSaved,
    movePath: owner.movePath,
  });
  const move = (
    file: CanvasFile = { reference: MENU, path: at },
    moveId = "m1",
    people: string[] = [],
  ) => moves.move({}, { workspaceId: "home", canvasId: CANVAS, moveId, file, people });
  const checked = async (file: CanvasFile = { reference: MENU, path: at }) => {
    const { stays, people } = await moves.check(workspace, { canvasId: CANVAS, files: [file] });
    return { stays: stays[0], people: people[0] };
  };
  const check = async (file?: CanvasFile) => (await checked(file)).stays;
  /** The button and the click give the same reason, and nothing moved. */
  const stays = async (why: string, file: CanvasFile = { reference: MENU, path: at }) => {
    expect.soft(await check(file)).toBe(why);
    expect.soft(await move(file)).toEqual({ stays: why });
  };
  const has = (path: string) => existsSync(join(rootPath, path));
  const read = (path: string) => readFile(join(rootPath, path), "utf8");
  return {
    rootPath,
    write,
    layout,
    names,
    world,
    gate,
    asked,
    sharesNow,
    draftsSaved,
    moves,
    move,
    check,
    checked,
    stays,
    has,
    read,
  };
}

describe("a file the owner moves into a canvas before sharing it", () => {
  it("moves in, and back out again, while nobody else can open either place", async () => {
    const h = await home();
    expect(await h.check()).toBeNull();
    expect(await h.move()).toEqual({ path: `${folder}/Menu.md` });
    expect(await h.read(`${folder}/Menu.md`)).toBe("Soup at noon.");
    h.names.set(MENU, `${folder}/Menu.md`);
    expect(await h.check(menuBack)).toBeNull();
    expect(await h.move(menuBack)).toEqual({ path: "Trips/Menu.md" });
    expect(h.has(`${folder}/Menu.md`)).toBe(false);
  });

  describe("who can open it", () => {
    it.each([
      ["the canvas and where the file is", [folder, "Trips"], "shared"],
      ["the file where it is", ["Trips/Menu.md"], "shared"],
      ["the folder it is in", ["Trips"], "shared"],
      // A share is kept by path and outlives its file, so nothing is there to ask about.
      ["the empty path it lands on", [`${folder}/Menu.md`], "shared-there"],
    ])("stays when someone can open %s", async (_what, paths, why) => {
      const h = await home();
      h.world.listing = on(...paths);
      await h.stays(why);
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it("stays when a workspace member or a link holder can open it, or a list there is shared", async () => {
      const h = await home();
      h.world.listing = shares({ kind: "workspace", role: "member" });
      await h.stays("canvas-group");
      const link = on(`${folder}/Menu.md`) as Extract<RosterListing, { links: unknown[] }>;
      h.world.listing = {
        ...shares(),
        links: [
          {
            grant: { ...link.grants[0]!, recipientUserId: null, recipientEmail: null },
            ended: false,
            automationsGeneration: null,
          },
        ],
      } as unknown as RosterListing;
      await h.stays("shared-there");
      h.world.listing = shares({ paths: ["Elsewhere"], versionId: null, collections: ["Trips"] });
      await h.stays("shared");
    });

    describe("on a canvas people already have", () => {
      const ana = { recipientUserId: "ana", recipientEmail: "ana@dohc.test" };
      /** Ana and Ben have the canvas, each by their own share, and Ben twice. */
      function given(...more: Selector[]): RosterListing {
        const canvas = { paths: [folder], versionId: null };
        const listing = shares(canvas, canvas, canvas, ...more);
        const grants = listing.grants!.map((grant, n) => (n === 0 ? { ...grant, ...ana } : grant));
        return { ...listing, grants } as RosterListing;
      }
      const both = ["account:ana", "account:ben"];
      const named = [
        { id: "account:ana", name: "ana@dohc.test" },
        { id: "account:ben", name: "ben@dohc.test" },
      ];

      it("names them, moves the file once the click names them too, and takes it back", async () => {
        const h = await home();
        h.world.listing = given();
        expect(await h.checked()).toEqual({ stays: null, people: named });
        expect(await h.move(menu, "m1", both.toReversed())).toEqual({ path: `${folder}/Menu.md` });
        h.names.set(MENU, `${folder}/Menu.md`);
        expect(await h.checked(menuBack)).toEqual({ stays: null, people: named });
        expect(await h.move(menuBack, "m2", both)).toEqual({ path: "Trips/Menu.md" });
      });

      it.each([
        ["nobody", []],
        ["one of them", ["account:ben"]],
        ["someone who left", [...both, "account:cara"]],
        ["another account with an address that is there", ["account:ana-2", "account:ben"]],
      ])("stays when the dialog named %s", async (_what, people) => {
        const h = await home();
        h.world.listing = given();
        expect(await h.move(menu, "m1", people)).toEqual({ stays: "people-changed" });
        expect(h.has("Trips/Menu.md")).toBe(true);
      });

      it("stays when someone gets the canvas between the dialog and the click", async () => {
        const h = await home();
        expect(await h.checked()).toEqual({ stays: null, people: [] });
        h.world.listing = given();
        expect(await h.move()).toEqual({ stays: "people-changed" });
      });

      it("names two people who show one address, each as their own", async () => {
        const h = await home();
        const listing = given();
        const [first, ...rest] = listing.grants!;
        const invited = { ...first!, grantId: "g9", recipientUserId: null };
        h.world.listing = { ...listing, grants: [first, invited, ...rest] } as never;
        const { people } = await h.checked();
        expect(people!.map(({ name }) => name)).toEqual([
          "ana@dohc.test",
          "ana@dohc.test",
          "ben@dohc.test",
        ]);
        expect(await h.move(menu, "m1", both)).toEqual({ stays: "people-changed" });
        const ids = people!.map(({ id }) => id);
        expect(await h.move(menu, "m2", ids)).toEqual({ path: `${folder}/Menu.md` });
      });

      it("stays while a link or a Group has the canvas, and names who came by a link that ended", async () => {
        const h = await home();
        const listing = given() as Extract<RosterListing, { links: unknown[] }>;
        const [first, ...rest] = listing.grants!;
        const link = { ...first!, grantId: "link", recipientUserId: null, recipientEmail: null };
        const links = [{ grant: link, ended: false, automationsGeneration: null }];
        h.world.listing = { ...listing, links } as unknown as RosterListing;
        await h.stays("canvas-linked");
        const group = { kind: "group", channelWireId: "room", paths: [folder], versionId: null };
        const served = { ...first!, grantId: "g8", selector: group, fileScope: "served" };
        h.world.listing = { ...listing, grants: [served, ...rest] } as never;
        await h.stays("canvas-group");
        // The link ended, and what it opened did not.
        const ended = [{ ...links[0], ended: true }];
        h.world.listing = { ...listing, grants: [first, ...rest], links: ended } as never;
        expect(await h.checked()).toEqual({ stays: null, people: named });
      });

      it("stays when someone without the canvas could open the path it lands on", async () => {
        const h = await home();
        h.world.listing = given({ paths: [`${folder}/Menu.md`], versionId: null });
        await h.stays("shared-there");
        const inside = await home(`${folder}/Menu.md`);
        inside.world.listing = given({ paths: [`${folder}/Menu.md`], versionId: null });
        await inside.stays("shared", menuBack);
      });
    });

    it("ignores a share of a named version, which a move in Main doesn't change", async () => {
      const h = await home();
      h.world.listing = shares({ paths: ["Trips"], versionId: "v1" });
      expect(await h.move()).toEqual({ path: `${folder}/Menu.md` });
    });

    it.each([
      ["the canvas and its old folder", [folder, "Trips"], "shared-there"],
      ["the file in the canvas", [`${folder}/Menu.md`], "shared"],
      ["its old folder", ["Trips"], "shared-there"],
      ["its old, empty path", ["Trips/Menu.md"], "shared-there"],
    ])("doesn't go back when someone can open %s", async (_what, paths, why) => {
      const h = await home(`${folder}/Menu.md`);
      h.world.listing = on(...paths);
      await h.stays(why, menuBack);
      expect(h.has(`${folder}/Menu.md`)).toBe(true);
    });

    it("doesn't go back to the top of the home when that path is shared", async () => {
      const h = await home(`${folder}/Menu.md`);
      h.world.listing = on("Menu.md");
      await h.stays("shared-there", { ...menuBack, backTo: "Menu.md" });
    });

    it("stays when the server gives no answer dohc can use", async () => {
      const h = await home();
      h.world.listing = null;
      await h.stays("unchecked");
      h.world.listing = { ...shares(), grants: [{ shareId: 1 }] } as unknown as RosterListing;
      await h.stays("unchecked");
      h.sharesNow.mockRejectedValue(new Error("offline"));
      await h.stays("unchecked");
      h.world.version = null;
      await h.stays("unchecked");
    });

    it("sees a share that arrives between the dialog and the click", async () => {
      const h = await home();
      expect(await h.check()).toBeNull();
      h.world.listing = on(`${folder}/Menu.md`);
      expect(await h.move()).toEqual({ stays: "shared-there" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it("lists once for the whole dialog, and again for the click", async () => {
      const h = await home();
      await h.write("Trips/Budget.md");
      h.names.set(BUDGET, "Trips/Budget.md");
      const budget = { reference: BUDGET, path: "Trips/Budget.md" };
      expect(
        await h.moves.check(
          { workspaceId: "home", rootPath: h.rootPath },
          {
            canvasId: CANVAS,
            files: [menu, budget],
          },
        ),
      ).toEqual({
        stays: [null, null],
        people: [[], []],
      });
      expect(h.sharesNow).toHaveBeenCalledTimes(1);
      await h.move();
      expect(h.sharesNow).toHaveBeenCalledTimes(2);
    });

    it("makes a share started on this computer meanwhile wait until the file has moved", async () => {
      const h = await home();
      const listed = deferred<RosterListing | null>();
      h.sharesNow.mockImplementationOnce(() => listed.promise);
      const moving = h.move();
      await vi.waitFor(() => expect(h.sharesNow).toHaveBeenCalled());
      let shared = false;
      const sharing = h.gate
        .fetch("https://relay.test/sync/home/shares", {
          method: "POST",
          body: JSON.stringify({ path: folder }),
        })
        .then(() => (shared = h.has(`${folder}/Menu.md`)));
      listed.resolve(shares());
      expect(await moving).toEqual({ path: `${folder}/Menu.md` });
      await sharing;
      expect(shared).toBe(true);
    });
  });

  describe("what it is", () => {
    it("stays when another file has its path now", async () => {
      const h = await home();
      h.names.set(MENU, "Old/Menu.md");
      await h.stays("changed");
      h.names.delete(MENU);
      await h.stays("changed");
      expect(await h.read("Trips/Menu.md")).toBe("Soup at noon.");
    });

    it("stays when it is replaced while the server is asked", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        h.names.delete(MENU);
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "changed" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it("stays when a folder has its path now", async () => {
      const h = await home();
      await rm(join(h.rootPath, "Trips/Menu.md"));
      await h.write("Trips/Menu.md/Private.md");
      await h.stays("changed");
      expect(h.has("Trips/Menu.md/Private.md")).toBe(true);
    });

    it("stays when a folder takes its place while the server is asked", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        await rm(join(h.rootPath, "Trips/Menu.md"));
        await h.write("Trips/Menu.md/Private.md");
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "changed" });
      expect(h.has("Trips/Menu.md/Private.md")).toBe(true);
    });

    it("stays while a named version is open", async () => {
      const h = await home();
      h.world.version = "v1";
      await h.stays("not-main");
    });

    it("stays when the open version changes while the server is asked", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        h.world.version = "v1";
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "not-main" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it.each(["collection.yaml", "Dataset.json", "app.publish.json", "index.html"])(
      "stays once its folder holds %s",
      async (name) => {
        const h = await home();
        await h.write(`Trips/${name}`);
        await h.stays("part-of");
      },
    );

    it.each(["index.html", "app.publish.json"])(
      "leaves an app's %s at the top of the home",
      async (name) => {
        await (await home(name)).stays("part-of");
      },
    );

    it.each([
      ["logo.png", "index.html", "<img src=logo.png>"],
      ["src/view.tsx", "app.publish.json", '{"version":1,"entryPath":"src/App.tsx"}'],
      ["vite.config.ts", "index.html", ""],
    ])(
      "leaves %s with the app at the top of the home that is built from it",
      async (path, name, text) => {
        const h = await home(path);
        await h.write(name, text);
        await h.stays("part-of");
      },
    );

    it("moves what the app at the top of the home isn't built from", async () => {
      const page = await home("Menu.md");
      await page.write("index.html");
      expect(await page.move()).toEqual({ path: `${folder}/Menu.md` });
      // This one lists its files, and the photo isn't among them.
      const photo = await home("Trips/Beach.jpg");
      await photo.write(
        "app.publish.json",
        '{"version":1,"entryPath":"src/App.tsx","inputs":["src/App.tsx"]}',
      );
      expect(await photo.move()).toEqual({ path: `${folder}/Beach.jpg` });
    });

    it.each(["dohc.json", "vite.config.ts"])(
      "stays in an app's folder that only holds %s",
      async (name) => {
        const h = await home("Shop/src/logo.png");
        await h.write(`Shop/${name}`, "{}");
        await h.stays("part-of");
      },
    );

    it("doesn't go back into a folder that became a list", async () => {
      const h = await home(`${folder}/Menu.md`);
      await h.write("Trips/collection.yaml");
      await h.stays("part-of", menuBack);
    });

    it("doesn't make the folder it came from again once that is deleted or a file", async () => {
      const h = await home(`${folder}/Menu.md`);
      h.sharesNow.mockImplementationOnce(async () => {
        await rm(join(h.rootPath, "Trips"), { recursive: true });
        return shares();
      });
      expect(await h.move(menuBack)).toEqual({ stays: "changed" });
      await h.stays("changed", menuBack);
      expect(h.has("Trips")).toBe(false);
      await h.write("Trips", "Now a file.");
      await h.stays("changed", menuBack);
      expect(h.has(`${folder}/Menu.md`)).toBe(true);
    });

    it("leaves another canvas's sketch in any letter case, and moves an ordinary one", async () => {
      const sketch = `${canvasFolder(OTHER)}/drawing-${OTHER}.EXCALIDRAW`;
      await (await home(sketch)).stays("other-sketch");
      const h = await home("Trips/Map.excalidraw");
      expect(await h.move()).toEqual({ path: `${folder}/Map.excalidraw` });
    });

    it("stays when it is another person's, kept out of sharing, or over what syncs", async () => {
      await (await home("shared-with-me/ana/Menu.md")).stays("another-persons");
      const hidden = await home();
      await hidden.write(
        ".dohc/visibility.toml",
        '[[rule]]\npath = "Trips/**"\nvisibility = "hidden"\n',
      );
      await hidden.stays("kept-out");
      const large = await home("Trips/Film.mp4");
      await truncate(join(large.rootPath, "Trips/Film.mp4"), 10 * 1024 * 1024 + 1);
      await large.stays("too-large");
    });

    it.skipIf(process.platform === "linux").each([
      [".dohc/visibility.toml", 'visibility = "hidden"'],
      [".dohc/files.toml", "tracked = false"],
    ])("stays when %s keeps its folder out under another spelling", async (file, line) => {
      const h = await home();
      await h.write(file, `[[rule]]\npath = "trips/**"\n${line}\n`);
      await h.stays("kept-out");
    });

    it("stays when the canvas has a file of that name, and overwrites nothing", async () => {
      const h = await home();
      await h.write(`${folder}/Menu.md`, "The canvas's own.");
      await h.stays("name-taken");
      expect(await h.read(`${folder}/Menu.md`)).toBe("The canvas's own.");
    });

    it("stays when folder rules differ where it lands", async () => {
      const h = await home();
      await h.write("Trips/.dohc-access");
      await h.stays("rules");
    });
  });

  describe("its unsaved text", () => {
    it("is saved before the move waits for its turn", async () => {
      const h = await home();
      await h.move();
      const [first, ...later] = h.asked;
      expect(first).toMatchObject({ save: true, path: "Trips/Menu.md" });
      expect(later.length).toBeGreaterThan(0);
      expect(later.every(({ save }) => !save)).toBe(true);
    });

    it("keeps the file where it is when it can't be saved", async () => {
      const h = await home();
      h.world.unsaved = true;
      expect(await h.move()).toEqual({ stays: "unsaved" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it("keeps the file where it is when someone types while the server is asked", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        h.world.unsaved = true;
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "unsaved" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });
  });

  it("holds up no other change in the home while a slow server is asked", async () => {
    const h = await home();
    const listed = deferred<RosterListing | null>();
    h.sharesNow.mockImplementationOnce(() => listed.promise);
    const moving = h.move();
    await vi.waitFor(() => expect(h.sharesNow).toHaveBeenCalled());
    await withExclusiveWorkspaceOperation(h.rootPath, async () => h.write("Notes.md"));
    expect(h.has("Trips/Menu.md")).toBe(true);
    listed.resolve(shares());
    expect(await moving).toEqual({ path: `${folder}/Menu.md` });
  });

  describe("the server's answer", () => {
    // Both clocks, so the test doesn't depend on which one counts.
    const later = (ms: number) => {
      const [wall, mono] = [Date.now() + ms, performance.now() + ms];
      vi.spyOn(Date, "now").mockReturnValue(wall);
      vi.spyOn(performance, "now").mockReturnValue(mono);
    };
    afterEach(() => void vi.restoreAllMocks());

    it("isn't used once it got old while the move waited for its turn", async () => {
      const h = await home();
      const turn = deferred<void>();
      const busy = withExclusiveWorkspaceOperation(h.rootPath, () => turn.promise);
      const moving = h.move();
      await vi.waitFor(() => expect(h.sharesNow).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      later(6_000);
      turn.resolve();
      expect(await moving).toEqual({ stays: "unchecked" });
      expect(h.has("Trips/Menu.md")).toBe(true);
      await busy;
    });

    it("is as old as the question, however long the server took", async () => {
      const h = await home();
      const slow = async () => {
        later(6_000);
        return shares();
      };
      h.sharesNow.mockImplementationOnce(slow);
      expect(await h.check()).toBe("unchecked");
      h.sharesNow.mockImplementationOnce(slow);
      expect(await h.move()).toEqual({ stays: "unchecked" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });

    it("isn't used once it got old while the windows were asked about unsaved text", async () => {
      const h = await home();
      h.draftsSaved.mockImplementation(async ({ save }) => {
        if (!save) later(6_000);
        return true;
      });
      expect(await h.move()).toEqual({ stays: "unchecked" });
      expect(h.has("Trips/Menu.md")).toBe(true);
    });
  });

  it("moves nothing when the dialog closes during the last question to the windows", async () => {
    const h = await home();
    h.draftsSaved.mockImplementation(async ({ save }) => {
      if (!save) h.moves.stop("m8");
      return true;
    });
    expect(await h.move(menu, "m8")).toEqual({ stays: "stopped" });
    expect(h.has("Trips/Menu.md")).toBe(true);
  });

  it("asks the windows once more, right before the file moves", async () => {
    const h = await home();
    await h.move();
    expect(h.asked.map(({ save }) => save)).toEqual([true, false]);
  });

  describe("the canvas", () => {
    it("must still hold the file's widget when the file moves", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        await h.layout(BUDGET);
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "changed" });
      expect(h.has("Trips/Menu.md")).toBe(true);
      await h.stays("changed");
    });

    it("isn't made again when it was deleted meanwhile", async () => {
      const h = await home();
      h.sharesNow.mockImplementationOnce(async () => {
        await rm(join(h.rootPath, folder), { recursive: true });
        return shares();
      });
      expect(await h.move()).toEqual({ stays: "changed" });
      expect(h.has("Trips/Menu.md")).toBe(true);
      expect(h.has(folder)).toBe(false);
    });

    it("takes no file while the server leaves its folder out of every share", async () => {
      const h = await home();
      h.world.listing = { ...shares(), canvasListFolders: [folder] } as RosterListing;
      await h.stays("was-list");
      // Moving out again doesn't depend on it.
      const back = await home(`${folder}/Menu.md`);
      back.world.listing = h.world.listing;
      expect(await back.check(menuBack)).toBeNull();
      // Another folder in the canvas may have been a list.
      h.world.listing = { ...shares(), canvasListFolders: [`${folder}/Leads`] } as RosterListing;
      expect(await h.check()).toBeNull();
      // A server that doesn't say can't promise anyone gets the file.
      const { canvasListFolders: _, ...silent } = shares() as { canvasListFolders?: string[] };
      h.world.listing = silent as RosterListing;
      await h.stays("unchecked");
    });

    it("takes no file while a list's definition is at its top, synced or not", async () => {
      const h = await home();
      await h.write(`${folder}/collection.yaml`);
      await h.stays("was-list");
    });
  });

  it("looks up nothing outside the home for a place to go back to", async () => {
    const h = await home(`${folder}/Menu.md`);
    await writeFile(join(h.rootPath, "..", "Outside.md"), "Someone else's.");
    try {
      await h.stays("kept-out", { ...menuBack, backTo: "../Outside.md" });
      await h.stays("kept-out", { ...menuBack, backTo: "../Nothing.md" });
    } finally {
      await rm(join(h.rootPath, "..", "Outside.md"));
    }
  });

  it("moves nothing once the dialog that asked closes", async () => {
    const h = await home();
    const listed = deferred<RosterListing | null>();
    h.sharesNow.mockImplementationOnce(() => listed.promise);
    const moving = h.move(menu, "m7");
    await vi.waitFor(() => expect(h.sharesNow).toHaveBeenCalled());
    h.moves.stop("m7");
    listed.resolve(shares());
    expect(await moving).toEqual({ stays: "stopped" });
    expect(h.has("Trips/Menu.md")).toBe(true);
  });
});
