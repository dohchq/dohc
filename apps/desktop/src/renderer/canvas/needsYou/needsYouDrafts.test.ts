import { expect, it, vi } from "vitest";
import { createNeedsYouDrafts } from "./needsYouDrafts";
import { chatQuestionId } from "./needsYouStack";

function memory() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const open = (storage: ReturnType<typeof memory>, onUnsaved = vi.fn()) =>
  createNeedsYouDrafts({ storageKey: "drafts", storage: () => storage, onUnsaved });

it("leaves the Room draft in place if another window answered or storage is full", () => {
  const storage = memory();
  const first = open(storage);
  open(storage).setChat("a", { text: "Another answer" });
  expect(first.adoptChat("a", { text: "From Room" })).toBe(false);
  expect(first.chat("a").text).toBe("Another answer");
  storage.setItem = () => {
    throw new Error("Full");
  };
  expect(first.adoptChat("b", { text: "From Room" })).toBe(false);
  expect(first.hasChatDraft("b")).toBe(false);
});

it("keeps an answer begun through a restart, until it's cleared", () => {
  const storage = memory();
  const drafts = open(storage);
  drafts.setChat("a", { text: "Ship it on Fri" });
  drafts.setThread("b", () => new Map([[0, { picked: [1], own: true, text: "Both" }]]));
  const again = open(storage);
  expect(again.chat("a")).toEqual({ text: "Ship it on Fri" });
  expect(again.thread("b").get(0)).toEqual({ picked: [1], own: true, text: "Both" });
  expect(again.written("a") && again.written("b")).toBe(true);
  again.clear("a");
  again.clear("b");
  expect(storage.items.size).toBe(0);
});

it("never writes over what another window saved while it had the home", () => {
  const storage = memory();
  const first = open(storage);
  first.setChat("a", { text: "one" });
  const second = open(storage);
  second.setChat("a", { text: "one more" });
  second.setThread("b", () => new Map([[0, { picked: [], own: true, text: "two" }]]));
  // The home is back in the first window.
  const told = vi.fn();
  first.subscribe(told);
  first.refresh();
  expect(told).toHaveBeenCalledTimes(1);
  expect(first.chat("a").text).toBe("one more");
  // A change made before it looked again keeps the newer words too.
  second.setChat("c", { text: "three" });
  first.setChat("d", { text: "four" });
  const after = open(storage);
  expect(["a", "c", "d"].map((id) => after.chat(id).text)).toEqual(["one more", "three", "four"]);
  expect(after.thread("b").get(0)?.text).toBe("two");
  second.clear("d");
  first.refresh();
  expect(first.written("d")).toBe(false);
});

it("counts the person's words as written, not a mark or spaces", () => {
  const drafts = open(memory());
  drafts.setChat("a", { option: "Yes", text: " " });
  drafts.setThread("b", () => new Map([[0, { picked: [0], own: false, text: "" }]]));
  expect(drafts.written("a") || drafts.written("b")).toBe(false);
});

it("keeps a note with no selection until its words are erased", () => {
  const storage = memory();
  const drafts = open(storage);
  drafts.setChat("a", { text: "", notes: [["20", "For today"]] });
  const again = open(storage);
  expect(again.written("a")).toBe(true);
  expect(again.chat("a").notes).toEqual([["20", "For today"]]);
  again.setChat("a", { text: "", notes: [["20", " "]] });
  expect(again.written("a")).toBe(false);
  again.setChat("a", { text: "", notes: [] });
  expect(storage.items.size).toBe(0);
});

it("keeps a previously saved single note with its original option", () => {
  const storage = memory();
  storage.items.set(
    "drafts",
    JSON.stringify({
      chats: [["a", { option: "20", note: "For today", text: "30" }]],
      threads: [],
    }),
  );
  expect(open(storage).chat("a")).toEqual({
    option: "20",
    notes: [["20", "For today"]],
    text: "30",
  });
});

it("retains the saved reply for a Room retry even without unsent words", () => {
  const drafts = open(memory());
  drafts.setChat("a", { text: "Yes", posted: { body: "Yes", messageId: "m" } });
  expect(drafts.written("a")).toBe(false);
  expect(drafts.hasChatDraft("a")).toBe(true);
  drafts.clear("a");
  expect(drafts.hasChatDraft("a")).toBe(false);
});

