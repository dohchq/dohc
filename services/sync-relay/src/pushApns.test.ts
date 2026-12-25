import { generateKeyPairSync, verify } from "node:crypto";
import {
  constants,
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
} from "node:http2";
import type { AddressInfo } from "node:net";
import { AGENT_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { accountDeletionIdentity } from "@dohc/workspace-auth/accountDeletion";
import { afterEach, expect, it, vi } from "vitest";
import { createApnsClient, type ApnsClient } from "./apnsClient";
import { apnsText } from "./apnsPayload";
import { readApnsConfig } from "./pushConfig";
import { APNS_PAUSE_MS, createPushSender } from "./pushSender";
import { initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  moment,
  putBlob,
  sequenced,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";

const TOPIC = "com.example.phone";
const KEY_ID = "KEY1234567";
const TEAM_ID = "TEAM123456";
const KEY_PATH = "/run/secrets/apns-key.p8";
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const apnsConfig = readApnsConfig(
  {
    DOHC_RELAY_APNS_TOPIC: TOPIC,
    DOHC_RELAY_APNS_ENVIRONMENTS: "sandbox",
    DOHC_RELAY_APNS_KEY_FILE: KEY_PATH,
    DOHC_RELAY_APNS_KEY_ID: KEY_ID,
    DOHC_RELAY_APNS_TEAM_ID: TEAM_ID,
  },
  () => PEM,
)!;
const SECRET_TEXT = "the gate code is 4417";
const tokenOf = (userId: string) => Buffer.from(userId).toString("hex").padEnd(64, "0");

interface ApnsRequest {
  headers: IncomingHttpHeaders;
  body: string;
}
interface ApnsAnswer {
  status: number;
  body?: Record<string, unknown>;
  // Cancel the stream after the headers, before any body.
  reset?: boolean;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeTestStorages();
});

/** A local HTTP/2 stand-in for Apple. `answer` decides each response, and may wait. */
async function fakeApns() {
  const requests: ApnsRequest[] = [];
  const waiters: Array<{ count: number; done: () => void }> = [];
  let answer: (request: ApnsRequest) => ApnsAnswer | Promise<ApnsAnswer> = () => ({
    status: 200,
  });
  const server: Http2Server = createServer();
  const sessions = new Set<ServerHttp2Session>();
  let connections = 0;
  server.on("session", (session) => {
    connections++;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", () => {});
    stream.on("end", () => {
      const request = { headers, body: Buffer.concat(chunks).toString() };
      requests.push(request);
      for (const waiter of waiters.filter((w) => requests.length >= w.count)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.done();
      }
      void Promise.resolve(answer(request)).then((reply) => {
        if (stream.destroyed || stream.closed) return;
        stream.respond({ ":status": reply.status });
        if (reply.reset)
          return stream.write('{"reason":"Unreg', () => stream.close(constants.NGHTTP2_CANCEL));
        stream.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy();
        server.close(() => resolve());
      }),
  );
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    get connections() {
      return connections;
    },
    answer(next: typeof answer) {
      answer = next;
    },
    received(count: number) {
      return requests.length >= count
        ? Promise.resolve()
        : new Promise<void>((done) => waiters.push({ count, done }));
    },
  };
}

/** Workspaces owned by each person, each with a team chat and the owner's phone, named for mentions. */
async function relay(people: Array<[string, string]> = [["owner", "Kim"]]) {
  const storage = (await testStorage({ apnsConfigured: true })) as StorageContext;
  const apple = await fakeApns();
  const append = (workspaceId: string, ops: ChatOp[], originId: string) =>
    storage.appendLogBatch({
      workspaceId,
      originId,
      ops: sequenced(ops, storage.maxOriginSeq(workspaceId, originId) + 1).map(
        ({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) }),
      ),
    });
  const generations = new Map<string, number>();
  const bind = (userId: string, name: string, token = tokenOf(userId)) => {
    const generation = storage.bindPushDevice({
      userId,
      sessionId: `${userId}-phone`,
      sessionExpiresAtMs: Date.now() + 1_000_000,
      token,
      environment: "sandbox",
      topic: TOPIC,
      accountName: name,
      nowMs: Date.now(),
    }).generation;
    generations.set(userId, generation);
    return generation;
  };
  for (const [userId, name] of people) {
    const workspaceId = `w-${userId}`;
    storage.workspaces.claim({ workspaceId, ownerUserId: userId, createdAtMs: 1 });
    append(
      workspaceId,
      [
        chatChannelCreate("team", {
          kind: "channel",
          name: "Team",
          type: "both",
          folderPath: "team",
        }),
        chatChannelCreate(AGENT_CHANNEL_WIRE_ID, { kind: "agent", name: "Claude" }),
        chatThreadCreate("team-thread", "team"),
        chatThreadCreate("other-thread", "team"),
        chatThreadCreate("agent-thread", AGENT_CHANNEL_WIRE_ID),
      ],
      userId,
    );
    bind(userId, name);
  }
  const clients: ApnsClient[] = [];
  const client = (now?: () => number) => {
    const made = createApnsClient(apnsConfig, {
      origins: { sandbox: apple.origin },
      ...(now ? { now } : {}),
    });
    clients.push(made);
    return made;
  };
  cleanups.push(async () => {
    await Promise.all(clients.map((made) => made.close()));
  });
  return {
    storage,
    apple,
    append,
    bind,
    generations,
    client,
    say(author: string, owner: string, messageId: string, threadId: string, body: string) {
      append(
        `w-${owner}`,
        [chatMessageAppend(messageId, threadId, body, { authorUserId: author })],
        author,
      );
    },
    agent(owner: string, messageId: string, threadId: string, name = "Claude") {
      append(
        `w-${owner}`,
        [
          chatMessageAppend(messageId, threadId, "Done.", {
            authorUserId: owner,
            authorKind: "agent",
            authorDisplayName: name,
          }),
        ],
        `${owner}-agent`,
      );
    },
    notice(owner: string, messageId: string, threadId: string) {
      storage.postNotice({
        noticeId: "agent-run:1",
        recipientUserId: owner,
        reach: { workspaceId: `w-${owner}` },
        kind: "agent-run",
        title: "Your agent finished",
        body: "",
        target: { thread: threadId, message: messageId },
        originInstallId: "install-a",
        senderUserId: owner,
        senderLabel: "Claude",
        nowMs: Date.now(),
      });
    },
    sender(options: Partial<Parameters<typeof createPushSender>[0]> = {}) {
      return createPushSender({
        storage,
        config: undefined,
        apns: client(),
        lookupAccountName: (userId) => (userId === "alice" ? "Alice" : "Someone"),
        sessionIsValid: async () => true,
        ...options,
      });
    },
    rows: () =>
      storage.db
        .prepare(
          "SELECT * FROM sync_relay_push_deliveries WHERE installation_id IS NULL ORDER BY rowid",
        )
        .all(),
    binding: (userId: string) =>
      storage.db
        .prepare(
          "SELECT generation FROM sync_relay_push_subscriptions WHERE kind = 'apns' AND account_user_id = ?",
        )
        .get(userId),
  };
}

const decodeJwt = (authorization: unknown) => {
  const [header, claims, signature] = String(authorization)
    .replace(/^bearer /u, "")
    .split(".");
  const valid = verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature!, "base64url"),
  );
  return {
    valid,
    header: JSON.parse(Buffer.from(header!, "base64url").toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims!, "base64url").toString()) as Record<string, unknown>,
  };
};

