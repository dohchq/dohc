import { expect, it } from "vitest";
import { createDraftStore } from "../conversation/drafts";
import type { QueuedCapture } from "../server/captureQueue";
import { keepUnsent, settleUnsent, takeUnsent, type UnsentCapture } from "./unsentCapture";

const ana = { origin: "https://dohc.example.com", userId: "ana" };
const typed: UnsentCapture = {
  note: "Paper bags",
  title: "",
  link: "",
  home: { id: "shop", name: "Print shop" },
  request: "r-1",
};

function queueOf(...withheld: string[]) {
  const ids = new Set(withheld);
  const items = () =>
    [...ids].map((requestId) => ({ requestId, stage: "withheld" }) as QueuedCapture);
  return { ids, state: () => ({ status: "ready", items: items(), lastEvent: null }) as const };
}

it("gives a form back once, to the same account, with its home and a try the queue withholds", () => {
  const drafts = createDraftStore();
  const queue = queueOf("r-1");
  keepUnsent(drafts, queue, ana, typed, drafts.epoch);
  expect(takeUnsent(drafts, queue, { ...ana, userId: "ben" })).toBeNull();
  expect(takeUnsent(drafts, queue, ana)).toEqual(typed);
  expect(takeUnsent(drafts, queue, ana)).toBeNull();
});

it("never brings back a try that All work has since saved or discarded", () => {
  const drafts = createDraftStore();
  const queue = queueOf("r-1");
  keepUnsent(drafts, queue, ana, typed, drafts.epoch);
  queue.ids.delete("r-1");
  expect(takeUnsent(drafts, queue, ana)).toBeNull();
});

it("keeps the text of a try that kept nothing, under a new request ID", () => {
  const drafts = createDraftStore();
  const queue = queueOf();
  keepUnsent(drafts, queue, ana, typed, drafts.epoch);
  settleUnsent(drafts, queue, ana, "r-1", false);
  expect(takeUnsent(drafts, queue, ana)).toEqual({ ...typed, request: null });
});

it("drops the text once the try it was typed for is kept or withheld, and at Sign out", () => {
  const drafts = createDraftStore();
  const queue = queueOf();
  keepUnsent(drafts, queue, ana, typed, drafts.epoch);
  settleUnsent(drafts, queue, ana, "r-1", true);
  expect(takeUnsent(drafts, queue, ana)).toBeNull();
  keepUnsent(drafts, queue, ana, typed, drafts.epoch);
  queue.ids.add("r-1");
  settleUnsent(drafts, queue, ana, "r-1", false);
  expect(takeUnsent(drafts, queue, ana)).toBeNull();
  const { epoch } = drafts;
  drafts.clear();
  keepUnsent(drafts, queue, ana, typed, epoch);
  expect(takeUnsent(drafts, queue, ana)).toBeNull();
});
