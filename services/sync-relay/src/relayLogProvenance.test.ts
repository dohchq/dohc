import { afterEach, describe, expect, it } from "vitest";
import {
  assertChatAuthorship,
  assertClientLogProvenance,
  CANVAS_MOVE_ORIGIN_PREFIX,
  SHARE_MEMBER_ORIGIN_PREFIX,
  COLLECTION_CREATE_ORIGIN_PREFIX,
  COLLECTION_FILE_ORIGIN_PREFIX,
  PERSONAL_AGENT_ORIGIN_PREFIX,
  PERSONAL_COLLECTION_ORIGIN_PREFIX,
  PERSONAL_MESSAGE_ID_PREFIX,
  PERSONAL_THREAD_ID_PREFIX,
  SERVICE_HOST_ORIGIN_PREFIX,
  SHARED_REPLAY_ORIGIN_PREFIX,
} from "./relayLogInputs";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  jsonBody,
  request,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const RELAY_ORIGIN_PREFIXES = [
  CANVAS_MOVE_ORIGIN_PREFIX,
  SHARE_MEMBER_ORIGIN_PREFIX,
  COLLECTION_CREATE_ORIGIN_PREFIX,
  COLLECTION_FILE_ORIGIN_PREFIX,
  SHARED_REPLAY_ORIGIN_PREFIX,
  PERSONAL_AGENT_ORIGIN_PREFIX,
  PERSONAL_COLLECTION_ORIGIN_PREFIX,
];
const PERSONAL_AGENT = `p-${"a".repeat(26)}`;
const RELAY_AUTHORS = [
  // A live author snapshot's account or link holder is the relay's to admit.
  { kind: "human", humanId: "recipient", humanName: "Recipient" },
  { kind: "link", publicPrincipalId: "public-link", label: "Link editor" },
  { kind: "human", humanId: "forged", onBehalfOf: "owner" },
  { kind: "public", principalId: "forged", grantId: "grant" },
  { kind: "named", userId: "forged", grantId: "grant", grantGeneration: 1 },
  { kind: "link", grantId: "grant", grantGeneration: 1, principalId: "forged" },
  // Only the relay writes a personal agent's moments, from its own origin.
  { kind: "agent", agentId: PERSONAL_AGENT, onBehalfOf: "owner" },
  { kind: "agent", agentId: PERSONAL_AGENT, agentName: "Helper", onBehalfOf: "owner", depth: 0 },
  { kind: "future", grantId: "grant" },
  { kind: "unattributed", humanId: "forged" },
  { kind: "unattributed", label: "Owner" },
  "link",
  [],
];

const nativeMomentId = `moment-ydoc-${"a".repeat(64)}`;
const publicLiveAuthors = [
  { kind: "human", humanId: "recipient", humanName: "Recipient" },
  { kind: "link", publicPrincipalId: "public-link", label: "Link editor" },
  { kind: "human", humanId: "owner", humanName: "Owner" },
  { kind: "unattributed" },
  { kind: "agent", agentId: "agent", agentName: "Agent", onBehalfOf: "owner", depth: 1 },
];

