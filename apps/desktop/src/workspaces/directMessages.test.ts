import { describe, expect, it } from "vitest";
import type { DirectConversation, DirectMessage } from "@dohc/security-contract/direct-messages";
import { DIRECT_INACTIVE_MESSAGE } from "../ipc/directMessageOperations";
import { ipcWireError, readError } from "../ipc/errorWords";
import { createDirectMessages, DirectMessageError, directScope } from "./directMessages";

interface Account {
  relayUrl?: string;
  userId: string;
  token?: string;
}

const message = (seq: number, body = `m${seq}`, authorId = "bob"): DirectMessage => ({
  seq,
  messageId: `id-${seq}`,
  authorId,
  authorName: "Bob",
  body,
  createdAtMs: seq * 1000,
});
const conversation = (last: DirectMessage, unread = 1): DirectConversation => ({
  conversationId: "c1",
  person: { personId: "bob", name: "Bob", blocked: false },
  last,
  unread,
});

function harness(
  options: {
    account?: Account | null;
    retryMs?: number;
    credentials?: () => Promise<Account | null>;
  } = {},
) {
  let account: Account | null =
    options.account === undefined
      ? { relayUrl: "https://relay.test", userId: "ann" }
      : options.account;
  let offline = false;
  const routes = new Map<string, () => Response | Promise<Response>>();
  const requests: string[] = [];
  const tokens: string[] = [];
  let changes = 0;
  let listedChanges = 0;
  let held: Promise<void> | null = null;
  let nextRead: "reject" | "signed-out" | null = null;
  const servers: string[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const service = createDirectMessages<Account>({
    credentials:
      options.credentials ??
      (async () => {
        await held;
        const once = nextRead;
        nextRead = null;
        if (once === "reject") throw new Error("the keychain did not answer");
        return once === "signed-out" ? null : account;
      }),
    relayResponse: async (credentials, path, init) => {
      requests.push(`${init.method ?? "GET"} ${path}`);
      servers.push(credentials.relayUrl ?? "");
      signals.push(init.signal);
      tokens.push(credentials.token ?? "");
      if (offline) throw new TypeError("fetch failed");
      // Like a server, answer on a later turn so a follow loop yields.
      await new Promise((resolve) => setTimeout(resolve, 1));
      const route = routes.get(path.split("?")[0]!);
      if (!route) return Response.json({ error: "not found" }, { status: 404 });
      return route();
    },
    changed: () => {
      changes += 1;
    },
    listedChanged: () => {
      listedChanges += 1;
    },
    retryMs: options.retryMs ?? 1,
  });
  return {
    service,
    routes,
    requests,
    /** The server each request went to. */
    servers,
    signals,
    tokens,
    /** Holds every credential read until the returned function runs. */
    holdCredentials: () => {
      let release = () => {};
      held = new Promise<void>((resolve) => {
        release = () => {
          held = null;
          resolve();
        };
      });
      return release;
    },
    /** The next credential read rejects, as when the keychain fails once, or finds nobody signed in. */
    nextCredentials: (how: "reject" | "signed-out") => {
      nextRead = how;
    },
    changes: () => changes,
    listedChanges: () => listedChanges,
    goOffline: () => {
      offline = true;
    },
    goOnline: () => {
      offline = false;
    },
    signInAs: (next: Account | null) => {
      account = next;
    },
  };
}

/** The account a window's list names, as main gives it. */
const viewer = (userId: string, relayUrl = "https://relay.test") => ({
  viewerId: userId,
  scope: directScope({ relayUrl, userId }),
});
const ANN = viewer("ann");

describe("direct messages for the signed-in account", () => {
  it("refuses a call that names an account no longer signed in, before it reaches the server", async () => {
    const h = harness();
    h.routes.set("/sync/direct/send", () => Response.json({ conversationId: "c1", seq: 1 }));
    // The window read Ann's list, then the account changed to Cat before its calls arrived.
    h.signInAs({ relayUrl: "https://relay.test", userId: "cat" });
    const calls = [
      h.service.send({
        viewer: ANN,
        conversationId: "c1",
        messageId: "m1",
        body: "for Ann's friend",
      }),
      h.service.history(ANN, "c1"),
      h.service.read(ANN, "c1", 1),
      h.service.block(ANN, "c1", true),
      h.service.resolve("ann", {
        person: { workspaceId: "w", memberId: "owner" },
        admitted: { relayUrl: "https://relay.test", userId: "ann" },
        assertCurrent: () => {},
      }),
    ];
    for (const call of calls) await expect(call).rejects.toMatchObject({ failure: "refused" });
    expect(h.requests).toEqual([]);
    // The account that is signed in still acts.
    expect(
      await h.service.send({
        viewer: viewer("cat"),
        conversationId: "c1",
        messageId: "m2",
        body: "hi",
      }),
    ).toEqual({ conversationId: "c1", seq: 1 });
  });

  it("sends a member pick only to the server main admitted it on", async () => {
    const h = harness();
    h.routes.set("/sync/direct/send", () => Response.json({ conversationId: "c1", seq: 1 }));
    const pick = {
      person: { workspaceId: "w", memberId: "owner" },
      admitted: { relayUrl: "https://relay.test", userId: "ann" },
      assertCurrent: () => {},
    };
    // Main admitted the pick for Ann on one server. Before the send read the
    // account, Ann signed in on another server that has the same ids.
    h.signInAs({ relayUrl: "https://other.test", userId: "ann" });
    await expect(
      h.service.send({
        viewerId: "ann",
        pick,
        messageId: "m1",
        body: "for the first server's owner",
      }),
    ).rejects.toMatchObject({ failure: "refused" });
    await expect(h.service.resolve("ann", pick)).rejects.toMatchObject({ failure: "refused" });
    expect(h.requests).toEqual([]);
    h.signInAs({ relayUrl: "https://relay.test", userId: "ann" });
    await expect(
      h.service.send({ viewerId: "ann", pick, messageId: "m2", body: "hi" }),
    ).resolves.toEqual({
      conversationId: "c1",
      seq: 1,
    });
    // The conversation that send started goes on, as the account the window's list named.
    await expect(
      h.service.send({ viewer: ANN, conversationId: "c1", messageId: "m3", body: "again" }),
    ).resolves.toEqual({ conversationId: "c1", seq: 1 });
    expect(h.requests).toEqual(["POST /sync/direct/send", "POST /sync/direct/send"]);
  });

  it("sends no member pick once its window changed workspaces while the account was read", async () => {
    const h = harness();
    h.routes.set("/sync/direct/send", () => Response.json({ conversationId: "c1", seq: 1 }));
    h.routes.set("/sync/direct/resolve", () =>
      Response.json({
        conversationId: null,
        person: { personId: "bob", name: "Bob", blocked: false },
      }),
    );
    let current = true;
    const pick = {
      person: { workspaceId: "w", memberId: "owner" },
      admitted: { relayUrl: "https://relay.test", userId: "ann" },
      // What main passes: the operation's own check, which throws once the window left the workspace.
      assertCurrent: () => {
        if (!current) throw new Error(DIRECT_INACTIVE_MESSAGE);
      },
    };
    const release = h.holdCredentials();
    const sending = h.service.send({
      viewerId: "ann",
      pick,
      messageId: "m1",
      body: "for the old workspace",
    });
    const resolving = h.service.resolve("ann", pick);
    current = false;
    release();
    await expect(sending).rejects.toThrow(DIRECT_INACTIVE_MESSAGE);
    await expect(resolving).rejects.toThrow(DIRECT_INACTIVE_MESSAGE);
    expect(h.requests).toEqual([]);
    // A window still on its workspace sends as before.
    current = true;
    await expect(
      h.service.send({ viewerId: "ann", pick, messageId: "m2", body: "hi" }),
    ).resolves.toEqual({
      conversationId: "c1",
      seq: 1,
    });
  });

  it("acts in a conversation only on the server whose list named it, even where another lists the same ids", async () => {
    const h = harness();
    h.routes.set("/sync/direct/conversations", () =>
      Response.json({ revision: 1, conversations: [conversation(message(1))] }),
    );
    h.routes.set("/sync/direct/send", () => Response.json({ conversationId: "c1", seq: 2 }));
    h.routes.set("/sync/direct/conversations/c1/messages", () =>
      Response.json({ conversationId: "c1", messages: [message(1)], more: false }),
    );
    h.routes.set("/sync/direct/conversations/c1/read", () => Response.json({ ok: true }));
    h.routes.set("/sync/direct/conversations/c1/block", () => Response.json({ ok: true }));
    // Both servers have Ann and c1, as when one server's store was copied to the other.
    const first = await h.service.list();
    h.signInAs({ relayUrl: "https://other.test", userId: "ann" });
    const second = await h.service.list();
    expect(second.conversations.map((entry) => entry.conversationId)).toEqual(["c1"]);
    const listed = h.servers.length;
    // An old window, or a notice's Try again, still carries the first server's list.
    const calls = [
      h.service.send({
        viewer: first,
        conversationId: "c1",
        messageId: "m1",
        body: "for the first server",
      }),
      h.service.history(first, "c1"),
      h.service.read(first, "c1", 1),
      h.service.block(first, "c1", true),
    ];
    for (const call of calls)
      await expect(call).rejects.toMatchObject({
        failure: "refused",
        message: "You signed in as someone else. Open Chats again to see their direct messages.",
      });
    expect(h.servers.slice(listed)).toEqual([]);
    // The second server's own list acts there.
    await expect(
      h.service.send({ viewer: second, conversationId: "c1", messageId: "m2", body: "hi" }),
    ).resolves.toEqual({ conversationId: "c1", seq: 2 });
    await h.service.history(second, "c1");
    await h.service.read(second, "c1", 1);
    await h.service.block(second, "c1", true);
    expect(h.servers.slice(listed)).toEqual(Array(4).fill("https://other.test"));
  });

  it("refuses a file link before it reaches the server, with no Try again", async () => {
    const h = harness();
    h.routes.set("/sync/direct/send", () => Response.json({ conversationId: "c1", seq: 1 }));
    const refused = await h.service
      .send({
        viewer: ANN,
        conversationId: "c1",
        messageId: "m1",
        body: "Read @[notes/private.md]",
      })
      .then(
        () => null,
        (cause: unknown) => cause,
      );
    expect(refused).toBeInstanceOf(DirectMessageError);
    const afterIpc = readError(
      new Error(
        `Error invoking remote method 'desktop:direct-send': ${String(ipcWireError(refused))}`,
      ),
    );
    expect(afterIpc).toMatchObject({
      words: "Files can't be linked in a direct message.",
      canRetry: false,
    });
    expect(h.requests).toEqual([]);
    await expect(
      h.service.send({
        viewerId: "ann",
        pick: {
          person: { workspaceId: "w", memberId: "bob" },
          admitted: { relayUrl: "https://relay.test", userId: "ann" },
          assertCurrent: () => {},
        },
        messageId: "m2",
        body: "Hello Bob",
      }),
    ).resolves.toEqual({ conversationId: "c1", seq: 1 });
    expect(h.requests).toEqual(["POST /sync/direct/send"]);
  });
});