it("sends one alert with Apple's headers, a signed provider token, and only identifiers besides the alert", async () => {
  const f = await relay();
  f.say(
    "alice",
    "owner",
    "message",
    "team-thread",
    "@Kim see https://example.com/trip/secret?code=1 and @[docs/plan.md] and @[docs/.env.local]",
  );
  const before = Date.now();
  const sender = f.sender();
  expect(await sender.runOnce()).toBe(true);
  const after = Date.now();
  await sender.close();
  expect(f.apple.requests).toHaveLength(1);
  const [{ headers, body }] = f.apple.requests as [ApnsRequest];
  expect(headers).toMatchObject({
    ":method": "POST",
    ":path": `/3/device/${tokenOf("owner")}`,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-topic": TOPIC,
    "content-type": "application/json",
  });
  // Now + 60 s, well inside the delivery's 15 minutes.
  const expiration = Number(headers["apns-expiration"]);
  expect(expiration).toBeGreaterThanOrEqual(Math.floor((before + 60_000) / 1000));
  expect(expiration).toBeLessThanOrEqual(Math.floor((after + 60_000) / 1000));
  const collapse = String(headers["apns-collapse-id"]);
  expect(Buffer.byteLength(collapse)).toBeLessThanOrEqual(64);
  const jwt = decodeJwt(headers.authorization);
  expect(jwt.valid).toBe(true);
  expect(jwt.header).toEqual({ alg: "ES256", kid: KEY_ID });
  expect(jwt.claims).toEqual({ iss: TEAM_ID, iat: expect.any(Number) });

  const payload = JSON.parse(body) as Record<string, unknown>;
  const row = f.rows()[0]!;
  expect(payload).toEqual({
    aps: {
      alert: {
        title: "Alice mentioned you in Team",
        body: "@Kim see example.com and plan.md and a file",
      },
      sound: "default",
      "thread-id": collapse,
    },
    generation: f.generations.get("owner"),
    workspaceId: "w-owner",
    threadId: "team-thread",
    messageId: "message",
    deliveryId: row.delivery_id,
  });
  expect(row).toMatchObject({ state: "sent", attempts: 1 });
  // Nothing composed is kept.
  expect(
    JSON.stringify(f.storage.db.prepare("SELECT * FROM sync_relay_push_deliveries").all()),
  ).not.toContain("example.com");
});

