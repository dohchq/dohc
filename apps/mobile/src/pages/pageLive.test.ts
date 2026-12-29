import { describe, expect, it, vi } from "vitest";
import type { Answer } from "../server/testServer";
import { incoming, outgoing, toBase64, type ToPage } from "./liveBridge";
import { answer, facts, liveServer, OPEN, pageSide, ready, TICKET, TOKEN } from "./liveFixtures";
import { createPageLive, holdsForMutation, holdsUnsent, liveMark } from "./pageLive";

function setup(...answers: Answer[]) {
  const t = liveServer(...answers);
  const posted: ToPage[] = [];
  const live = createPageLive({
    client: t.client,
    workspaceId: "ws-1",
    accountId: "user-1",
    path: "notes/plan.md",
    post: (message) => posted.push(message),
    sleep: async () => undefined,
  });
  return { ...t, posted, live, fromPage: pageSide(live) };
}

async function connected(...answers: Answer[]) {
  const t = setup(...(answers.length ? answers : [ready()]));
  t.live.start();
  await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
  t.latest().open();
  return t;
}

describe("the bridge", () => {
  it("numbers each open's messages, ignores an earlier open's, and breaks on a gap or a repeat", () => {
    const check = incoming(2);
    expect(check({ kind: "live", gen: 1, seq: 1 })).toBe("stale");
    expect(check({ kind: "live", gen: 2, seq: 1 })).toBe("next");
    expect(check({ kind: "live", gen: 2, seq: 1 })).toBe("broken");
    expect(incoming(2)({ kind: "live", gen: 2, seq: 2 })).toBe("broken");
    const sent: ToPage[] = [];
    const send = outgoing<ToPage>(3, (message) => sent.push(message));
    send({ type: "lost" });
    send({ type: "sent" });
    expect(sent.map(({ gen, seq }) => [gen, seq])).toEqual([
      [3, 1],
      [3, 2],
    ]);
  });

  it("closes the connection on a page frame past the limits or not in base64, sending nothing", async () => {
    for (const data of [toBase64(new Uint8Array(1025)), "not base64!"]) {
      const t = await connected();
      t.fromPage(1)({ type: "frame", data });
      expect(t.latest().sent).toEqual([]);
      expect(t.live.state()).toMatchObject({ phase: "lost", reason: "bridge-order" });
    }
  });
});

