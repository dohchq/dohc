// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import type { WorkspaceActivityEvent, WorkspaceSummary } from "../../ipc/bridgeContract";
import { canvasFolder, newCanvas } from "./canvasStore";

vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});
Element.prototype.scrollIntoView = () => undefined;

const { CanvasShell } = await import("./CanvasShell");
const { PendingSendsProvider } = await import("../workbench/pendingSends");

const HOME: WorkspaceSummary = {
  workspaceId: "home",
  rootPath: "/tmp/home",
  kind: "personal",
  mode: "local-first",
};

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Fair, Shop, a settled Old, and Copy. Each has a file, and Copy has Shop's. Shop has a list and an app too. */
async function openHome({ missing = false, emptyFair = false } = {}) {
  const link = (name: string) => name.padEnd(43, "A");
  const opens = new Map<string, WorkReferenceOpen>(
    ["Fair", "Shop", "Old"].map((name) => [link(name), { to: "file", path: `Notes/${name}.txt` }]),
  );
  opens.set(link("prices"), {
    to: "data",
    datasetId: "prices",
    tableId: "prices",
    datasetPath: "Notes/Prices/dataset.json",
  });
  opens.set(link("till"), { to: "app", path: "Library/Apps/till" });
  if (missing) for (const name of ["Shop", "prices", "till"]) opens.delete(link(name));
  const layouts = ["Fair", "Shop", "Old", "Copy"].map((title, index) => ({
    ...newCanvas(title),
    roomId: `room-${index}`,
    cards: (title === "Shop"
      ? [title, "prices", "till"]
      : title === "Fair" && emptyFair
        ? []
        : [title === "Copy" ? "Shop" : title]
    ).map((name, z) => ({
      id: `00000000-0000-4000-8000-0000000${index}000${z}`,
      reference: link(name),
      z,
      bounds: { x: z * 420, y: 0, width: 400, height: 300 },
    })),
  }));
  localStorage.setItem(
    "dohc:canvas:home",
    JSON.stringify({ current: layouts[0]!.id, pinned: [], settled: [layouts[2]!.id] }),
  );
  const texts = new Map(
    layouts.map((l) => [`${canvasFolder(l.id)}/canvas.dohc.json`, JSON.stringify(l)]),
  );
  const calls: string[] = [];
  const lookups: string[][] = [];
  const lookup: { answer?: Promise<void>; unreadable?: string } = {};
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  const named: Record<string, unknown> = {
    platform: "win32",
    keptAppViews: 8,
    openWorkspace: async () => ({ workspace: HOME }),
    onWorkspaceActivity: (listener: (event: WorkspaceActivityEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listChatChannels: async () => ({
      channels: layouts.map((l, index) => ({
        id: l.roomId,
        name: l.channelName,
        folderPath: canvasFolder(l.id),
        kind: "channel",
        type: "chat",
        createdAtMs: index,
      })),
    }),
    listWorkspaceFiles: async () => ({
      files: [...texts.keys()].map((path) => ({ path, kind: "file" })),
      folders: [],
      visibility: { status: "ready", rules: [] },
    }),
    readWorkspaceText: async ({ relativePath }: { relativePath: string }) => {
      const text = texts.get(relativePath);
      if (text === undefined) throw new Error(`No ${relativePath}`);
      return { text, contentHash: text, truncated: false };
    },
    describeWorkReferences: async ({ references }: { references: string[] }) => {
      lookups.push(references.map((reference) => reference.replace(/A+$/u, "")).sort());
      const links = references.map((reference) => {
        const open = opens.get(reference) ?? null;
        return { reference, kind: open && "file", label: "", open };
      });
      await lookup.answer;
      const broken = links.find(
        (l) => lookup.unreadable && l.reference === link(lookup.unreadable),
      );
      if (broken && links.length === 1) throw new Error("unreadable");
      if (broken) Object.assign(broken, { kind: null, open: null });
      return { links };
    },
    listSites: async () => ({
      sites: [
        {
          root: "Library/Apps/till",
          title: "Till",
          authority: { kind: "workspace" },
          sourceFiles: ["Library/Apps/till/index.html"],
        },
      ],
    }),
    makeWorkReference: async () => link("till"),
    listLargeFiles: async () => ({ paths: [] }),
    listCanvasThreads: async () => [],
    readT3CodeConnection: async () => ({ available: false }),
    listChatUnread: async () => ({ chats: [] }),
  };
  vi.stubGlobal(
    "dohcDesktop",
    new Proxy(named, {
      get(target, key) {
        if (typeof key !== "string" || key === "then") return undefined;
        const value = target[key];
        if (key in target && typeof value !== "function") return value;
        if (/^on[A-Z]/u.test(key))
          return (value as (() => unknown) | undefined) ?? (() => () => undefined);
        return (...args: unknown[]) => {
          calls.push(key);
          return value
            ? (value as (...a: unknown[]) => unknown)(...args)
            : new Promise(() => undefined);
        };
      },
    }),
  );
  render(
    <PendingSendsProvider workspaceId={HOME.workspaceId}>
      <CanvasShell
        workspace={HOME}
        workspaces={[HOME]}
        settings={null}
        accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
        refreshWorkspaceRegistry={async () => [HOME]}
      />
    </PendingSendsProvider>,
  );
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  /** Holds the answers to every later lookup until the returned function runs. */
  const hold = () => {
    let release!: () => void;
    lookup.answer = new Promise((resolve) => (release = resolve));
    return release;
  };
  await vi.waitFor(() => screen.getByRole("navigation", { name: "Open canvases" }), 20_000);
  await vi.waitFor(() => expect(lookups).toEqual(emptyFair ? [] : [["Fair"]]), 20_000);
  await pass(500);
  calls.length = 0;
  const release = hold();
  await pass(1_000);
  return {
    calls,
    lookups,
    pass,
    hold,
    /** Answers the lookup of the next canvases' widgets. */
    ready: async () => {
      release();
      await pass(0);
    },
    /** Fails the read of one widget, while the others on its canvas answer. */
    breakOne: (name: string) => {
      lookup.unreadable = name;
    },
    fail: () => {
      lookup.answer = Promise.reject(new Error("restarting"));
      lookup.answer.catch(() => undefined);
    },
    /** Moves or hides Shop's file and list, then reports it. */
    change: (folder: string | null, event: WorkspaceActivityEvent) => {
      if (folder) {
        opens.set(link("Shop"), { to: "file", path: `${folder}/Stall.txt` });
      } else for (const name of ["Shop", "prices"]) opens.delete(link(name));
      act(() => listeners.forEach((listener) => listener({ workspaceId: "home", ...event })));
    },
    open: (title: string) =>
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "Open canvases" })).getByRole("button", {
          name: title,
        }),
      ),
    settle: (title: string) => {
      fireEvent.contextMenu(
        within(screen.getByRole("navigation", { name: "Open canvases" })).getByRole("button", {
          name: title,
        }),
      );
      fireEvent.click(screen.getByRole("menuitem", { name: "Settle canvas", hidden: true }));
    },
    headings: () =>
      [...document.querySelectorAll("[data-current-canvas] .cv-heading")].map((h) => h.textContent),
  };
}

