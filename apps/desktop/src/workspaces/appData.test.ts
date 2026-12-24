import { expect, it } from "vitest";
import type { AppData } from "../ipc/bridgeContract";
import { watchedRequest, type CollectionFile } from "./appData";
import type { LocalAppLaunchBackend } from "./localAppLaunch";

function app(answers: Partial<Record<"invoke" | "list" | "create", () => unknown>>) {
  const events: AppData[] = [];
  const state = { files: [] as CollectionFile[] };
  const backend = {
    request: async (_id: string, action: "invoke" | "list" | "create") => answers[action]!(),
    operation: (_id: string, _revision: number, name: string) =>
      name === "unknown" ? null : { dataset: "trips", readOnly: name === "trips.list" },
    collectionFiles: async () => state.files,
  } as unknown as LocalAppLaunchBackend;
  const request = watchedRequest(backend, (event) => events.push(event));
  return {
    events,
    state,
    invoke: (operation: string, input: unknown = {}) =>
      request("p", "invoke", { authorityRevision: 1, idempotencyKey: "k", operation, input }),
    create: () => request("p", "create", { authorityRevision: 1 }),
    async list() {
      const count = events.length;
      await request("p", "list", { authorityRevision: 1, limit: 50 });
      await expect.poll(() => events.length).toBe(count + 1);
      return (events.at(-1) as { token: string }).token;
    },
  };
}
const file = (path: string, text: string, moment = text): CollectionFile => ({
  path,
  sha256: text,
  latestMomentId: moment,
});

it("names a read by what it asked, and never by its words", async () => {
  let result: unknown = [{ note: "secret" }];
  const { events, invoke } = app({ invoke: () => ({ result, revision: 7, replayed: false }) });
  await invoke("trips.list", { q: "private" });
  await invoke("trips.list", { q: "private" });
  result = [];
  await invoke("trips.list", { q: "private" });
  await invoke("trips.list", { q: "other" });
  const reads = events as Extract<AppData, { kind: "read" }>[];
  expect(reads.map(({ kind }) => kind)).toEqual(["read", "read", "read", "read"]);
  expect(reads[0]).toEqual(reads[1]);
  expect(reads[2]).toEqual({ ...reads[0], answer: reads[2]!.answer });
  expect(reads[2]!.answer).not.toBe(reads[0]!.answer);
  expect(reads[3]!.read).not.toBe(reads[0]!.read);
  expect(JSON.stringify(events)).not.toMatch(/secret|private|trips.list/);
});

it("says a write is out, and where it was saved, whether or not the app said it only reads", async () => {
  const { events, invoke } = app({ invoke: () => ({ result: null, revision: 8 }) });
  await invoke("trips.add");
  const { id } = events[0] as { id: string };
  expect(events).toEqual([
    { kind: "write", id },
    { kind: "wrote", id, saved: { dataset: "trips", revision: 8 } },
  ]);
});

it("ends a refused write with nothing saved", async () => {
  const { events, invoke } = app({
    invoke: () => {
      throw new Error("Refused.");
    },
  });
  await expect(invoke("trips.add")).rejects.toThrow("Refused.");
  expect(events).toEqual([
    { kind: "write", id: expect.any(String) },
    { kind: "wrote", id: expect.any(String) },
  ]);
  await expect(invoke("unknown")).rejects.toThrow("Refused.");
  expect(events).toHaveLength(2);
});

it("tells an outside change to a document Collection from a record the app made", async () => {
  const at = { path: "notes/mine.md", momentId: "mine" };
  const { state, list, create } = app({ list: () => ({ records: [] }), create: () => at });
  state.files = [file("notes/a.md", "a1")];
  const start = await list();
  expect(await list()).toBe(start);
  await create();
  state.files = [file("notes/a.md", "a1"), file(at.path, "text", "mine")];
  expect(await list()).toBe(start);
  state.files = [file("notes/a.md", "a1"), file(at.path, "edited")];
  const edited = await list();
  expect(edited).not.toBe(start);
  state.files = [file("notes/a.md", "a1")];
  const removed = await list();
  expect([start, edited]).not.toContain(removed);
  state.files = [];
  expect([start, edited, removed]).not.toContain(await list());
});

it("gives files that changed while they were read a token of their own", async () => {
  const { state, list } = app({
    list: () => {
      state.files = [file("notes/a.md", "a2")];
      return { records: [] };
    },
  });
  state.files = [file("notes/a.md", "a1")];
  const between = await list();
  expect(await list()).not.toBe(between);
});
