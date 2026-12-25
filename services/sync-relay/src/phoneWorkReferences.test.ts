import { currentAccountFeedCursor } from "./accountFeed";
import { canvasReferences } from "./phoneWorkReferences";
import { afterEach, describe, expect, it } from "vitest";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { saveAccountName } from "./storage/accountNames";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  denialBytes,
  json,
  jsonBody,
  moment,
  putBlob,
  request,
  resetOpSeq,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";

afterEach(() => {
  resetOpSeq();
  return closeTestStorages();
});

const ws = "trip";
const refs = {
  plan: "A".repeat(43),
  secret: "B".repeat(43),
  thread: "C".repeat(43),
  message: "D".repeat(43),
  elsewhere: "E".repeat(43),
  env: "F".repeat(43),
  chat: "G".repeat(43),
  tasks: "H".repeat(43),
  app: "I".repeat(43),
  draft: "J".repeat(43),
  unknown: "Z".repeat(43),
} as const;

const resolve: ResolveAccountSession = async (req) => {
  const match = /^Bearer session:([\w-]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: "phone",
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  } satisfies AccountSession;
};

const ask = (workspaceId: string, userId: string, args: unknown) =>
  new Request(`http://relay.test/sync/${workspaceId}/ops/workReferences`, {
    method: "POST",
    headers: { authorization: `Bearer session:${userId}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });

async function fixture() {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, { resolvePhoneCapableAccountSession: resolve });
  for (const workspaceId of [ws, "notes"]) await claimWorkspace(h, "ana", workspaceId);
  for (const [path, objectId, versionId = "main"] of [
    ["docs/plan.md", "plan"],
    ["private/secret.md", "secret"],
    ["docs/.env", "env"],
    ["docs/Tasks/collection.yaml", "tasks"],
    ["apps/trip/app.json", "app"],
    ["docs/draft.md", "draft", "draft"],
  ] as const) {
    await putBlob(h, "ana", ws, path);
    await appendLog(h, "ana", ws, [moment(path, path, { objectId, versionId })]);
  }
  await appendLog(
    h,
    "ana",
    ws,
    sequenced([
      chatChannelCreate("group", { type: "both", folderPath: "docs" }),
      chatThreadCreate("thread", "group"),
      chatMessageAppend("message", "thread", "Plan", { authorUserId: "ana" }),
    ]),
    { originId: "chat-device" },
  );
  await putBlob(h, "ana", "notes", "Elsewhere");
  await appendLog(
    h,
    "ana",
    "notes",
    [moment("docs/plan.md", "Elsewhere", { objectId: "other", originSeq: 0 })],
    { originId: "notes-device" },
  );
  const register = async (workspaceId: string, references: unknown[]) =>
    expect(
      await json(
        await h(
          request(
            "ana",
            `/sync/${workspaceId}/log`,
            jsonBody({ originId: "reference-probe", ops: [], workReferences: references }),
          ),
        ),
      ),
    ).toMatchObject({
      registeredReferences: references.map((each) => (each as never)["reference"]),
    });
  const file = (objectId: string, kind = "file", versionId = "main") => ({
    kind,
    versionId,
    objectId,
  });
  const thread = { kind: "thread", threadId: "thread", channelId: "channel-group" };
  await register(ws, [
    { reference: refs.plan, target: file("plan"), createdAtMs: 1 },
    { reference: refs.secret, target: file("secret"), createdAtMs: 1 },
    { reference: refs.env, target: file("env"), createdAtMs: 1 },
    { reference: refs.tasks, target: file("tasks", "documentCollection"), createdAtMs: 1 },
    { reference: refs.app, target: file("app", "app"), createdAtMs: 1 },
    { reference: refs.draft, target: file("draft", "file", "draft"), createdAtMs: 1 },
    { reference: refs.chat, target: { kind: "chat", channelId: "channel-group" }, createdAtMs: 1 },
    { reference: refs.thread, target: thread, createdAtMs: 1 },
    {
      reference: refs.message,
      target: { ...thread, kind: "message", messageId: "message" },
      createdAtMs: 1,
    },
  ]);
  await register("notes", [{ reference: refs.elsewhere, target: file("other"), createdAtMs: 1 }]);
  const read = async (userId: string, references: readonly string[], workspaceId = ws) => {
    const response = await h(ask(workspaceId, userId, { references }));
    expect(response.status, await response.clone().text()).toBe(200);
    return PHONE_READS.workReferences.parse((await json(response)).result).references;
  };
  return { h, read, storage };
}

describe("a phone's work links", () => {
  it("creates canvas references only for the selected visible work in this home", async () => {
    const { storage } = await fixture();
    const serverUrl = "https://sync.example";
    const place = (
      source: { kind: "file"; path: string; objectId: string } | { kind: "browser"; url: string },
    ) =>
      canvasReferences({ storage, serverUrl }, "ana", ws, [
        { id: "card", bounds: { x: 100, y: 200, width: 400, height: 300 }, source },
      ]);
    const file = (path: string, objectId: string) => place({ kind: "file", path, objectId });
    expect((await file("docs/plan.md", "plan"))?.references.get("card")).toBe(refs.plan);
    expect(await file("docs/plan.md", "other")).toBeNull();
    expect(await file("docs/.env", "env")).toBeNull();
    expect(await file("docs/draft.md", "draft")).toBeNull();
    for (const url of [
      "https://sync.example/",
      "https://app.sync.example/",
      "http://public.example/",
      "https://localhost/",
      "https://127.0.0.1/",
    ])
      expect(await place({ kind: "browser", url })).toBeNull();
  });

  it("pins a canvas file by object and withholds unsupported and inaccessible targets", async () => {
    const { h } = await fixture();
    const references = [
      refs.plan,
      refs.draft,
      refs.secret,
      refs.env,
      refs.tasks,
      refs.thread,
      refs.app,
    ];
    const cards = async (user: string) => {
      const response = await h(ask(ws, user, { references, canvas: true }));
      expect(response.status).toBe(200);
      return PHONE_READS.workReferences.parse((await json(response)).result).references;
    };
    const unavailable = Object.fromEntries(references.map((ref) => [ref, null]));
    expect(await cards("ana")).toEqual({
      ...unavailable,
      [refs.plan]: {
        kind: "file",
        path: "docs/plan.md",
        objectId: "plan",
        currentChange: { id: "moment-0" },
      },
      [refs.secret]: {
        kind: "file",
        path: "private/secret.md",
        objectId: "secret",
        currentChange: { id: "moment-1" },
      },
    });
    const bytes = (expected: string) =>
      h(
        new Request(
          `http://relay.test/sync/${ws}/ops/fileBytes?path=docs%2Fplan.md&expectedObjectId=${expected}`,
          { headers: { authorization: "Bearer session:ana" } },
        ),
      );
    expect((await bytes("another-object")).status).toBe(404);
    expect(await (await bytes("plan")).text()).toBe("docs/plan.md");
  });

  it("keeps a file where it is when a stale move or deletion lost to another save", async () => {
    const { h, read } = await fixture();
    const place = { [refs.plan]: { kind: "file", path: "docs/plan.md" } };
    expect(await read("ana", [refs.plan])).toEqual(place);
    const stale = { objectId: "plan", beforeContent: "Older", beforePath: "docs/plan.md" };
    await putBlob(h, "ana", ws, "Older");
    await appendLog(h, "ana", ws, [
      moment("docs/moved.md", "Older", { ...stale, momentId: "stale-move", operation: "rename" }),
    ]);
    expect(await read("ana", [refs.plan])).toEqual(place);
    const gone = { ...stale, operation: "delete", afterContent: null, afterPath: null } as const;
    await appendLog(h, "ana", ws, [moment("docs/plan.md", "", { ...gone, momentId: "stale" })]);
    expect(await read("ana", [refs.plan])).toEqual(place);
    // One made from what the file holds does delete it.
    const real = { ...gone, beforeContent: "docs/plan.md", momentId: "real" };
    await appendLog(h, "ana", ws, [moment("docs/plan.md", "", real)]);
    expect(await read("ana", [refs.plan])).toEqual({ [refs.plan]: null });
  });

  it("gives a placed file's latest change, and its author only when the log records one", async () => {
    const { h, storage } = await fixture();
    saveAccountName(storage, "ben", "Ben", 1);
    const change = async (reference = refs.plan, user = "ana") => {
      const response = await h(ask(ws, user, { references: [reference], canvas: true }));
      const { result } = (await json(response)) as { result: unknown };
      const found = PHONE_READS.workReferences.parse(result).references[reference];
      return found?.kind === "file" ? found.currentChange : found;
    };
    let n = 0;
    // The fixture wrote the page's path as its first text. Each save starts from the one before, as a computer's does.
    let held = "docs/plan.md";
    const write = async (options: {
      authors?: unknown;
      admitted?: unknown;
      versionId?: string;
    }) => {
      const momentId = `change-${++n}`;
      const text = `Plan ${n}`;
      await putBlob(h, "ana", ws, text);
      await appendLog(h, "ana", ws, [
        moment("docs/plan.md", text, {
          objectId: "plan",
          momentId,
          versionId: options.versionId ?? "main",
          beforeContent: held,
          beforePath: "docs/plan.md",
        }),
      ]);
      if (!options.versionId) held = text;
      // The relay alone writes most of these, so they are put on the row it already admitted.
      storage.db
        .prepare(
          `UPDATE sync_relay_log SET admitted_author_snapshot_json = ?,
             payload_json = CASE WHEN ? IS NULL THEN payload_json ELSE json_set(payload_json, '$.authors', json(?)) END
           WHERE workspace_id = ? AND json_extract(payload_json, '$.momentId') = ?`,
        )
        .run(
          options.admitted ? JSON.stringify(options.admitted) : null,
          ...(options.authors
            ? [JSON.stringify(options.authors), JSON.stringify(options.authors)]
            : [null, null]),
          ws,
          momentId,
        );
      return momentId;
    };
    const owner = { kind: "human", humanId: "ana", humanName: "Ana" };
    const mine = { kind: "agent", agentId: "a", onBehalfOf: "ana" };
    for (const [authors, by] of [
      [undefined, undefined],
      [[{ kind: "unattributed" }], undefined],
      ["Ben", undefined],
      [[null], undefined],
      [[owner], { kind: "you" }],
      [[mine], { kind: "agent", yours: true }],
      [[{ ...mine, agentName: "Scout" }], { kind: "agent", name: "Scout", yours: true }],
      [[{ kind: "agent", agentId: "a" }], { kind: "agent" }],
      [
        [{ kind: "named", userId: "ben", grantId: "g", grantGeneration: 1 }],
        { kind: "person", name: "Ben" },
      ],
      [[{ kind: "named", userId: "gone", grantId: "g", grantGeneration: 1 }], undefined],
      // Only the relay's own record says whose agent someone else's is.
      [[{ ...mine, onBehalfOf: "ben", agentName: "Ana" }], undefined],
      [[{ kind: "automation", automationId: "x", depth: 0 }], { kind: "automation" }],
      [[{ kind: "link", grantId: "g", grantGeneration: 1, principalId: "p" }], { kind: "link" }],
    ] as const)
      expect([authors, await write({ authors }).then(() => change())]).toEqual([
        authors,
        { id: `change-${n}`, ...(by ? { by } : {}) },
      ]);
    for (const [admitted, by] of [
      [[{ kind: "human", humanId: "cy", humanName: "Cy" }], { kind: "person", name: "Cy" }],
      [[{ kind: "human", humanId: "cy", humanName: "Unnamed" }], undefined],
      [[{ kind: "link", publicPrincipalId: "p", label: "Ana" }], { kind: "link" }],
      // The owner's part gives way, and two other authors name neither.
      [[owner, { ...mine, agentName: "Scout" }], { kind: "agent", name: "Scout", yours: true }],
      [
        [
          { kind: "human", humanId: "ben", humanName: "Ben" },
          { kind: "agent", agentId: "b", agentName: "Bot", onBehalfOf: "ben" },
        ],
        { kind: "person", name: "Ben" },
      ],
      [[{ kind: "human", humanId: "ben", humanName: "Ben" }, mine], undefined],
      // Someone else's agent chose its own name, so whoever it works for is named.
      [[{ ...mine, onBehalfOf: "ben", agentName: "Ana" }], { kind: "person", name: "Ben" }],
      [
        [
          { kind: "human", humanId: "cy", humanName: "Cy" },
          { kind: "agent", agentId: "b", onBehalfOf: "cy" },
        ],
        { kind: "person", name: "Cy" },
      ],
      [
        [
          { kind: "link", publicPrincipalId: "p", label: "Ana" },
          { kind: "agent", agentId: "b", agentName: "Ana", onBehalfOf: "p" },
        ],
        { kind: "link" },
      ],
      // Two people who share a name are still two.
      [
        [
          { kind: "human", humanId: "cy", humanName: "Sam" },
          { kind: "human", humanId: "di", humanName: "Sam" },
        ],
        undefined,
      ],
      [[{ kind: "unattributed" }, mine], undefined],
    ] as const) {
      // The relay's record wins over what the row's writer claimed.
      await write({ admitted, authors: [mine] });
      expect([admitted, await change()]).toEqual([
        admitted,
        { id: `change-${n}`, ...(by ? { by } : {}) },
      ]);
    }
    const latest = n;
    await write({ versionId: "draft" });
    expect(await change()).toMatchObject({ id: `change-${latest}` });
    expect(await change(refs.env)).toBeNull();
    for (const user of ["ben", "cara"])
      expect((await h(ask(ws, user, { references: [refs.plan], canvas: true }))).status).toBe(404);
    // A canvas answer says which feed changes it holds.
    const canvas = await json(await h(ask(ws, "ana", { references: [refs.plan], canvas: true })));
    expect(canvas).toMatchObject({ cursor: currentAccountFeedCursor(storage, ws) });
    // A chat's link to the same file carries no change.
    const chat = (await json(await h(ask(ws, "ana", { references: [refs.plan] })))) as {
      result: { references: Record<string, unknown> };
    };
    expect(chat.result.references[refs.plan]).toEqual({ kind: "file", path: "docs/plan.md" });
  });

  it("answers anyone but the owner as a missing workspace", async () => {
    const { h } = await fixture();
    const missing = await denialBytes(await h(ask("nowhere", "cara", { references: [refs.plan] })));
    for (const user of ["ben", "cara"])
      expect(await denialBytes(await h(ask(ws, user, { references: [refs.plan] })))).toBe(missing);
    expect(await denialBytes(await h(ask("notes", "ben", { references: [refs.plan] })))).toBe(
      missing,
    );
  });

  it("refuses a request outside the read's shape, naming its fault", async () => {
    const { h } = await fixture();
    const many = Array.from({ length: 65 }, (_, index) => `${index}`.padStart(43, "x"));
    for (const [args, fault] of [
      [{}, /1 to 64 .* asked for 0/u],
      [{ references: [] }, /asked for 0/u],
      [{ references: many }, /1 to 64 .* asked for 65/u],
      [{ references: [refs.plan], extra: true }, /takes only `references`/u],
      [{ references: ["short"] }, /43 letters, digits/u],
    ] as const) {
      const response = await h(ask(ws, "ana", args));
      expect(response.status, JSON.stringify(args)).toBe(400);
      expect(await response.text(), JSON.stringify(args)).toMatch(fault);
    }
  });
});