it("keeps an inline thread answer through a list read that predates the widget", () => {
  const drafts = open(memory());
  drafts.setThread("t", () => new Map([[0, { picked: [], own: true, text: "Sunday" }]]));
  drafts.keepOnly("threads", () => false);
  expect(drafts.thread("t").get(0)?.text).toBe("Sunday");
  drafts.keepOnly("threads", () => true);
  drafts.keepOnly("threads", () => false);
  expect(drafts.written("t")).toBe(false);
});

it("drops drafts of questions that stopped waiting, one source at a time", () => {
  const drafts = open(memory());
  drafts.setChat("a", { text: "one" });
  drafts.setChat("b", { text: "two" });
  drafts.setThread("c", () => new Map([[0, { picked: [], own: true, text: "three" }]]));
  drafts.keepOnly("chats", (id) => id === "b");
  expect([drafts.written("a"), drafts.written("b"), drafts.written("c")]).toEqual([
    false,
    true,
    true,
  ]);
});

it("holds drafts and says so once when this computer can't save them", () => {
  const storage = memory();
  storage.setItem = () => {
    throw new Error("Storage is full.");
  };
  const onUnsaved = vi.fn();
  const drafts = open(storage, onUnsaved);
  drafts.setChat("a", { text: "o" });
  drafts.setChat("a", { text: "on" });
  expect(drafts.chat("a").text).toBe("on");
  expect(onUnsaved).toHaveBeenCalledTimes(1);
});

it("keeps what another window saved after this one couldn't save", () => {
  const storage = memory();
  const save = storage.setItem;
  const first = open(storage);
  first.setChat("sent", { text: "old" });
  storage.setItem = () => {
    throw new Error("Storage is full.");
  };
  first.setChat("a", { text: "mine" });
  first.clear("sent");
  storage.setItem = save;
  const second = open(storage);
  second.setChat("b", { text: "theirs" });
  first.refresh();
  expect(first.chat("b").text).toBe("theirs");
  expect(first.chat("a").text).toBe("mine");
  first.setChat("c", { text: "more" });
  const after = open(storage);
  expect(["a", "b", "c", "sent"].map((id) => after.chat(id).text)).toEqual([
    "mine",
    "theirs",
    "more",
    "",
  ]);
  // Saved again, so the other window's newer words count from here on.
  second.setChat("a", { text: "newer" });
  first.refresh();
  expect(first.chat("a").text).toBe("newer");
});

it("keeps each window's answers to one form after a save failed", () => {
  const storage = memory();
  const save = storage.setItem;
  const part = (text: string) => ({ picked: [], own: true, text });
  const first = open(storage);
  first.setThread("a", () => new Map([[0, part("one")]]));
  storage.setItem = () => {
    throw new Error("Storage is full.");
  };
  first.setThread("a", (now) => new Map(now).set(0, part("one more")));
  storage.setItem = save;
  open(storage).setThread("a", (now) => new Map(now).set(1, part("two")));
  first.refresh();
  first.setThread("a", (now) => new Map(now).set(2, part("three")));
  const after = open(storage).thread("a");
  expect([0, 1, 2].map((index) => after.get(index)?.text)).toEqual(["one more", "two", "three"]);
});

it("never forgets that another window sent the reply", () => {
  const storage = memory();
  const save = storage.setItem;
  const first = open(storage);
  storage.setItem = () => {
    throw new Error("Storage is full.");
  };
  first.setChat("a", { text: "mine" });
  storage.setItem = save;
  const posted = { messageId: "reply", body: "theirs" };
  open(storage).setChat("a", { text: "theirs", posted });
  first.refresh();
  expect(first.chat("a").posted).toEqual(posted);
  first.setChat("b", { text: "next" });
  expect(open(storage).chat("a").posted).toEqual(posted);
  // Not even when this window writes before it looks again.
  open(storage).setChat("c", { text: "theirs", posted });
  first.setChat("c", { text: "mine" });
  expect(first.chat("c").posted).toEqual(posted);
});

it("starts empty when what was saved can't be read", () => {
  const storage = memory();
  storage.items.set("drafts", '{"chats":[["a",{"text":3}]]}');
  expect(open(storage).chat("a").text).toBe("");
});

it("counts no words as unsent once their reply saved", () => {
  const storage = memory();
  const room = { channelId: "room", threadId: "t", messageId: "a", askedAtMs: 1 };
  const id = chatQuestionId(room.threadId, room.messageId);
  open(storage).setChat(id, { room, text: "Fair", posted: { messageId: "reply", body: "Fair" } });
  const drafts = open(storage);
  expect(drafts.written(id)).toBe(false);
  expect(drafts.keepOnly("chats", () => false)).toEqual([]);
  expect(drafts.hasChatDraft(id)).toBe(false);
});
