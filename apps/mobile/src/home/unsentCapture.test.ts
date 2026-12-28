import { expect, it } from "vitest";
import type { QueuedCapture } from "../server/captureQueue";
import { accountWords } from "@dohc/interface-words/account";
import {
  countUnsent,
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
  home: {
    id: "shop",
    name: "Print shop",
    canvas: {
      id: crypto.randomUUID(),
      objectId: "marker",
      roomId: "room",
      channelName: "Fair",
      title: "Fair",
    },
  },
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
  forms.clear([ana]);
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

it("counts the form Sign out deletes, once, and leaves another account's", () => {
  const forms = createUnsentCaptures();
  const queue = queueOf("r-1");
  const ben = { ...ana, userId: "ben" };
  const photo = { ...typed, note: "", photo: "/9j/", request: null };
  expect(countUnsent(forms, ana)).toBe(0);
  // One the queue withholds is the queue's to count.
  keepUnsent(forms, queue, ana, typed, forms.epoch);
  expect(countUnsent(forms, ana)).toBe(0);
  keepUnsent(forms, queue, ana, photo, forms.epoch);
  keepUnsent(forms, queue, ben, photo, forms.epoch);
  expect(countUnsent(forms, ana)).toBe(1);
  const words = accountWords.signOutBody(
    { unsent: 0, maySend: 0 },
    countUnsent(forms, ana),
    0,
    0,
    0,
  );
  expect(words).toBe("1 note or photo for Incoming hasn't been sent. Signing out deletes it.");
  forms.clear([ana]);
  expect([countUnsent(forms, ana), countUnsent(forms, ben)]).toEqual([0, 1]);
  forms.clear(null);
  expect(countUnsent(forms, ben)).toBe(0);
});

it("warns about both shared items and Collection changes, even when Sign out can't count them", () => {
  const counts = { unsent: 0, maySend: 0 };
  const words = accountWords.signOutBody(counts, 0, 0, 0, 1, 2);
  expect(words).toContain("1 change to a Collection");
  expect(words).toContain("2 items you shared to dohc");
  for (const warning of [
    accountWords.signOutBody(counts, 0, 0, 0, 1, null),
    accountWords.signOutBody(counts, 0, 0, 0, null, 2),
    accountWords.signOutBody(null, 0, 0, 0, 1, 2),
  ]) {
    expect(warning).toContain("could not check");
    expect(warning).toContain("shared items");
    expect(warning).toContain("changes to Collections");
  }
});