const asks = (messageId: string, authorUserId = "owner"): ChatOp[] => [
  chatMessageAppend(messageId, "team-thread", "Tuesday or Friday, @Kim?", {
    authorUserId,
    authorKind: "agent",
    authorDisplayName: "Claude",
  }),
  decides(messageId, "open", 2),
];
const decides = (messageId: string, state: "open" | "resolved", atMs: number): ChatOp => ({
  opKind: "chat.decision.set",
  payload: { threadId: "team-thread", messageId, state, atMs },
});

it("keeps an open question's alert for the delivery's whole 15 minutes, apart from the chat's other alerts", async () => {
  const f = await relay();
  const from = Date.now();
  // Both wait to send, and the later message doesn't drop the question.
  f.append("w-owner", asks("question"), "owner-agent");
  f.say("alice", "owner", "later", "team-thread", "@Kim lunch?");
  const sender = f.sender();
  while (await sender.runOnce());
  await sender.close();
  const [question, later] = f.apple.requests.map(({ headers, body }) => ({
    messageId: (JSON.parse(body) as { messageId: string }).messageId,
    group: (JSON.parse(body) as { aps: Record<string, string> }).aps["thread-id"],
    replaces: headers["apns-collapse-id"],
    lastsS: Number(headers["apns-expiration"]) - Math.floor(from / 1000),
  }));
  expect(question).toMatchObject({ messageId: "question" });
  expect(question!.lastsS).toBeGreaterThanOrEqual(15 * 60 - 1);
  expect(question!.lastsS).toBeLessThanOrEqual(15 * 60 + 5);
  expect(later).toMatchObject({ messageId: "later", group: question!.group });
  expect(later!.lastsS).toBeLessThanOrEqual(65);
  expect(later!.replaces).not.toBe(question!.replaces);
  expect(f.rows().map((row) => row.state)).toEqual(["sent", "sent"]);
});

it("sends no alert for a question already answered, also when the answer comes as it is being sent", async () => {
  const f = await relay();
  f.append("w-owner", [...asks("early"), decides("early", "resolved", 3)], "owner-agent");
  const first = f.sender();
  await first.runOnce();
  await first.close();
  f.append("w-owner", asks("late"), "owner-agent");
  const second = f.sender({
    sessionIsValid: async () => {
      f.append("w-owner", [decides("late", "resolved", 3)], "owner");
      return true;
    },
  });
  await second.runOnce();
  await second.close();
  expect(f.apple.requests).toEqual([]);
  // The first was never queued.
  expect(f.rows().map((row) => [row.message_id, row.state])).toEqual([["late", "dropped"]]);
});

it("tries an open question again behind a newer alert, until it is answered", async () => {
  const f = await relay();
  f.append("w-owner", asks("question"), "owner-agent");
  let nowMs = Date.now();
  f.apple.answer(() => ({ status: 500 }));
  const sender = f.sender({ now: () => nowMs });
  const states = () => f.rows().map((row) => row.state);
  await sender.runOnce();
  f.say("alice", "owner", "later", "team-thread", "@Kim lunch?");
  nowMs += 10_000;
  await sender.runOnce();
  expect(states()).toEqual(["pending", "pending"]);
  f.append("w-owner", [decides("question", "resolved", 3)], "owner");
  nowMs += 60_000;
  f.apple.answer(() => ({ status: 200 }));
  while (await sender.runOnce());
  await sender.close();
  expect(states()).toEqual(["dropped", "sent"]);
});