describe("client log provenance", () => {
  it.each(["owner", "recipient"] as const)(
    "refuses an %s's chat op that takes a personal agent's ids or name",
    async (user) => {
      const storage = await testStorage();
      const handler = testHandler(storage);
      await claimWorkspace(handler, "owner", "workspace");
      const share = await createShare(handler, "owner", "workspace", {
        recipientUserId: "recipient",
        paths: ["poll"],
        access: "edit",
      });
      const url = user === "owner" ? "/sync/workspace/log" : `/sync/shares/${share}/log`;
      const post = {
        messageId: "m",
        threadId: "thread",
        body: "hi",
        authorKind: "human",
        authorUserId: user,
        createdAtMs: 1,
      };
      const forged = [
        {
          opKind: "chat.thread.create",
          payload: {
            threadId: `${PERSONAL_THREAD_ID_PREFIX}t`,
            channelWireId: "wire",
            title: "",
            createdAtMs: 1,
          },
        },
        {
          opKind: "chat.message.append",
          payload: { ...post, messageId: `${PERSONAL_MESSAGE_ID_PREFIX}m` },
        },
        {
          opKind: "chat.message.append",
          payload: { ...post, authorKind: "agent", authorAgentId: PERSONAL_AGENT },
        },
        {
          opKind: "chat.message.append",
          payload: { ...post, authorKind: "agent", authorAgentId: "p-helper" },
        },
      ];
      for (const op of forged) {
        const response = await handler(
          request(
            user,
            url,
            jsonBody({ originId: "device", ops: [{ originSeq: 0, recordedAtMs: 1, ...op }] }),
          ),
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "authorship_mismatch" });
      }
      expect(
        storage.fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 100 }).rows,
      ).toEqual([]);
      expect(() =>
        assertChatAuthorship(
          [
            {
              opKind: "chat.message.append",
              payload: { ...post, authorKind: "agent", authorAgentId: "helper" },
            },
          ],
          user,
        ),
      ).not.toThrow();
    },
  );
  it.each(["recipient"] as const)(
    "refuses an %s's resolution or live update that names a personal agent",
    async (user) => {
      const storage = await testStorage();
      const handler = testHandler(storage);
      await claimWorkspace(handler, "owner", "workspace");
      const share = await createShare(handler, "owner", "workspace", {
        recipientUserId: "recipient",
        paths: ["poll"],
        access: "edit",
      });
      const url = `/sync/shares/${share}/log`;
      const resolve = (agentId: string) => ({
        opKind: "conflict.resolve",
        payload: {
          effectContext: {
            author: { kind: "agent", agentId, onBehalfOf: "owner", agentRunId: null },
          },
        },
      });
      const agent = { actorKind: "agent", onBehalfOf: "owner", depth: 0 };
      const update = (attribution: object, actorOriginId?: string) => ({
        opKind: "ydoc.update",
        payload: { attribution, ...(actorOriginId ? { actorOriginId } : {}) },
      });
      const forged = [
        ["device", resolve(PERSONAL_AGENT)],
        ["device", update(agent, PERSONAL_AGENT)],
        [PERSONAL_AGENT, update(agent)],
      ] as const;
      for (const [originId, op] of forged) {
        expect(() =>
          assertClientLogProvenance(originId, [op], { deferMomentRefusal: true }),
        ).toThrow();
        const response = await handler(
          request(
            user,
            url,
            jsonBody({ originId, ops: [{ originSeq: 0, recordedAtMs: 1, ...op }] }),
          ),
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "authorship_mismatch" });
      }
      expect(
        storage.fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 100 }).rows,
      ).toEqual([]);
      for (const op of [resolve("helper"), update(agent, "helper")]) {
        expect(() =>
          assertClientLogProvenance("device", [op], { deferMomentRefusal: true }),
        ).not.toThrow();
      }
    },
  );
  it("lets only the service host's feed write from its reserved origins", () => {
    expect(() =>
      assertClientLogProvenance(`${SERVICE_HOST_ORIGIN_PREFIX}host`, [], { serviceHost: true }),
    ).not.toThrow();
    for (const origin of ["device", `${SHARE_MEMBER_ORIGIN_PREFIX}grant`]) {
      expect(() => assertClientLogProvenance(origin, [], { serviceHost: true })).toThrow();
    }
  });
  it("refuses client-stamped relay moments", () => {
    const agent = { kind: "agent", agentId: "agent", onBehalfOf: "owner" };
    for (const author of RELAY_AUTHORS) {
      expect(() =>
        assertClientLogProvenance("device", [
          { opKind: "moment.append", payload: { authors: [author] } },
        ]),
      ).toThrow();
      expect(() =>
        assertClientLogProvenance("device", [
          { opKind: "moment.append", payload: { authors: [agent, author] } },
        ]),
      ).toThrow();
    }
  });
  it("enforces the reservation and author boundary on owner and recipient uploads", async () => {
    const storage = await testStorage();
    const handler = testHandler(storage);
    await claimWorkspace(handler, "owner", "workspace");
    const share = await createShare(handler, "owner", "workspace", {
      recipientUserId: "recipient",
      paths: ["poll"],
      access: "edit",
    });
    const refusals = [
      ...RELAY_ORIGIN_PREFIXES.map(
        (prefix) => [{ originId: `${prefix}grant`, ops: [] }, 400, "bad_request"] as const,
      ),
      ...RELAY_AUTHORS.map(
        (author, index) =>
          [
            {
              originId: `device-${index}`,
              ops: [
                {
                  originSeq: 0,
                  opKind: "moment.append",
                  recordedAtMs: 1,
                  payload: { authors: [author] },
                },
              ],
            },
            403,
            "authorship_mismatch",
          ] as const,
      ),
      ...publicLiveAuthors
        .filter((author) => author.kind !== "agent" && author.kind !== "unattributed")
        .map(
          (author, index) =>
            [
              {
                originId: `native-device-${index}`,
                ops: [
                  {
                    originSeq: 0,
                    opKind: "moment.append",
                    recordedAtMs: 1,
                    payload: { momentId: nativeMomentId, authors: [author] },
                  },
                ],
              },
              403,
              "authorship_mismatch",
            ] as const,
        ),
    ];
    for (const [user, url] of [
      ["owner", "/sync/workspace/log"],
      ["recipient", `/sync/shares/${share}/log`],
    ]) {
      for (const [body, status, code] of refusals) {
        const response = await handler(request(user!, url!, jsonBody(body)));
        if (user === "owner" && code === "authorship_mismatch") {
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({
            currentMaxOriginSeq: 0,
            settlementRefusals: [{ originSeq: 0, reason: "authorship-mismatch" }],
          });
        } else {
          expect(response.status).toBe(status);
          expect(await response.json()).toMatchObject({ code });
        }
      }
    }
    const page = storage.fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 100 });
    expect(page.rows).toHaveLength(
      RELAY_AUTHORS.length +
        publicLiveAuthors.filter(
          (author) => author.kind !== "agent" && author.kind !== "unattributed",
        ).length,
    );
    expect(page.rows.every((row) => row.settlementAdmission?.status === "refused")).toBe(true);
    expect(page.rows.every((row) => !Object.hasOwn(JSON.parse(row.payloadJson), "authors"))).toBe(
      true,
    );
    const served = await handler(request("owner", "/sync/workspace/log?since=0&limit=100"));
    expect(served.status).toBe(200);
    const body = (await served.json()) as { ops: { payload: Record<string, unknown> }[] };
    expect(body.ops).toHaveLength(
      RELAY_AUTHORS.length +
        publicLiveAuthors.filter(
          (author) => author.kind !== "agent" && author.kind !== "unattributed",
        ).length,
    );
    expect(body.ops.every((op) => !Object.hasOwn(op.payload, "authors"))).toBe(true);
    const retry = await handler(
      request(
        "owner",
        "/sync/workspace/log",
        jsonBody({
          originId: "device-0",
          ops: [
            {
              originSeq: 0,
              opKind: "moment.append",
              recordedAtMs: 1,
              payload: { authors: [RELAY_AUTHORS[0]] },
            },
          ],
        }),
      ),
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ inserted: 0, skipped: 1, currentMaxOriginSeq: 0 });
  });
  it("accepts owner device settlement coverage without granting recipients moment writes", async () => {
    const storage = await testStorage();
    const handler = testHandler(storage);
    await claimWorkspace(handler, "owner", "workspace");
    const share = await createShare(handler, "owner", "workspace", {
      recipientUserId: "recipient",
      paths: ["poll"],
      access: "edit",
    });
    const snapshots = [
      [{ kind: "unattributed" }],
      [{ kind: "unattributed" }, { kind: "agent", agentId: "agent", onBehalfOf: "owner" }],
    ];
    for (const [originSeq, authors] of snapshots.entries()) {
      const response = await handler(
        request(
          "owner",
          "/sync/workspace/log",
          jsonBody({
            originId: "owner-device",
            ops: [
              {
                originSeq,
                opKind: "moment.append",
                recordedAtMs: 1,
                payload: { momentId: nativeMomentId, path: "poll/record.md", authors },
              },
            ],
          }),
        ),
      );
      expect(response.status).toBe(200);
      const recipient = await handler(
        request(
          "recipient",
          `/sync/shares/${share}/log`,
          jsonBody({
            originId: "recipient-device",
            ops: [
              {
                originSeq,
                opKind: "moment.append",
                recordedAtMs: 1,
                payload: { momentId: nativeMomentId, path: "poll/record.md", authors },
              },
            ],
          }),
        ),
      );
      expect(recipient.status).toBe(403);
      expect(await recipient.json()).toMatchObject({ code: "share_op_rejected" });
    }
    const rows = storage.fetchLogPage({
      workspaceId: "workspace",
      sinceRelaySeq: 0,
      limit: 100,
    }).rows;
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(JSON.parse(row.payloadJson).authors[0]).toEqual({ kind: "unattributed" });
  });
});