it("gets the next canvases ready by looking up where their widgets are, and nothing else", async () => {
  const home = await openHome();
  await home.ready();
  await home.pass(100);
  expect(home.lookups).toEqual([["Fair"], ["Shop", "prices", "till"]]);
  // The desk also rereads its own layouts soon after opening.
  const layoutReads = ["listChatChannels", "readWorkspaceText"];
  expect(home.calls.filter((call) => !layoutReads.includes(call))).toEqual([
    "describeWorkReferences",
  ]);
});

it("opens a canvas with what it found, while its apps wait for a new lookup", async () => {
  const home = await openHome();
  await home.ready();
  const release = home.hold();
  home.open("Shop");
  expect(home.headings()).toEqual(["Shop.txt", "", "Opening…"]);
  expect(screen.queryByText("App paused")).toBeNull();
  release();
  await home.pass(100);
  expect(home.headings()).not.toContain("Opening…");
  home.hold();
  home.open("Fair");
  expect(home.headings()).toEqual(["Fair.txt"]);
});

it("keeps what it found when the new lookup fails", async () => {
  const home = await openHome();
  await home.ready();
  home.fail();
  home.open("Shop");
  await home.pass(100);
  expect(home.headings().slice(0, 2)).toEqual(["Shop.txt", ""]);
});