it("treats a question from anyone but the owner's own agent as any other message", async () => {
  const f = await relay();
  // More than the owner's phone may have waiting.
  const many = Array.from({ length: 120 }, (_, n) => asks(`q-${n}`, "alice"));
  f.append("w-owner", many.flat(), "alice-agent");
  f.say("bob", "owner", "elsewhere", "other-thread", "@Kim hello");
  const from = Date.now();
  const sender = f.sender();
  while (await sender.runOnce());
  await sender.close();
  const sent = f.apple.requests.map(({ headers, body }) => ({
    messageId: (JSON.parse(body) as { messageId: string }).messageId,
    short: Number(headers["apns-expiration"]) <= Math.floor(from / 1000) + 65,
  }));
  expect(sent).toEqual([
    { messageId: "q-119", short: true },
    { messageId: "elsewhere", short: true },
  ]);
});

it("keeps an older alert that a question doesn't replace, and drops one an ordinary message does", async () => {
  const f = await relay();
  const sent = async () => {
    const before = f.apple.requests.length;
    const sender = f.sender();
    while (await sender.runOnce());
    await sender.close();
    return f.apple.requests
      .slice(before)
      .map(({ body }) => (JSON.parse(body) as { messageId: string }).messageId);
  };
  // Answered before its alert went, so it would leave the mention with none.
  f.say("alice", "owner", "mention", "team-thread", "@Kim lunch?");
  f.append("w-owner", [...asks("answered"), decides("answered", "resolved", 3)], "owner-agent");
  expect(await sent()).toEqual(["mention"]);

  f.say("alice", "owner", "older", "team-thread", "@Kim lunch?");
  f.agent("owner", "first", "agent-thread");
  f.agent("owner", "second", "agent-thread");
  f.say("alice", "owner", "newer", "team-thread", "@Kim dinner?");
  expect(await sent()).toEqual(["second", "newer"]);
});

it.each([
  ["with its answers in the same batch", 110, true],
  ["with its answers after it, though it filled every place", 100, false],
] as const)(
  "lets a backlog of answered questions hold up no other alert, %s",
  async (_, count, together) => {
    const f = await relay();
    const ids = Array.from({ length: count }, (_each, n) => `q-${n}`);
    const answers = ids.map((id) => decides(id, "resolved", 3));
    f.append(
      "w-owner",
      [...ids.flatMap((id) => asks(id)), ...(together ? answers : [])],
      "owner-agent",
    );
    if (!together) f.append("w-owner", answers, "owner");
    f.append("w-owner", asks("open"), "owner-agent");
    f.say("alice", "owner", "mention", "other-thread", "@Kim lunch?");
    const nowMs = Date.now();
    const sender = f.sender({ now: () => nowMs });
    while (await sender.runOnce());
    await sender.close();
    expect(
      f.apple.requests.map(({ body }) => (JSON.parse(body) as { messageId: string }).messageId),
    ).toEqual(["open", "mention"]);
  },
);

it("tries no alert again for a question answered while Apple had it", async () => {
  const f = await relay();
  f.append("w-owner", asks("question"), "owner-agent");
  f.apple.answer(() => {
    f.append("w-owner", [decides("question", "resolved", 3)], "owner");
    return { status: 500 };
  });
  const sender = f.sender();
  await sender.runOnce();
  await sender.close();
  expect(f.rows().map((row) => [row.state, row.attempts])).toEqual([["dropped", 1]]);
});

it("alerts for a question with more decisions than it reads as for any other message", async () => {
  const f = await relay();
  f.append("w-owner", asks("question"), "owner-agent");
  for (let batch = 0; batch < 3; batch += 1)
    f.append(
      "w-owner",
      Array.from({ length: 400 }, (_, n) => decides("question", "open", 3 + batch * 400 + n)),
      "alice",
    );
  const from = Date.now();
  const sender = f.sender();
  await sender.runOnce();
  await sender.close();
  const expiration = Number(f.apple.requests[0]!.headers["apns-expiration"]);
  expect(expiration).toBeLessThanOrEqual(Math.floor(from / 1000) + 65);
});

