import { describe, expect, it, vi } from "vitest";
import type { Answer } from "../server/testServer";
import { incoming, outgoing, toBase64, type ToPage } from "./liveBridge";
import {
  answer,
  facts,
  liveLimits,
  liveServer,
  OPEN,
  pageSide,
  ready,
  TICKET,
  TOKEN,
} from "./liveFixtures";
import { createPageLive, holdsUnsent, liveMark } from "./pageLive";

function setup(...answers: Answer[]) {
  const t = liveServer(...answers);
  const posted: ToPage[] = [];
  const live = createPageLive({
    client: t.client,
    workspaceId: "ws-1",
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

  it("closes the connection when the page falls behind the window, never dropping a frame", async () => {
    const t = await connected(ready(liveLimits({ frames: 2 })));
    t.latest().frame(1);
    t.latest().frame(2);
    t.latest().frame(3);
    expect(t.posted.filter((message) => message.type === "frame")).toHaveLength(2);
    expect(t.latest().closed).toBe(true);
    expect(t.live.state()).toMatchObject({ phase: "lost", reason: "bridge-full" });
    expect(t.posted.at(-1)).toMatchObject({ type: "lost" });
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
  it("keeps the widget identity when reconnecting a live editor", async () => {
    const { client, sockets, latest, server } = liveServer(
      ready(),
      answer({
        status: "ready",
        objectId: "replacement",
        lineageClaimId: "claim-2",
        ticket: TICKET,
        editorLimits: liveLimits(),
      }),
    );
    const live = createPageLive({
      client,
      workspaceId: "ws-1",
      path: "note.md",
      expectedObjectId: "obj-1",
      post: () => undefined,
    });
    live.start();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    latest().open();
    latest().onclose?.();
    live.retry();
    await vi.waitFor(() => expect(live.state().phase).toBe("refused"));
    expect(server.calls[1]?.body).toEqual({ path: "note.md", expectedObjectId: "obj-1" });
    expect(sockets).toHaveLength(1);
  });

  it("does not connect a widget to a replacement page at the same path", async () => {
    const { client, server, sockets } = liveServer(ready());
    const live = createPageLive({
      client,
      workspaceId: "ws-1",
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

  it("opens a joined member's named live socket and passes named:<grantId> to the web view without leaking ticket or session", async () => {
    const SESSION = "AbCdEf123456";
    const namedReady = answer({
      status: "ready",
      mode: "named",
      session: SESSION,
      liveWorkspaceId: "named:grant-42",
      objectId: "obj-1",
      lineageClaimId: "claim-1",
      ticket: TICKET,
      expiresAtMs: 1,
      editorLimits: liveLimits(),
    });
    const t = await connected(namedReady);
    const [opened] = t.sockets;
    expect(opened!.url).toBe(`wss://dohc.example.com/sync/live/phone?session=${SESSION}`);
    expect(opened!.protocols).toEqual(["dohc-live-v1", `dohc-live-ticket.${TICKET}`]);
    expect(opened!.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
    expect(t.posted[0]).toMatchObject({
      type: "connect",
      gen: 1,
      seq: 1,
      workspaceId: "named:grant-42",
      objectId: "obj-1",
    });
    const everything = JSON.stringify(t.posted);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(TICKET);
    expect(everything).not.toContain(SESSION);
  });

  it("rejects malformed named or mixed owner PageOpen payloads as invalid", async () => {
    const base = {
      status: "ready",
      objectId: "obj-1",
      lineageClaimId: "claim-1",
      ticket: TICKET,
      expiresAtMs: 1,
      editorLimits: liveLimits(),
    };
    for (const bad of [
      answer({ ...base, mode: "named", session: "short", liveWorkspaceId: "named:grant-1" }),
      answer({ ...base, mode: "named", session: "AbCdEf123456", liveWorkspaceId: "ws-1" }),
      answer({ ...base, mode: "named", session: "AbCdEf123456" }),
      answer({ ...base, mode: "owner", session: "AbCdEf123456" }),
      answer({ ...base, liveWorkspaceId: "named:grant-1" }),
    ]) {
      const t = setup(bad);
      t.live.start();
      await vi.waitFor(() => expect(t.live.state().phase).toBe("lost"));
      expect(t.live.state().reason).toBe("invalid");
      expect(t.sockets).toEqual([]);
    }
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

  it("stays stopped when the note's lineage was replaced with typing unsent", async () => {
    const t = await connected(ready(), ready());
    t.fromPage(1)({
      type: "state",
      facts: { status: "quarantined", reason: "lineage-replaced", pendingUpdates: 1, unsent: true },
    });
    expect(t.live.state()).toMatchObject({ phase: "refused", reason: "lineage-replaced" });
    expect(holdsUnsent(t.live.state())).toBe(true);
    t.live.retry();
    expect(t.server.paths()).toEqual([OPEN]);
  });

  it("closes the socket when the sign-in ends", async () => {
    const t = await connected();
    t.signIn.abort();
    expect(t.latest().closed).toBe(true);
    expect(t.live.state().phase).toBe("lost");
  });
});
