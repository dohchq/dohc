import { describe, expect, it } from "vitest";
import type { SubmitOutcome } from "./conversationWrites";
import { createDraftLanes, createDraftStore } from "./drafts";

const key = (lane: string) => `chat:${lane}`;
const answer = (kind: SubmitOutcome["kind"]) => async (): Promise<SubmitOutcome> =>
  kind === "withheld" ? { kind, operationId: "op" } : ({ kind } as SubmitOutcome);

function screen(store = createDraftStore(), submit = answer("kept")) {
  const lanes = createDraftLanes(store, key);
  const open = (lane: string, picked = false) => lanes.composer(lane, picked, submit, () => {});
  return { store, lanes, open };
}

describe("drafts", () => {
  it("keeps a typed draft on leave and gives it to the lane's next composer once", () => {
    const first = screen();
    first.open("chat").onText?.("Hello");
    first.lanes.leave();
    const second = screen(first.store);
    expect(second.open("chat").initialText).toBe("Hello");
    expect(second.open("posts").initialText).toBe("");
    expect(first.store.take(key("chat"))).toBe("");
  });

  it("gives a taken draft back on leave, even when the field never reported it", () => {
    const store = createDraftStore();
    store.set(key("chat"), "Kept", store.epoch);
    screen(store).lanes.leave();
    const next = screen(store);
    next.open("chat");
    next.lanes.leave();
    expect(screen(store).open("chat").initialText).toBe("Kept");
  });

  it("saves nothing after a Send, until the field is edited again", async () => {
    const { store, lanes, open } = screen();
    const composer = open("chat");
    composer.onText?.("Sent");
    await composer.onSubmit("send", "Sent", "");
    lanes.leave();
    expect(store.take(key("chat"))).toBe("");
    const again = screen(store);
    const edited = again.open("chat");
    edited.onText?.("Sent");
    await edited.onSubmit("send", "Sent", "");
    edited.onText?.("Next");
    again.lanes.leave();
    expect(store.take(key("chat"))).toBe("Next");
  });

  it("saves the text of a plain Send the outbox didn't keep", async () => {
    for (const kind of ["not-kept", "blocked"] as const) {
      const { store, lanes, open } = screen(createDraftStore(), answer(kind));
      const composer = open("chat");
      composer.onText?.("Try me");
      await composer.onSubmit("send", "Try me", "");
      lanes.leave();
      expect(store.take(key("chat"))).toBe("Try me");
    }
  });

  it("neither takes nor saves a lane that holds a reply's context", () => {
    const store = createDraftStore();
    store.set(key("reply"), "Plain", store.epoch);
    const { lanes, open } = screen(store);
    const composer = open("reply", true);
    expect(composer.initialText).toBe("");
    composer.onText?.("To the question");
    lanes.leave();
    expect(store.take(key("reply"))).toBe("Plain");
  });

  it("keeps the reply mark through an erase and a retype, and lifts it on cancel or a confirmed clear", () => {
    const { store, lanes, open } = screen();
    const composer = open("chat");
    lanes.choose("chat");
    composer.onText?.("");
    composer.onText?.("Reply text");
    lanes.choose(null);
    lanes.leave();
    expect(store.take(key("chat"))).toBe("");

    const cancelled = screen(store);
    const field = cancelled.open("chat");
    cancelled.lanes.choose("chat");
    field.onText?.("Now plain");
    field.onCancelReply();
    cancelled.lanes.choose(null);
    cancelled.lanes.leave();
    expect(store.take(key("chat"))).toBe("Now plain");

    const cleared = screen(store);
    const sent = cleared.open("chat");
    cleared.lanes.choose("chat");
    sent.onCleared?.();
    cleared.lanes.choose(null);
    sent.onText?.("Typed after");
    cleared.lanes.leave();
    expect(store.take(key("chat"))).toBe("Typed after");
  });

  it("keeps the mark through a clear while another reply is chosen", () => {
    const { store, lanes, open } = screen();
    const field = open("reply", true);
    lanes.choose("reply");
    field.onText?.("For A");
    field.onCleared?.();
    field.onText?.("For B");
    lanes.leave();
    expect(store.take(key("reply"))).toBe("");
  });

  it("lifts the mark on a lane switch only once its field is empty", () => {
    const { store, lanes, open } = screen();
    const empty = open("posts");
    const typed = open("chat");
    lanes.choose("posts");
    lanes.choose("chat");
    typed.onText?.("For the reply");
    lanes.choose(null);
    empty.onText?.("New post");
    lanes.leave();
    expect(store.take(key("posts"))).toBe("New post");
    expect(store.take(key("chat"))).toBe("");
  });

  it("drops every draft on clear, and a screen left after it saves nothing", () => {
    const store = createDraftStore();
    const before = screen(store);
    before.open("chat").onText?.("Old account");
    store.set(key("posts"), "Kept", store.epoch);
    store.clear();
    before.lanes.leave();
    expect(store.take(key("chat"))).toBe("");
    expect(store.take(key("posts"))).toBe("");
  });
});