it("counts a decision only in the thread that holds the question", async () => {
  const f = await relay();
  const [message] = asks("question");
  const elsewhere = decides("question", "resolved", 3);
  elsewhere.payload = { ...elsewhere.payload, threadId: "other-thread" };
  f.append("w-owner", [message!, elsewhere], "owner-agent");
  const from = Date.now();
  const sender = f.sender();
  await sender.runOnce();
  expect(f.apple.requests).toHaveLength(1);
  const expiration = Number(f.apple.requests[0]!.headers["apns-expiration"]);
  expect(expiration).toBeLessThanOrEqual(Math.floor(from / 1000) + 65);

  // So the chat's next message replaces it while it waits.
  const [waiting] = asks("waiting");
  const other = decides("waiting", "open", 3);
  other.payload = { ...other.payload, threadId: "other-thread" };
  f.append("w-owner", [waiting!, other], "owner-agent");
  f.say("alice", "owner", "newer", "team-thread", "@Kim dinner?");
  while (await sender.runOnce());
  await sender.close();
  expect(f.rows().map((row) => [row.message_id, row.state])).toEqual([
    ["question", "sent"],
    ["waiting", "dropped"],
    ["newer", "sent"],
  ]);
});

it("counts a decision that reached the log before its question", async () => {
  const f = await relay();
  const [message, open] = asks("question");
  f.append("w-owner", [open!, message!], "owner-agent");
  f.say("alice", "owner", "later", "team-thread", "@Kim lunch?");
  const from = Date.now();
  const sender = f.sender();
  while (await sender.runOnce());
  await sender.close();
  expect(f.rows().map((row) => [row.message_id, row.state])).toEqual([
    ["question", "sent"],
    ["later", "sent"],
  ]);
  const expiration = Number(f.apple.requests[0]!.headers["apns-expiration"]);
  expect(expiration).toBeGreaterThanOrEqual(Math.floor(from / 1000) + 15 * 60 - 1);
});

it("lets a newer message replace a question the owner's automation asked", async () => {
  const f = await relay();
  const question = asks("question");
  question[0]!.payload = { ...question[0]!.payload, authorKind: "automation" };
  f.append("w-owner", question, "owner-agent");
  f.say("alice", "owner", "later", "team-thread", "@Kim lunch?");
  expect(f.rows().map((row) => [row.message_id, row.state])).toEqual([
    ["question", "dropped"],
    ["later", "pending"],
  ]);
});

it("offers Reply only in the alert of the owner's own agent's open text question, with its words shown", async () => {
  const f = await relay();
  const category = async (messageId: string) => {
    const sender = f.sender();
    while (await sender.runOnce());
    await sender.close();
    const sent = JSON.parse(f.apple.requests.at(-1)!.body) as {
      aps: { category?: string };
      messageId: string;
    };
    expect(sent.messageId).toBe(messageId);
    return sent.aps.category;
  };
  f.append("w-owner", asks("text"), "owner-agent");
  expect(await category("text")).toBe("dohc.question");
  const [message, open] = asks("poll");
  open!.payload = { ...open!.payload, options: ["Tuesday", "Friday"] };
  f.append("w-owner", [message!, open!], "owner-agent");
  expect(await category("poll")).toBeUndefined();
  f.append("w-owner", asks("hers", "alice"), "alice-agent");
  expect(await category("hers")).toBeUndefined();
  f.agent("owner", "said", "agent-thread");
  expect(await category("said")).toBeUndefined();
  f.storage.updatePushNotificationPreferences({
    userId: "owner",
    sessionId: "owner-phone",
    patch: { showPreviews: false },
    nowMs: Date.now(),
  });
  f.append("w-owner", asks("hidden"), "owner-agent");
  expect(await category("hidden")).toBeUndefined();
});

it.each(["answered", "open"])(
  "sends no alert for an %s question from before a restore",
  async (state) => {
    const f = await relay();
    f.append("w-owner", asks("question"), "owner-agent");
    if (state === "answered") f.append("w-owner", [decides("question", "resolved", 3)], "owner");
    expect(
      f.storage.rotateWorkspaceIdentity({
        workspaceId: "w-owner",
        ownerUserId: "owner",
        replicationEpoch: "epoch-2",
        streamIdentity: "stream-2",
        rotatedAtMs: Date.now(),
      }),
    ).toBe("rotated");
    const sender = f.sender();
    await sender.runOnce();
    await sender.close();
    expect(f.apple.requests).toEqual([]);
    expect(f.rows().map((row) => row.state)).toEqual(["dropped"]);
  },
);