it.each([
  ["its folder moved", "Stalls", { paths: ["Notes", "Stalls"], pathSetChanged: true }],
  ["files moved without saying which", "Stalls", { pathSetChanged: true }],
  ["files changed and may have moved", "Stalls", { paths: ["Other/a.txt"] }],
  [
    "another file named the same list",
    null,
    { paths: ["Copy/dataset.json"], pathSetChanged: false },
    ["Shop.txt", "Opening…", "Opening…"],
  ],
  ["a rule hid it", null, { paths: [".dohc/visibility.toml"], pathSetChanged: false }],
])(
  "never opens a canvas with what it found before %s",
  async (_, folder, event, shown = ["Opening…", "Opening…", "Opening…"]) => {
    const home = await openHome();
    await home.ready();
    home.change(folder, event);
    const release = home.hold();
    home.open("Shop");
    expect(home.headings()).toEqual(shown);
    release();
    await home.pass(100);
    if (folder) expect(home.headings()[0]).toBe("Stall.txt");
  },
);

it("asks for the next canvases once, even when some of their widgets are gone", async () => {
  const home = await openHome({ missing: true });
  await home.ready();
  await home.pass(100);
  expect(home.lookups).toEqual([["Fair"], ["Shop", "prices", "till"]]);
});

it("looks up the next canvases again after a file on them changes", async () => {
  const home = await openHome();
  await home.ready();
  home.change("Notes/Shop", { paths: ["Notes/Shop.txt"], pathSetChanged: false });
  // The file list refreshes first, and the lookup follows it.
  await home.pass(500);
  await home.pass(1_500);
  home.hold();
  home.open("Shop");
  expect(home.headings()).toEqual(["Stall.txt", "", "Opening…"]);
});

it("forgets what it showed on a canvas that settled before its own lookup answered", async () => {
  const home = await openHome();
  await home.ready();
  home.hold();
  home.open("Shop");
  expect(home.headings()[0]).toBe("Shop.txt");
  home.settle("Shop");
  home.change("Stalls", { paths: ["Notes/Shop.txt", "Stalls/Stall.txt"], pathSetChanged: true });
  await home.pass(0);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(home.headings()[0]).toBe("Opening…");
});

it("never opens a second canvas with a file hidden while the first one waits", async () => {
  const home = await openHome();
  await home.ready();
  home.hold();
  home.open("Shop");
  expect(home.headings()[0]).toBe("Shop.txt");
  home.change(null, { paths: [".dohc/visibility.toml"], pathSetChanged: false });
  home.open("Copy");
  expect(home.headings()).toEqual(["Opening…"]);
});

it("never opens a second canvas with a file hidden after its own read failed on the first", async () => {
  // Leaving an empty canvas asks for nothing new, so Copy opens on the answer Shop got.
  const home = await openHome({ emptyFair: true });
  await home.ready();
  home.breakOne("Shop");
  home.open("Shop");
  expect(home.headings()[0]).toBe("Shop.txt");
  await home.pass(100);
  home.hold();
  home.change(null, { paths: [".dohc/visibility.toml"], pathSetChanged: false });
  home.open("Copy");
  expect(home.headings()).not.toContain("Shop.txt");
});

it("takes a hidden file off the canvas on screen while its lookup keeps failing", async () => {
  const home = await openHome();
  await home.ready();
  home.fail();
  home.open("Shop");
  await home.pass(100);
  expect(home.headings()[0]).toBe("Shop.txt");
  home.change(null, { paths: [".dohc/visibility.toml"], pathSetChanged: false });
  await home.pass(500);
  expect(home.headings()).not.toContain("Shop.txt");
});

it("never looks up the next canvases twice at once", async () => {
  const home = await openHome();
  home.change("Notes/Shop", { paths: ["Notes/Shop.txt"], pathSetChanged: false });
  await home.pass(500);
  await home.pass(1_500);
  expect(home.lookups).toHaveLength(2);
});

it("keeps an app opened from the Library when its own read then fails", async () => {
  const home = await openHome();
  await home.ready();
  const release = home.hold();
  home.breakOne("till");
  home.open("Shop");
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(
    await vi.waitFor(() => screen.getByRole("button", { name: /^Open Till, app/u }), 20_000),
  );
  await home.pass(100);
  const app = screen.getByTestId("app-view-checking");
  release();
  await home.pass(100);
  expect(screen.queryByTestId("app-view-checking")).toBe(app);
});

it("never opens a canvas with an answer from before a file moved", async () => {
  const home = await openHome();
  home.change("Stalls", { paths: ["Notes/Shop.txt", "Stalls/Stall.txt"], pathSetChanged: true });
  await home.ready();
  home.hold();
  home.open("Shop");
  expect(home.headings()).toEqual(["Opening…", "Opening…", "Opening…"]);
});
