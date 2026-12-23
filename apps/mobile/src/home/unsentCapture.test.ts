import { expect, it } from "vitest";
import type { QueuedCapture } from "../server/captureQueue";
import {
  createUnsentCaptures,
  keepUnsent,
  settleUnsent,
  takeUnsent,
  type UnsentCapture,
} from "./unsentCapture";

const ana = { origin: "https://dohc.example.com", userId: "ana" };
const typed: UnsentCapture = {
  note: "Paper bags",
  title: "",
  link: "",
  photo: null,
  home: { id: "shop", name: "Print shop" },
  request: "r-1",
};

function queueOf(...withheld: string[]) {
  const ids = new Set(withheld);
  const items = () =>
    [...ids].map((requestId) => ({ requestId, stage: "withheld" }) as QueuedCapture);
  return {
    ids,
    state: () =>
      ({
        status: "ready",
        items: items(),
        lastEvent: null,
        photoHomes: new Set<string>(),
      }) as const,
  };
}

it("gives a form back once, to the same account, with its home and a try the queue withholds", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf("r-1");
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  expect(takeUnsent(forms, queue, { ...ana, userId: "ben" })).toBeNull();
  expect(takeUnsent(forms, queue, ana)).toEqual(typed);
  expect(takeUnsent(forms, queue, ana)).toBeNull();
});

it("never brings back a try that All work has since saved or discarded", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf("r-1");
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  queue.ids.delete("r-1");
  expect(takeUnsent(forms, queue, ana)).toBeNull();
});

it("keeps the text of a try that kept nothing, under a new request ID", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf();
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  settleUnsent(forms, queue, ana, "r-1", false);
  expect(takeUnsent(forms, queue, ana)).toEqual({ ...typed, request: null });
});

it("drops the text once the try it was typed for is kept or withheld, and at Sign out", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf();
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  settleUnsent(forms, queue, ana, "r-1", true);
  expect(takeUnsent(forms, queue, ana)).toBeNull();
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  queue.ids.add("r-1");
  settleUnsent(forms, queue, ana, "r-1", false);
  expect(takeUnsent(forms, queue, ana)).toBeNull();
  const { epoch } = forms;
  forms.clear();
  keepUnsent(forms, queue, ana, typed, epoch);
  expect(takeUnsent(forms, queue, ana)).toBeNull();
});

it("keeps a newer form when an older one's try is saved late", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf();
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  expect(takeUnsent(forms, queue, ana)).toMatchObject({ note: "Paper bags" });
  const newer = { ...typed, note: "Stall map", request: null };
  keepUnsent(forms, queue, ana, newer, forms.epoch);
  settleUnsent(forms, queue, ana, "r-1", true);
  expect(takeUnsent(forms, queue, ana)).toEqual(newer);
});