type Stage = "provider token and connection" | "name lookup" | "session check";
type Change = (f: Awaited<ReturnType<typeof relay>>) => void | Promise<void>;
const changes: Array<[string, Change]> = [
  [
    "Show on phone turns off",
    (f) => {
      f.storage.setShowOnPhone({
        userId: "owner",
        workspaceId: "w-owner",
        showOnPhone: false,
      });
    },
  ],
  [
    "the workspace is being deleted",
    (f) => {
      initializeAccountDeletion(f.storage, "account-deletion-key-at-least-32-bytes");
      f.storage.db
        .prepare("INSERT INTO sync_relay_deleted_workspaces VALUES (?)")
        .run(
          accountDeletionIdentity("account-deletion-key-at-least-32-bytes", "workspace:w-owner"),
        );
    },
  ],
  [
    "an earlier server let the chat's file move to a hidden path",
    (f) => {
      f.append(
        "w-owner",
        [
          moment("docs/.env.local", "plan", {
            objectId: "plan",
            operation: "rename",
            beforePath: "docs/plan.md",
            beforeContent: "plan",
          }),
        ],
        "owner",
      );
      f.storage.db.exec(`DELETE FROM sync_relay_refused_changes;
        UPDATE sync_relay_object_paths SET path = NULL WHERE object_id = 'plan'`);
    },
  ],
];
const stages: Stage[] = ["provider token and connection", "name lookup", "session check"];

// Each change lands in one stage, so every stage and every change is checked once.
it.each(
  changes.map(([name, change], index) => [stages[index % stages.length]!, name, change] as const),
)("sends nothing when, during the %s, %s", async (stage, _name, change) => {
  const f = await relay();
  await putBlob(testHandler(f.storage), "owner", "w-owner", "plan");
  f.append(
    "w-owner",
    [
      moment("docs/plan.md", "plan", { objectId: "plan" }),
      chatThreadCreate("file-thread", "", {
        channelWireId: null,
        channelSlug: null,
        linkedObjectId: "plan",
        linkedAtMs: 2,
      }),
    ],
    "owner",
  );
  f.say("alice", "owner", "message", "file-thread", `@Kim ${SECRET_TEXT}`);
  expect(f.rows()).toHaveLength(1);
  const apns = f.client();
  const sender = f.sender({
    apns: {
      config: apns.config,
      async open(environment, signal) {
        if (stage === "provider token and connection") await change(f);
        return apns.open(environment, signal);
      },
      forgetToken: () => apns.forgetToken(),
      close: () => apns.close(),
    },
    async lookupAccountName() {
      if (stage === "name lookup") await change(f);
      return "Alice";
    },
    async sessionIsValid() {
      if (stage === "session check") await change(f);
      return true;
    },
  });
  await sender.runOnce();
  await sender.close();
  expect(f.apple.requests).toEqual([]);
  expect(f.rows().filter((row) => row.state !== "dropped")).toEqual([]);
});

it("sends nothing when the session check finds the sign-in revoked", async () => {
  const f = await relay();
  f.say("alice", "owner", "message", "team-thread", "@Kim hi");
  const sessionIsValid = vi.fn(async () => false);
  const sender = f.sender({ sessionIsValid });
  await sender.runOnce();
  await sender.close();
  expect(sessionIsValid).toHaveBeenCalledWith(
    expect.objectContaining({ userId: "owner", sessionId: "owner-phone" }),
    expect.any(AbortSignal),
  );
  expect(f.apple.requests).toEqual([]);
  expect(f.rows()).toEqual([expect.objectContaining({ state: "dropped" })]);
});

it("pauses phone alerts for 20 minutes on a 403, spending no attempt and keeping the token", async () => {
  const f = await relay();
  f.say("alice", "owner", "first", "team-thread", "@Kim one");
  f.say("alice", "owner", "second", "other-thread", "@Kim two");
  f.apple.answer(() => ({ status: 403, body: { reason: "InvalidProviderToken" } }));
  const onApnsRefused = vi.fn();
  const onError = vi.fn();
  const start = Date.now();
  const sender = f.sender({ onApnsRefused, onError });
  expect(await sender.runOnce()).toBe(true);
  expect(onApnsRefused).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  const paused = f.rows().find((row) => row.message_id === "first")!;
  expect(paused).toMatchObject({ state: "pending", attempts: 0, lease_token: null });
  expect(Number(paused.available_at_ms)).toBeGreaterThanOrEqual(start + APNS_PAUSE_MS);
  // The other alert waits too, and nothing else reaches Apple.
  expect(await sender.runOnce()).toBe(false);
  await sender.close();
  expect(f.apple.requests).toHaveLength(1);
  expect(f.rows().every((row) => row.state === "pending")).toBe(true);
  expect(f.binding("owner")).toEqual({ generation: f.generations.get("owner") });
});