describe("opening", () => {
  it("does not connect a widget to a replacement page at the same path", async () => {
    const { client, server, sockets } = liveServer(ready());
    const live = createPageLive({
      client,
      workspaceId: "ws-1",
      accountId: "user-1",
      path: "notes/plan.md",
      expectedObjectId: "original",
      post: () => undefined,
    });
    live.start();
    await vi.waitFor(() => expect(live.state().phase).toBe("refused"));
    expect(server.calls[0]?.body).toEqual({ path: "notes/plan.md", expectedObjectId: "original" });
    expect(sockets).toHaveLength(0);
  });

  it("asks again while the server prepares the page, then connects with the token and the ticket", async () => {
    const preparing = answer({ status: "preparing" });
    const t = setup(preparing, preparing, ready());
    t.live.start();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    expect(t.server.paths().filter((path) => path === OPEN)).toHaveLength(3);
    expect(t.server.calls[0]!.body).toEqual({ path: "notes/plan.md" });
    const [opened] = t.sockets;
    expect(opened!.url).toBe(
      "wss://dohc.example.com/sync/workspaces/ws-1/live/owner?objectId=obj-1&lineageClaimId=claim-1",
    );
    expect(opened!.protocols).toEqual(["dohc-live-v1", `dohc-live-ticket.${TICKET}`]);
    expect(opened!.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
    expect(opened!.socket.binaryType).toBe("arraybuffer");
    expect(liveMark(t.live.state())).toBe("opening");
  });

  it("keeps the page read-only with the server's reason when it refuses, and retries live_host_full", async () => {
    const t = setup(answer({ status: "refused", reason: "live-document-without-lineage" }));
    t.live.start();
    await vi.waitFor(() => expect(t.live.state().phase).toBe("refused"));
    expect(liveMark(t.live.state())).toBe("readOnlyNeedsComputer");
    t.live.retry();
    expect(t.server.paths()).toEqual([OPEN]);
    expect(t.sockets).toEqual([]);

    for (const [reason, mark] of [
      ["live-seed-fidelity-refused", "readOnlyLossy"],
      ["live-document-too-large", "tooLarge"],
      ["document-unavailable", "readOnlyRefused"],
      ["paused", "readOnlyRefused"], // An older relay doesn't identify the paused file.
    ] as const) {
      const refused = setup(answer({ status: "refused", reason }));
      refused.live.start();
      await vi.waitFor(() => expect(refused.live.state().phase).toBe("refused"));
      expect(liveMark(refused.live.state())).toBe(mark);
    }

    const full = setup(answer({ status: "refused", reason: "live_host_full" }), ready());
    full.live.start();
    await vi.waitFor(() => expect(full.live.state().phase).toBe("refused"));
    expect(liveMark(full.live.state())).toBe("readOnlyServerFull");
    full.live.retry();
    await vi.waitFor(() => expect(full.sockets).toHaveLength(1));
  });

  it("never gives the web view the token or the ticket", async () => {
    const t = await connected(ready(), ready());
    t.latest().frame(7);
    t.latest().close();
    t.live.retry();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
    t.latest().open();
    const everything = JSON.stringify(t.posted);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(TICKET);
    expect(everything).not.toContain("ticket");
  });
});

describe("the save mark", () => {
  it("never says Saved on a retry until the new connection's provider reports", async () => {
    const t = await connected(ready(), ready());
    const page = t.fromPage(1);
    page({ type: "state", facts: facts("live") });
    expect(liveMark(t.live.state())).toBe("saved");
    // The page typed; its report is still on its way when the socket drops.
    t.latest().onclose?.();
    t.live.retry();
    expect(liveMark(t.live.state())).toBe("opening");
    // The late report, and a gap after it, belong to the lost connection: neither moves the new open.
    page({ type: "state", facts: facts("live", 0) });
    t.live.receive({ kind: "live", gen: 1, seq: 9, type: "took" });
    expect(t.live.state()).toMatchObject({ phase: "opening", facts: null });
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
    t.latest().open();
    expect(liveMark(t.live.state())).toBe("opening");
    t.fromPage(2)({ type: "state", facts: facts("live", 1) });
    expect(liveMark(t.live.state())).toBe("saving");
    t.fromPage(2)({ type: "state", facts: facts("live") });
    expect(liveMark(t.live.state())).toBe("saved");
  });
});

describe("drops", () => {
  it("does not suggest resuming another file that took the live page's path", async () => {
    const t = await connected(
      ready(),
      answer({ status: "refused", reason: "paused", objectId: "replacement" }),
    );
    const page = t.fromPage(1);
    page({ type: "state", facts: facts("live") });
    t.latest().close();
    page({ type: "state", facts: facts("disconnected") });
    t.live.retry();
    await vi.waitFor(() => expect(t.live.state().phase).toBe("refused"));
    expect(liveMark(t.live.state())).toBe("readOnlyRefused");
    t.live.retry();
    expect(t.server.paths()).toEqual([OPEN, OPEN]);
  });

  it.each([facts("disconnected", 1), facts("quarantined")])(
    "only retries a paused page after a clean disconnect (received $status)",
    async (final) => {
      const t = await connected(
        ready(),
        answer({ status: "refused", reason: "paused", objectId: "obj-1" }),
        ready(),
      );
      const page = t.fromPage(1);
      page({ type: "state", facts: facts("live") });
      t.latest().close();
      t.live.retry();
      await vi.waitFor(() => expect(t.live.state().phase).toBe("refused"));
      expect(t.live.state().confirming).toBe(true);
      t.live.retry();
      expect(t.server.paths()).toEqual([OPEN, OPEN]);

      page({ type: "state", facts: final });
      expect(liveMark(t.live.state())).toBe(
        final.unsent ? "readOnlySetAside" : "readOnlyPausedReopen",
      );
      t.live.retry();
      expect(t.server.paths()).toEqual([OPEN, OPEN]);
    },
  );

  it("can open a fresh editor after a clean lineage change followed by a pause", async () => {
    const t = await connected(
      ready(),
      answer({ status: "refused", reason: "paused", objectId: "obj-1" }),
      ready(),
    );
    const page = t.fromPage(1);
    page({ type: "state", facts: facts("live") });
    t.latest().close();
    page({ type: "state", facts: { ...facts("quarantined"), reason: "lineage-replaced" } });
    await vi.waitFor(() => expect(t.live.state().phase).toBe("refused"));
    expect(liveMark(t.live.state())).toBe("readOnlyPaused");
    t.live.retry();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
    t.latest().open();
    t.fromPage(2)({ type: "state", facts: facts("live") });
    expect(liveMark(t.live.state())).toBe("saved");
  });

  it("accepts a final report while the retry is still opening", async () => {
    const t = await connected(ready(), ready());
    const first = t.fromPage(1);
    first({ type: "state", facts: facts("live", 1) });
    t.latest().close();
    t.live.retry();
    first({ type: "close" });
    expect(holdsForMutation(t.live.state())).toBe(true);
    first({ type: "state", facts: facts("disconnected") });
    expect(holdsForMutation(t.live.state())).toBe(false);
    await t.live.end();
  });

  it("waits for the latest editor after two drops even if the first editor reports clean", async () => {
    const t = await connected(ready(), ready());
    const first = t.fromPage(1);
    first({ type: "state", facts: facts("live") });
    t.latest().close();
    t.live.retry();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
    t.latest().open();
    expect(holdsForMutation(t.live.state())).toBe(true);
    const second = t.fromPage(2);
    second({ type: "close" });
    first({ type: "close" });
    first({ type: "state", facts: facts("disconnected") });
    expect(t.live.state()).toMatchObject({ phase: "lost", confirming: true });
    second({ type: "state", facts: facts("live") });
    expect(holdsForMutation(t.live.state())).toBe(true);
    second({ type: "state", facts: facts("disconnected", 1) });
    expect(holdsForMutation(t.live.state())).toBe(true);
    second({ type: "state", facts: facts("disconnected") });
    expect(holdsForMutation(t.live.state())).toBe(false);
  });

  it("reconnects the same page after a lost connection, with a new open and a new numbering", async () => {
    const t = await connected(ready(), ready());
    const page = t.fromPage(1);
    page({ type: "state", facts: facts("live", 1) });
    t.latest().onclose?.();
    expect(t.live.state()).toMatchObject({ phase: "lost", reason: "connection" });
    expect(t.posted.at(-1)).toMatchObject({ type: "lost", gen: 1 });
    // The page's report after the loss still arrives, on the lost connection's numbering.
    page({ type: "state", facts: facts("disconnected", 2) });
    expect(t.live.state().facts?.pendingUpdates).toBe(2);
    expect(holdsUnsent(t.live.state())).toBe(true);
    t.live.retry();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
    t.latest().open();
    expect(t.server.paths()).toEqual([OPEN, OPEN]);
    expect(t.posted.at(-1)).toMatchObject({ type: "connect", gen: 2, seq: 1 });
    // The text is still unsent until the new connection's provider says otherwise.
    expect(holdsUnsent(t.live.state())).toBe(true);
    page({ type: "close" });
    expect(t.live.state().phase).toBe("open");
  });

  it("never reconnects a provider that quarantined", async () => {
    const t = await connected();
    t.fromPage(1)({
      type: "state",
      facts: {
        status: "quarantined",
        reason: "foreign-ack-epoch",
        pendingUpdates: 1,
        unsent: true,
      },
    });
    expect(t.live.state()).toMatchObject({ phase: "refused", reason: "foreign-ack-epoch" });
    expect(t.latest().closed).toBe(true);
    expect(holdsUnsent(t.live.state())).toBe(true);
    t.live.retry();
    expect(t.server.paths()).toEqual([OPEN]);
  });
});
