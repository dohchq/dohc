// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import type { TransactionalInvoke } from "../TransactionalCollectionPage";
import { madeIn, makerOf, ownWrites } from "./ownWrites";
import { SeenCanvas, type SeenWidget } from "./seen";

type Api = Pick<DohcDesktopBridge, "dataset">;
let test = 0;
afterEach(() => {
  localStorage.clear();
  test += 1;
});

// A save can come after its test, so each test has its own canvas.
const canvas = () => new SeenCanvas("home", `canvas-${test}`);
const stored = () => localStorage.getItem(`dohc:seen:home:canvas-${test}:a`);
const widget = (seen: SeenCanvas, id: string) =>
  ({ writing: () => seen.writing(id) }) as unknown as SeenWidget;
const row = (name: string, version: number) => ({ id: 1, version, values: { name } });
const show = (seen: SeenCanvas, id: string, revision: number, name: string, version: number) =>
  seen.list(
    id,
    { operationId: "read", input: {} },
    { result: { rows: [row(name, version)], nextCursor: null }, revision },
  );
const edit = { action: "invoke" } as Parameters<Api["dataset"]>[0];
const answers = (value: object) => ({ dataset: vi.fn(async () => value) }) as unknown as Api;
const saved = { kind: "invoked", result: { id: 1, version: 2 }, revision: 5, replayed: false };

it("lights the other widget on the same list, not the one the edit was made in", async () => {
  const seen = canvas();
  for (const id of ["a", "b"]) show(seen, id, 4, "x", 1);
  // The change goes out through b's page, but a made it.
  const request = {} as TransactionalInvoke;
  madeIn(request, widget(seen, "a"));
  await ownWrites(makerOf(request, widget(seen, "b")), answers(saved)).dataset(edit);
  for (const id of ["a", "b"]) show(seen, id, 5, "y", 2);
  expect(seen.beat("a")).toBe(0);
  expect(seen.beat("b")).toBeGreaterThan(0);
});

it("waits for its own edit to end before it says what a read shows", async () => {
  const seen = canvas();
  show(seen, "a", 4, "x", 1);
  let answer!: (value: object) => void;
  const api = { dataset: () => new Promise((done) => (answer = done)) } as unknown as Api;
  const sent = ownWrites(widget(seen, "a"), api).dataset(edit);
  // Main told the page about the change before it answered it.
  show(seen, "a", 5, "y", 2);
  expect(seen.beat("a")).toBe(0);
  answer(saved);
  await sent;
  expect(seen.beat("a")).toBe(0);
  show(seen, "a", 6, "z", 3);
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("lights for an outside change that came while an edit of its own failed", async () => {
  const seen = canvas();
  show(seen, "a", 4, "x", 1);
  const api = { dataset: async () => Promise.reject(new Error("refused")) } as unknown as Api;
  const sent = ownWrites(widget(seen, "a"), api).dataset(edit);
  show(seen, "a", 5, "y", 2);
  await expect(sent).rejects.toThrow("refused");
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("keeps a mark it has not shown over a restart, and shows it once", async () => {
  const seen = canvas();
  show(seen, "a", 4, "x", 1);
  show(seen, "a", 5, "y", 2);
  await vi.waitFor(() => expect(stored()).toContain("unseen"));
  const again = canvas();
  expect(again.beat("a")).toBeGreaterThan(0);
  again.seen("a");
  expect(again.beat("a")).toBe(0);
  expect(canvas().beat("a")).toBe(0);
});

it("compares with what it showed before a restart", async () => {
  const seen = canvas();
  show(seen, "a", 4, "x", 1);
  await vi.waitFor(() => expect(stored()).toContain("list"));
  const again = canvas();
  show(again, "a", 5, "y", 2);
  expect(again.beat("a")).toBeGreaterThan(0);
});

it("lights when someone else changes the fields, not when this widget does", async () => {
  const seen = canvas();
  seen.fields("a", "f1", "r1");
  const approved = { kind: "migrated", cursor: { revision: 5, approvedRevisionHash: "r2" } };
  const approve = { action: "approveMigration" } as Parameters<Api["dataset"]>[0];
  const sent = ownWrites(widget(seen, "a"), answers(approved)).dataset(approve);
  // The page reads the new rules before the approval answers.
  seen.fields("a", "f2", "r2");
  await sent;
  expect(seen.beat("a")).toBe(0);
  seen.fields("a", "f3", "r3");
  expect(seen.beat("a")).toBeGreaterThan(0);
});