it.each([
  ["registered before Apple's timestamp", 1, false],
  ["registered again after Apple's timestamp", -1, true],
] as const)("on a 410, ends only that generation if it was %s", async (_name, sign, kept) => {
  const f = await relay([
    ["owner", "Kim"],
    ["ben", "Ben"],
  ]);
  f.say("alice", "owner", "message", "team-thread", "@Kim hi");
  const registeredAt = Number(
    f.storage.db
      .prepare(
        "SELECT updated_at_ms FROM sync_relay_push_subscriptions WHERE account_user_id = 'owner'",
      )
      .get()!.updated_at_ms,
  );
  f.apple.answer(() => ({
    status: 410,
    body: { reason: "Unregistered", timestamp: registeredAt + sign * 1000 },
  }));
  const sender = f.sender();
  await sender.runOnce();
  await sender.close();
  expect(f.binding("owner")).toEqual(kept ? { generation: f.generations.get("owner") } : undefined);
  expect(f.binding("ben")).toEqual({ generation: f.generations.get("ben") });
});

it("keeps tokens, provider tokens, the key, and message text out of every log and error", async () => {
  const f = await relay();
  const logged: unknown[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(...args));
  const onError = vi.fn((...args: unknown[]) => logged.push(...args));
  const onApnsRefused = vi.fn((...args: unknown[]) => logged.push(...args));
  const answers: ApnsAnswer[] = [
    { status: 403, body: { reason: "InvalidProviderToken" } },
    { status: 500, body: { reason: "InternalServerError" } },
    { status: 410, body: { reason: "Unregistered", timestamp: Date.now() + 60_000 } },
  ];
  for (const [index, reply] of answers.entries()) {
    f.append("w-owner", [chatThreadCreate(`t${index}`, "team")], "owner");
    f.say("alice", "owner", `m${index}`, `t${index}`, `@Kim ${SECRET_TEXT}`);
    f.apple.answer(() => reply);
    const sender = f.sender({ onError, onApnsRefused });
    await sender.runOnce();
    await sender.close();
  }
  // A send that never gets an answer, and a connection that fails.
  const client = createApnsClient(apnsConfig, { origins: { sandbox: "http://127.0.0.1:1" } });
  const failed = await client.open("sandbox", new AbortController().signal).catch((error) => error);
  await client.close();
  logged.push(failed);
  expect(onError.mock.calls.every((call) => call.length === 0)).toBe(true);
  expect(onApnsRefused.mock.calls.every((call) => call.length === 0)).toBe(true);
  const authorization = String(f.apple.requests[0]?.headers.authorization);
  const text = logged
    .map((entry) => (entry instanceof Error ? `${entry.message}\n${entry.stack}` : String(entry)))
    .join("\n");
  for (const secret of [
    tokenOf("owner"),
    authorization.replace(/^bearer /u, ""),
    PEM.split("\n")[1]!,
    SECRET_TEXT,
    KEY_PATH,
  ])
    expect(text).not.toContain(secret);
});

it("cleans lock-screen text: file names unless hidden, hosts only, no Markdown targets or control characters", () => {
  const work = `@[work:${"a".repeat(43)}]`;
  expect(
    apnsText(
      `# Plan\n**Read** [the doc](https://docs.example.com/x/y?k=1) ![map](/blob/abc) ${work} ` +
        "and @[notes/trip.md] or @[docs/.env.local]; join example.org/l/AbCdEfGh /l/AbCdEfGh12 " +
        "mail ana@mail.example.com a\u0000b\u202ec\u200bd <script>",
    ),
  ).toBe(
    "Plan Read the doc map a link and trip.md or a file; join example.org a link mail mail.example.com a b c d script",
  );
  expect(apnsText("broken @[unclosed and more")).toBe("broken a file");
  expect(apnsText("lone \uD800 surrogate")).toBe("lone \uFFFD surrogate");
});
