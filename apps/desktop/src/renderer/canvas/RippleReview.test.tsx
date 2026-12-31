// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceActivityEvent } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasTimeLens } from "./CanvasTimeLens";
import { changeOne } from "./rippleEdit";
import { ReviewProblem, type MatchedNote } from "./rippleNotes";
import type { StoryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

vi.mock("./rippleEdit", async (load) => ({
  ...(await load<typeof import("./rippleEdit")>()),
  changeOne: vi.fn(),
}));
vi.mock("./rippleNotes", async (load) => {
  const notes = await load<typeof import("./rippleNotes")>();
  return {
    ...notes,
    async scanNotes(...args: Parameters<typeof notes.scanNotes>) {
      const result = await notes.scanNotes(...args);
      const manual = result.matches.find((n) => n.page.id === "Poster");
      if (manual) {
        Object.assign(manual, { manual: "Edit this list directly." });
        result.skipped.push({ page: manual.page, reason: "Partial review of this list" });
      }
      const limit = result.matches.find((n) => n.page.id === "Limit" && n.text.includes("6 PM"));
      if (limit) Object.assign(limit, { manual: "The next change would exceed the limit." });
      return result;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const before = "Doors at 4 PM.\n";
const after = "Doors at 6 PM.\n";
const twice = "Crew at 4 PM. Doors at 4 PM.\n";
const file = (id: string): StoryFile => ({
  id,
  z: 1,
  reference: "ref-" + id,
  source: { kind: "file", path: id + ".md" },
  bounds: { x: 0, y: 0, width: 300, height: 200 },
});
const source = file("Plan");
const crew = file("Crew");
const signed = file("Signed");
const button = (name: string) => screen.getByRole("button", { name });
const row = (name: string) => within(screen.getByRole("region", { name }));
const action = (note: string, name: string) => row(note).getByRole("button", { name });

async function review(...others: StoryFile[]) {
  const room = { id: "room", fileLinks: { kind: "any" } };
  const moment = {
    id: "save",
    path: source.source.path,
    objectId: source.source.path,
    versionId: "main",
    recordedAtMs: 1000,
    operation: "write",
    origin: "ydoc",
  };
  const edits = new Map([[source.source.path, after]]);
  edits.set("Limit.md", twice);
  const ids = new Map<string, string>();
  const open = vi.fn();
  const close = vi.fn();
  let pages = [source, ...others];
  const files = () => pages.map((p) => ({ kind: "file", path: p.source.path }));
  const read = vi.fn(async ({ relativePath }: { relativePath: string }) => {
    const text = edits.get(relativePath) ?? before;
    return { text, contentHash: "hash-" + text };
  });
  const registry = vi.fn(async () => ({
    workspaces: [{ workspaceId: "home", mode: "local-first", kind: "personal" }],
  }));
  const listeners = new Set<(event: WorkspaceActivityEvent) => void>();
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    onWorkspaceActivity: (listen: (event: WorkspaceActivityEvent) => void) => {
      listeners.add(listen);
      return () => listeners.delete(listen);
    },
    onCloudSessionChanged: () => () => {},
    getWorkspaceRegistry: registry,
    listWorkspaceFiles: async () => ({
      visibility: { status: "ready", rules: [] },
      files: files(),
    }),
    listFileChats: async ({ path }: { path: string }) => ({ fileObjectId: ids.get(path) ?? path }),
    listChatChannels: async () => ({ channels: [room] }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    listEngineMoments: async () => ({ activeVersionId: "main", moments: [moment] }),
    readEngineMoment: async () => ({ moment: { ...moment, beforeText: before, afterText: after } }),
    describeWorkReferences: async () => ({
      links: pages.map(({ reference, source }) => ({
        reference,
        open: { to: "file", path: source.path },
      })),
    }),
    readWorkspaceText: read,
  });
  vi.mocked(changeOne).mockImplementation(async (_, __, ___, note, index, signal, saving) => {
    signal.throwIfAborted();
    const place = note.places[index]!;
    const undo = place.decision === "changed";
    const text =
      note.text.slice(0, place.at) + (undo ? "4 PM" : "6 PM") + note.text.slice(place.at + 4);
    saving();
    edits.set(note.page.source.path, text);
    return {
      ...note,
      text,
      hash: "hash-" + text,
      places: note.places.map((p, i) =>
        i === index ? { at: p.at, decision: undo ? undefined : ("changed" as const) } : p,
      ),
    };
  });
  function lens(activeId = source.id) {
    return (
      <WorkspaceSessionProvider workspaceId="home">
        <CanvasTimeLens
          ctx={
            {
              workspaceId: "home",
              versionEpoch: 0,
              folder: "canvas-a",
              files: files(),
              folders: [],
              channel: room,
              directOpen: true,
              open,
            } as unknown as CanvasContext
          }
          activeId={activeId}
          camera={{ x: 0, y: 0, zoom: 1 }}
          placements={pages}
          title={(page) => page.id}
          close={close}
        />
      </WorkspaceSessionProvider>
    );
  }
  const view = render(lens());
  fireEvent.click(await screen.findByRole("button", { name: /Find “4 PM”/ }));
  await screen.findByRole("region", { name: crew.id });
  return {
    edits,
    ids,
    open,
    close,
    read,
    registry,
    notify(path: string) {
      act(() => {
        for (const listener of listeners) listener({ workspaceId: "home", paths: [path] });
      });
    },
    show(next: StoryFile[], active?: string) {
      pages = next;
      view.rerender(lens(active));
    },
  };
}

it("isolates a refusal and a partial match while another note can still change and undo", async () => {
  const { edits } = await review(crew, signed, file("Poster"), file("Handbill"));
  fireEvent.click(action("Crew", "Change just this"));
  await screen.findByText("Saved");
  vi.mocked(changeOne).mockRejectedValueOnce(new ReviewProblem("This note moved."));
  fireEvent.click(action("Handbill", "Change just this"));
  await screen.findByRole("alert");
  fireEvent.click(action("Crew", "Undo"));
  await waitFor(() => expect(edits.get("Crew.md")).toBe(before));
  expect(row("Handbill").getByRole("alert").textContent).toContain("This note moved.");
  expect(row("Poster").getByText("Edit this list directly.")).toBeTruthy();
  expect(row("Poster").queryByText("Change just this")).toBeNull();
  expect(screen.getByText(/partly checked/)).toBeTruthy();
  fireEvent.click(action("Poster", "Leave as is"));
  fireEvent.click(action("Signed", "Change just this"));
  await screen.findByText("Saved");
  expect(changeOne).toHaveBeenCalledTimes(4);
});

it("offers only Undo when a fresh scan rules out the next change in the same note", async () => {
  const { edits } = await review(crew, file("Limit"));
  fireEvent.click(row("Limit").getAllByText("Change just this")[1]!);
  await screen.findByText("Saved");
  fireEvent.click(button("Check notes again"));
  await screen.findByText("The next change would exceed the limit.");
  expect(row("Limit").queryByText("Change just this")).toBeNull();
  fireEvent.click(action("Limit", "Undo"));
  await waitFor(() => expect(edits.get("Limit.md")).toBe(twice));
});

it("returns from a line and Escape with kept choices and the last changed place, even after rechecking", async () => {
  const { edits, show, read, open, close } = await review(crew, signed, file("Old"));
  fireEvent.click(action("Signed", "Leave as is"));
  fireEvent.click(action("Crew", "Change just this"));
  await screen.findByText("Saved");
  read.mockClear();
  const next = [file("New"), source, signed, crew];
  show(next);
  expect(screen.getByText(/not checked/)).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Old" })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(row("Crew").getByText(/Line 1/));
  expect(open).toHaveBeenCalledWith(
    crew.source,
    undefined,
    "reference",
    undefined,
    undefined,
    expect.objectContaining({ path: "Crew.md", line: 1 }),
  );
  expect(close).not.toHaveBeenCalled();
  show(next, crew.id);
  fireEvent.click(button("Return to review"));
  await screen.findByText("Saved");
  expect(document.activeElement).toBe(row("Crew").getByText(/Line 1/));
  expect(row("Signed").getByText("Kept as written")).toBeTruthy();
  expect(read.mock.calls.some(([file]) => file.relativePath === "New.md")).toBe(false);
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(button("Return to review"));
  await screen.findByText("Saved");
  fireEvent.click(button("Check now"));
  await screen.findByText("Saved");
  expect(action("New", "Change just this")).toBeTruthy();
  expect(row("Signed").getByText("Kept as written")).toBeTruthy();
  fireEvent.click(action("Crew", "Undo"));
  await waitFor(() => expect(edits.get("Crew.md")).toBe(before));
  expect(edits.has("Signed.md")).toBe(false);
});

it("won’t carry decisions to replacement files or changed text, or reveal a paused review after access fails", async () => {
  const { ids, edits, registry } = await review(crew, signed);
  fireEvent.click(action("Signed", "Leave as is"));
  fireEvent.click(action("Crew", "Change just this"));
  await screen.findByText("Saved");
  fireEvent.click(button("Back to saves"));
  ids.set("Crew.md", "new object with identical bytes");
  edits.set("Signed.md", "Changed at 4 PM.\n");
  registry.mockResolvedValueOnce({ workspaces: [] });
  fireEvent.click(button("Return to review"));
  await screen.findByRole("alert");
  expect(screen.queryByText("Undo")).toBeNull();
  expect(screen.queryByText("4 PM")).toBeNull();
  fireEvent.click(button("Check notes again"));
  await screen.findByRole("region", { name: "Signed" });
  expect(screen.queryByText("Undo")).toBeNull();
  expect(screen.queryByText("Kept as written")).toBeNull();
});

it("cancels preparation for a removed target and stops all edits on a source refusal", async () => {
  const { show } = await review(crew, signed);
  const pending = deferred<MatchedNote>();
  vi.mocked(changeOne).mockReturnValueOnce(pending.promise);
  fireEvent.click(action("Crew", "Change just this"));
  await waitFor(() => expect(changeOne).toHaveBeenCalledOnce());
  const signal = vi.mocked(changeOne).mock.calls[0]![5];
  show([source, signed, file("Other")]);
  expect(signal.aborted).toBe(true);
  await act(async () => pending.reject(Error("late")));
  vi.mocked(changeOne).mockRejectedValueOnce(
    Object.assign(new ReviewProblem("The source changed."), { scope: "review" }),
  );
  fireEvent.click(action("Signed", "Change just this"));
  expect((await screen.findByRole("alert")).textContent).toContain("The source changed.");
  expect(screen.queryByText("Change just this")).toBeNull();
});

it("keeps Undo when a late notification names the same saved source", async () => {
  const { notify, read } = await review(crew, signed);
  fireEvent.click(action("Crew", "Change just this"));
  await screen.findByText("Saved");
  read.mockClear();
  notify("Plan.md");
  await waitFor(() =>
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ relativePath: "Plan.md" })),
  );
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(action("Crew", "Undo"));
  await waitFor(() => expect(action("Crew", "Change just this")).toBeTruthy());
});

it("retires pending work after a real source change and forgets a paused review on a policy change", async () => {
  const { notify, edits } = await review(crew, signed);
  const pending = deferred<MatchedNote>();
  vi.mocked(changeOne).mockReturnValueOnce(pending.promise);
  fireEvent.click(action("Crew", "Change just this"));
  await waitFor(() => expect(changeOne).toHaveBeenCalledOnce());
  const signal = vi.mocked(changeOne).mock.calls[0]![5];
  notify("Signed.md");
  expect(signal.aborted).toBe(false);
  edits.set("Plan.md", "Doors at 7 PM.\n");
  notify("Plan.md");
  await waitFor(() => expect(signal.aborted).toBe(true));
  await act(async () => pending.reject(Error("late")));
  expect(screen.queryByText("Change just this")).toBeNull();
  fireEvent.click(button("Back to saves"));
  expect(button("Return to review")).toBeTruthy();
  notify(".dohc/files.toml");
  expect(screen.queryByText("Return to review")).toBeNull();
});
