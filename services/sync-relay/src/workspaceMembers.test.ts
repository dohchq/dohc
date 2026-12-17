import { authorizeShareAction } from "./shareAuthorization";
import { filterProposedChangeForShare } from "./shareFilter";
import { folderMarkerText, parseAccessRule } from "@dohc/security-contract/access-rules";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import type { WorkspaceMembersView } from "@dohc/security-contract/workspace-members";
import { parseListedReach } from "@dohc/security-contract/listed-reach";
import { afterEach, describe, expect, it } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { createShareReadQueries } from "./shareReadQueries";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { SyncRelayHandler } from "./server";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  logOp,
  putBlob,
  request,
  resetOpSeq,
  SHARE_WEB_ORIGIN,
  sha256,
  testHandler,
  testStorage,
  writeAfterTransaction,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-members";
const FOLDER_RULES = `/sync/${WORKSPACE}/members/folder-rules`;
const GROUP = "wire-team";
const LATER_GROUP = "wire-later";
const DM = "wire-dm";
const AGENT = "wire-agent";
const UNKNOWN = "wire-never-created";

let ownerSeq = 0;
const ownerHeads = new Map<string, string>();

function channel(wireId: string, name: string, kind: "channel" | "dm" | "agent" = "channel") {
  return logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name,
      kind,
      ...(kind === "channel" ? { type: "both", purpose: "", folderPath: name } : {}),
    }).payload,
  );
}

function thread(threadId: string, wireId: string, slug: string) {
  return logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug }).payload);
}

function message(messageId: string, threadId: string, body: string) {
  return logOp(
    "chat.message.append",
    chatMessageAppend(messageId, threadId, body, { authorUserId: OWNER }).payload,
  );
}

async function ownerAppend(h: SyncRelayHandler, ops: unknown[]): Promise<void> {
  const response = await h(
    request(OWNER, `/sync/${WORKSPACE}/log`, jsonBody({ originId: "origin-owner", ops })),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

async function ownerWrite(h: SyncRelayHandler, path: string, text: string): Promise<void> {
  const sha = await putBlob(h, OWNER, WORKSPACE, text);
  const seq = ownerSeq++;
  const before = ownerHeads.get(path) ?? null;
  await ownerAppend(h, [
    logOp("moment.append", {
      momentId: `m-${seq}`,
      versionId: "main",
      objectId: `object-${path}`,
      path,
      recordedAtMs: 1000 + seq,
      operation: "write",
      payloadBeforeBlobSha256: before,
      payloadBeforePath: before ? path : null,
      payloadAfterBlobSha256: sha,
      payloadAfterPath: path,
      metadata: { origin: "user" },
      beforePresent: "null",
    }),
  ]);
  ownerHeads.set(path, sha);
}

// The owner sets, changes or clears a folder's rule as Members settings does,
// and keeps the relay's marker in `ownerHeads` for later moves and deletes.
async function ownerRule(
  h: SyncRelayHandler,
  folder: string,
  text: string | null,
): Promise<string> {
  const covers = (rule: { folders: Array<{ path: string }> }) =>
    rule.folders.some((entry) => entry.path === folder);
  const held = (await membersView(h, OWNER)).folderRules!.find(covers);
  const rule = text === null ? null : parseAccessRule(text)!;
  const response = await post(h, OWNER, FOLDER_RULES, {
    ...(held ? { ruleId: held.ruleId, revision: held.revision } : { folder }),
    ...(rule === null
      ? { clear: true }
      : {
          members: rule.members,
          people: [...rule.people].map(([email, level]) => ({ email, level })),
        }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const rules = ((await response.json()) as WorkspaceMembersView).folderRules!;
  const ruleId = held?.ruleId ?? rules.find(covers)!.ruleId;
  const now = rules.find((entry) => entry.ruleId === ruleId);
  const marker = `${folder}/.dohc-access`;
  if (now?.folders.some((entry) => entry.path === folder && entry.state === "covered"))
    ownerHeads.set(marker, sha256(folderMarkerText(ruleId, now.revision)));
  else ownerHeads.delete(marker);
  return ruleId;
}

// The owner's workspace: a Group, General, a direct message, an agent chat,
// a message in a channel the log never created, a file, a version fork, and
// a secret. Everything a member must not see says SENTINEL.
async function seed(
  options: { activity?: DiscussionActivityHub; overrides?: Parameters<typeof testHandler>[1] } = {},
) {
  resetOpSeq();
  ownerSeq = 0;
  ownerHeads.clear();
  const storage = await testStorage();
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) => `Name ${userId}`,
    ...(options.activity ? { discussionActivity: options.activity } : {}),
    ...options.overrides,
  });
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  await ownerAppend(h, [
    channel(GROUP, "team"),
    thread("t-team", GROUP, "team"),
    message("msg-team", "t-team", "welcome to the team"),
    channel(GENERAL_CHANNEL_WIRE_ID, "general"),
    thread("t-general", GENERAL_CHANNEL_WIRE_ID, "general"),
    message("msg-general", "t-general", "SENTINEL general"),
    channel(DM, "someone", "dm"),
    thread("t-dm", DM, "someone"),
    message("msg-dm", "t-dm", "SENTINEL direct message"),
    channel(AGENT, "bot", "agent"),
    thread("t-agent", AGENT, "bot"),
    message("msg-agent", "t-agent", "SENTINEL agent chat"),
    thread("t-unknown", UNKNOWN, "ghost"),
    message("msg-unknown", "t-unknown", "SENTINEL unknown channel"),
    logOp("secret.file.put", {
      versionId: "main",
      path: "notes/.env.local",
      metadata: { origin: "user" },
      ivBase64: "AA==",
      authTagBase64: "AA==",
      ciphertextSha256: null,
      byteLength: 0,
    }),
  ]);
  await ownerWrite(h, "docs/plan.md", "the plan");
  return { storage, h };
}

function post(
  h: SyncRelayHandler,
  as: string,
  path: string,
  body: Record<string, unknown> = {},
  init: RequestInit = {},
) {
  const base = jsonBody(body);
  return h(
    request(as, path, {
      ...base,
      ...init,
      headers: {
        ...(base.headers as Record<string, string>),
        ...(init.headers as Record<string, string> | undefined),
      },
    }),
  );
}

async function invite(
  h: SyncRelayHandler,
  as: string,
  email: string,
  workspaceName: string | null = "Community",
) {
  return post(h, as, `/sync/${WORKSPACE}/members/invites`, {
    email,
    ...(workspaceName === null ? {} : { workspaceName }),
  });
}

/** Invites an account and answers its member id, from the view the invite answers. */
async function invited(h: SyncRelayHandler, userId: string, as = OWNER): Promise<string> {
  const response = await invite(h, as, `${userId}@dohc.test`);
  expect(response.status, await response.clone().text()).toBe(200);
  return memberIdOf((await response.json()) as WorkspaceMembersView, userId)!;
}

function memberIdOf(view: WorkspaceMembersView, userId: string): string | undefined {
  return view.people.find((person) => person.name === `Name ${userId}`)?.memberId;
}

async function membersView(h: SyncRelayHandler, as: string): Promise<WorkspaceMembersView> {
  const response = await h(request(as, `/sync/${WORKSPACE}/members`));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as WorkspaceMembersView;
}

/** The workspace share a person received, or undefined. */
async function workspaceShare(
  h: SyncRelayHandler,
  userId: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await h(request(userId, "/sync/shares"));
  expect(response.status).toBe(200);
  return ((await json(response)).received as Array<Record<string, unknown>>).find(
    (row) => (row.selector as { kind?: string } | undefined)?.kind === "workspace",
  );
}

async function shareIdOf(h: SyncRelayHandler, userId: string): Promise<string> {
  const row = await workspaceShare(h, userId);
  expect(row).toBeDefined();
  return row!.shareId as string;
}

function pull(h: SyncRelayHandler, userId: string, shareId: string, channelWireId?: string) {
  const query = channelWireId === undefined ? "" : `&channelWireId=${channelWireId}`;
  return h(request(userId, `/sync/shares/${shareId}/log?since=0&limit=500${query}`));
}

async function pulledText(
  h: SyncRelayHandler,
  userId: string,
  shareId: string,
  channelWireId?: string,
): Promise<string> {
  const response = await pull(h, userId, shareId, channelWireId);
  expect(response.status, await response.clone().text()).toBe(200);
  return JSON.stringify((await json(response)).ops);
}

function postInGroup(
  h: SyncRelayHandler,
  userId: string,
  shareId: string,
  messageId: string,
  seq = 0,
) {
  return post(h, userId, `/sync/shares/${shareId}/log`, {
    originId: `origin-${userId}`,
    ops: [
      {
        ...logOp(
          "chat.message.append",
          chatMessageAppend(messageId, "t-team", "hello", { authorUserId: userId }).payload,
        ),
        originSeq: seq,
      },
    ],
  });
}

function commentOnFile(h: SyncRelayHandler, userId: string, shareId: string, seq = 0) {
  return post(h, userId, `/sync/shares/${shareId}/log`, {
    originId: `origin-file-${userId}`,
    ops: [
      {
        originSeq: seq,
        opKind: "chat.thread.create",
        recordedAtMs: 5000 + seq,
        payload: {
          threadId: `thread-${userId}-${seq}`,
          title: "A question",
          createdAtMs: 5000,
          linkedAtMs: 5000,
          linkedPath: "docs/plan.md",
        },
      },
    ],
  });
}

function uploadBlob(h: SyncRelayHandler, userId: string, shareId: string, text: string) {
  return h(
    request(userId, `/sync/shares/${shareId}/blobs/${sha256(text)}`, {
      method: "PUT",
      body: new TextEncoder().encode(text),
    }),
  );
}

async function code(response: Response): Promise<unknown> {
  return (await json(response)).code;
}

async function inviteLink(h: SyncRelayHandler, as: string, action: string): Promise<string | null> {
  const response = await post(h, as, `/sync/${WORKSPACE}/members/invite-link`, {
    action,
    workspaceName: "Community",
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const url = ((await response.json()) as WorkspaceMembersView).inviteLink!.url;
  if (url === null) return null;
  expect(url.startsWith(`${SHARE_WEB_ORIGIN}/join#`)).toBe(true);
  return url.slice(`${SHARE_WEB_ORIGIN}/join#`.length);
}

function join(h: SyncRelayHandler, userId: string, token: string) {
  return post(h, userId, "/sync/members/join", { token });
}

describe("what a member reaches", () => {
  it("reaches every file on main and ordinary Groups, including new ones, and never General, direct messages, agent chats, unknown channels, or secrets", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const row = await workspaceShare(h, "ana");
    expect(row).toMatchObject({
      selector: { kind: "workspace", role: "member" },
      access: "comment",
    });
    const shareId = row!.shareId as string;

    const files = await pulledText(h, "ana", shareId);
    expect(files).toContain("docs/plan.md");
    expect(files).not.toContain("SENTINEL");
    expect(files).not.toContain(".env.local");

    expect(await pulledText(h, "ana", shareId, GROUP)).toContain("welcome to the team");
    for (const wireId of [GENERAL_CHANNEL_WIRE_ID, DM, AGENT, UNKNOWN]) {
      expect((await pull(h, "ana", shareId, wireId)).status, wireId).toBe(404);
    }

    // Work the owner adds after the invite is reachable without another grant.
    await ownerWrite(h, "later/new.md", "new work");
    await ownerAppend(h, [
      channel(LATER_GROUP, "later"),
      thread("t-later", LATER_GROUP, "later"),
      message("msg-later", "t-later", "a new group"),
    ]);
    expect(await pulledText(h, "ana", shareId)).toContain("later/new.md");
    expect(await pulledText(h, "ana", shareId, LATER_GROUP)).toContain("a new group");
  });

  // Authorization and the read share one transaction, so a rule change can
  // land before or after both, never between them.
  it("serves a member's read under the rules it was authorized with", async () => {
    const { h, storage } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    // The rule gives members the level they already have, so it hides nothing yet.
    const ruleId = await ownerRule(h, "docs", "members: comment\n");
    const secret = await putBlob(h, OWNER, WORKSPACE, "SENTINEL written after hiding");
    const op = logOp("moment.append", {
      momentId: "hide-docs/plan.md",
      versionId: "main",
      objectId: "object-docs/plan.md",
      path: "docs/plan.md",
      recordedAtMs: 5_000,
      operation: "write",
      payloadBeforeBlobSha256: ownerHeads.get("docs/plan.md")!,
      payloadBeforePath: "docs/plan.md",
      payloadAfterBlobSha256: secret,
      payloadAfterPath: "docs/plan.md",
      metadata: { origin: "user" },
      beforePresent: "null",
    });
    const hideDocsThenWrite = () => {
      const hidden = storage.changeFolderRule({
        workspaceId: WORKSPACE,
        actorUserId: OWNER,
        change: { kind: "change", ruleId, revision: 1, rule: { members: null, people: new Map() } },
        nowMs: 5_000,
      });
      expect(hidden.ok).toBe(true);
      storage.appendLogBatch({
        workspaceId: WORKSPACE,
        originId: "origin-hide",
        ops: [{ ...op, originSeq: 0, payloadJson: JSON.stringify(op.payload) }],
      });
    };
    const page = createShareReadQueries(storage, 500).filteredLogPage(
      WORKSPACE,
      shareId,
      () => {
        const authorized = authorizeShareAction({
          storage,
          actorUserId: "ana",
          shareId,
          action: "read",
        });
        if (!authorized.ok) throw new Error(authorized.reason);
        writeAfterTransaction(storage, hideDocsThenWrite);
        return authorized.effectiveSelector;
      },
      0,
      500,
      "authenticated",
    );
    expect(JSON.stringify(page.ops)).toContain("docs/plan.md");
    expect(JSON.stringify(page.ops)).not.toContain(secret);
    const after = await pulledText(h, "ana", shareId);
    expect(after).not.toContain("docs/plan.md");
    expect(after).not.toContain(secret);
  });

  it("filters member ops and blobs, and has no separate reach read", async () => {
    const { h } = await seed();
    const ana = await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    await ownerRule(h, "private", "");
    await ownerWrite(h, "private/deep/secret.md", "PRIVATE CONTENT");
    await ownerWrite(h, "public/deep/hello.md", "PUBLIC CONTENT");
    // A member learns of a reach change from their pages (decision 18A).
    expect((await h(request("ana", `/sync/shares/${shareId}/reach`))).status).toBe(404);
    const listed = async () =>
      (await json(await pull(h, "ana", shareId))).reach as Record<string, unknown>;
    const signature = async () => (await listed()).signature;
    const reach = await listed();
    expect(Object.keys(reach).sort()).toEqual([
      "folders",
      "groupDefault",
      "groups",
      "rootLevel",
      "signature",
      "visibilitySignature",
    ]);
    expect(reach.rootLevel).toBe("comment");
    expect(reach.folders).toEqual([]);
    // The member's copy reads the page's reach as it is.
    expect(parseListedReach(reach)).not.toBeNull();
    const first = reach.signature;
    const body = await pulledText(h, "ana", shareId);
    expect(body).not.toContain("private/");
    expect(body).not.toContain(sha256("PRIVATE CONTENT"));
    expect(body).toContain("public/deep/hello.md");
    const blob = (user: string, text: string) =>
      h(request(user, `/sync/shares/${shareId}/blobs/${sha256(text)}`));
    expect((await blob("ana", "PRIVATE CONTENT")).status).toBe(404);
    expect((await blob("ana", "PUBLIC CONTENT")).status).toBe(200);
    await ownerWrite(h, "public/deep/hello.md", "changed");
    expect(await signature()).toBe(first);
    await ownerRule(h, "private", "members: view\n");
    const opened = await signature();
    expect(opened).not.toBe(first);
    expect(await pulledText(h, "ana", shareId)).toContain("private/deep/secret.md");
    expect((await listed()).folders).toEqual([{ path: "private", level: "view" }]);
    await ownerRule(h, "private", "");
    // The signature is a function of reach, so the same reach signs the same.
    expect(await signature()).toBe(first);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "admin" })).status,
    ).toBe(200);
    expect(await signature()).not.toBe(first);
    expect((await blob("ana", "PRIVATE CONTENT")).status).toBe(200);
    expect(await pulledText(h, "ana", shareId)).toContain("private/deep/secret.md");
  });

  it("checks proposals, pages and Comments at the folder target, including hidden and folded ancestors", async () => {
    const { h, storage } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level: "edit" });
    await ownerRule(h, "private", "");
    await ownerWrite(h, "private/deep/secret.md", "hidden");
    await ownerRule(h, "view", "members: view\n");
    await ownerWrite(h, "view/file.md", "readable");
    await ownerRule(h, "other", "members: edit\n");
    await ownerWrite(h, "other/file.md", "editable");
    const text = "my change",
      hash = sha256(text);
    expect((await uploadBlob(h, "ana", shareId, text)).status).toBe(200);
    const change = (
      before: string | null,
      after: string | null,
      base: string | null = before ? sha256("hidden") : null,
    ) => ({
      basedOnPath: before,
      basedOnBlobSha256: base,
      operation: after === null ? "delete" : "write",
      afterPath: after,
      afterBlobSha256: after === null ? null : hash,
      afterContentKind: after === null ? null : "text",
      afterByteLength: after === null ? null : text.length,
      recordedAtMs: 20,
    });
    const proposal = (op: unknown, id: string) =>
      post(h, "ana", `/sync/shares/${shareId}/proposals`, { submitId: id, ops: [op] });
    const hidden = await proposal(
      change("private/deep/secret.md", "private/deep/secret.md"),
      "hidden",
    );
    const missing = await proposal(change("missing.md", "missing.md"), "missing");
    expect(hidden.status).toBe(403);
    expect(await hidden.text()).toBe(await missing.clone().text());
    expect(
      (await proposal(change("view/file.md", "view/file.md", sha256("readable")), "view")).status,
    ).toBe(403);
    const allowed = await proposal(
      change("docs/plan.md", "docs/plan.md", sha256("the plan")),
      "allowed",
    );
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    const moved = await proposal(
      change("docs/plan.md", "other/moved.md", sha256("the plan")),
      "moved",
    );
    expect(await moved.json()).toMatchObject({
      code: "share_op_rejected",
      error: "Ask the owner to move this.",
    });
    // A ruled folder's case twin is its own boundary.
    const twin = await proposal(
      change("other/file.md", "Other/file.md", sha256("editable")),
      "twin",
    );
    expect(await twin.json()).toMatchObject({
      code: "share_op_rejected",
      error: "Ask the owner to move this.",
    });
    // A move with a hidden end gets the plain refusal, so it can't find where hidden rules are.
    await ownerRule(h, "private/deep", "members: edit\n");
    for (const [from, to] of [
      ["private/x.md", "x.md"],
      ["private/deep/x.md", "private/x.md"],
      ["docs/plan.md", "private/plan.md"],
    ]) {
      const probe = await proposal(change(from, to, sha256("the plan")), `probe-${from}-${to}`);
      expect(probe.status).toBe(403);
      expect(await probe.text()).toBe(await missing.clone().text());
    }
    // A new folder under a reachable one is ordinary work: a proposal may create
    // it, and a page there meets only the existing admin-only folder rule.
    const fresh = await proposal(change(null, "docs/fresh/new.md"), "fresh");
    expect(fresh.status, await fresh.clone().text()).toBe(200);
    const page = await post(h, "ana", `/sync/shares/${shareId}/collection-writes`, {
      submitId: "page",
      changes: [change(null, "docs/fresh/page.md")],
    });
    expect(await page.json()).toMatchObject({ error: "an op is outside this share" });
    for (const path of ["private/new.md", "private/deep/more/new.md", "PRIVATE/deep/new.md"]) {
      const response = await post(h, "ana", `/sync/shares/${shareId}/collection-writes`, {
        submitId: path,
        changes: [change(null, path)],
      });
      expect(response.status, path).toBe(403);
      expect(await response.json()).toMatchObject({ error: "can't create here" });
    }
    for (const path of ["private/deep/secret.md", "missing.md"]) {
      const response = await post(h, "ana", `/sync/shares/${shareId}/log`, {
        originId: `comment-${path}`,
        ops: [
          {
            originSeq: 0,
            opKind: "chat.thread.create",
            recordedAtMs: 20,
            payload: { threadId: path, title: "", createdAtMs: 20, linkedPath: path },
          },
        ],
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "share_op_rejected" });
    }
    for (const path of ["docs/.dohc-access", "docs/.DOHC-ACCESS", ".dohc-access"]) {
      expect((await proposal(change(null, path), path)).status).toBe(403);
    }
    const authorization = authorizeShareAction({
      storage,
      actorUserId: "ana",
      shareId,
      action: "propose",
    });
    expect(authorization.ok).toBe(true);
    if (!authorization.ok) throw new Error("missing member authorization");
    expect(
      filterProposedChangeForShare(
        authorization.effectiveSelector,
        change("other/file.md", "other/file.md", sha256("editable")),
      ).allowed,
    ).toBe(true);
    await ownerRule(h, "other", "");
    expect(() =>
      storage.insertShareProposal({
        proposalId: "late",
        shareId,
        workspaceId: WORKSPACE,
        proposedByUserId: "ana",
        versionId: "main",
        submitId: "late",
        createdAtMs: 30,
        ops: [
          {
            ...change("other/file.md", "other/file.md", sha256("editable")),
            operation: "write",
            afterContentKind: "text",
            opIndex: 0,
            basedOnObjectId: "object-other/file.md",
          },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: "share_op_rejected" }));
  });

  it("lets Comment post and comment but not edit, View only read, and Edit change files", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");

    expect((await postInGroup(h, "ana", shareId, "m-1")).status).toBe(200);
    expect((await commentOnFile(h, "ana", shareId)).status).toBe(200);
    const readOnly = await uploadBlob(h, "ana", shareId, "an edit");
    expect(readOnly.status).toBe(403);
    expect(await code(readOnly)).toBe("share_read_only");

    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level: "view" })).status,
    ).toBe(200);
    expect(await workspaceShare(h, "ana")).toMatchObject({ access: "view" });
    expect(await pulledText(h, "ana", shareId)).toContain("docs/plan.md");
    for (const refused of [
      await postInGroup(h, "ana", shareId, "m-2", 1),
      await commentOnFile(h, "ana", shareId, 1),
    ]) {
      expect(refused.status).toBe(403);
      expect(await code(refused)).toBe("share_read_only");
    }

    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level: "edit" })).status,
    ).toBe(200);
    expect((await uploadBlob(h, "ana", shareId, "an edit")).status).toBe(200);
  });

  it("lets Comment and Edit post, reply and react in a Group, never in General, a direct message or an agent chat", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    let seq = 0;
    // A refused batch takes no sequence numbers.
    const append = async (ops: Array<{ opKind: string; payload: Record<string, unknown> }>) => {
      const response = await post(h, "ana", `/sync/shares/${shareId}/log`, {
        originId: "origin-ana-matrix",
        ops: ops.map((op, index) => ({
          ...op,
          originSeq: seq + index,
          recordedAtMs: 7000 + seq + index,
        })),
      });
      if (response.status === 200) seq += ops.length;
      return response;
    };
    const reply = (messageId: string, threadId: string, parentMessageId: string) =>
      chatMessageAppend(messageId, threadId, "a reply", { authorUserId: "ana", parentMessageId });
    const react = (threadId: string, messageId: string) => ({
      opKind: "chat.reaction.set",
      payload: {
        reactionId: `r-${threadId}-${seq}`,
        messageId,
        threadId,
        emoji: "👍",
        authorId: "ana",
        authorKind: "human",
        authorDisplayName: "Ana",
        state: "added",
        atMs: 7000,
      },
    });
    for (const level of ["comment", "edit"] as const) {
      expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level })).status).toBe(
        200,
      );
      const posted = await append([
        chatMessageAppend(`m-${level}`, "t-team", "hello", { authorUserId: "ana" }),
      ]);
      expect(posted.status, await posted.clone().text()).toBe(200);
      const replied = await append([reply(`m-${level}-reply`, "t-team", "msg-team")]);
      expect(replied.status, await replied.clone().text()).toBe(200);
      const reacted = await append([react("t-team", "msg-team")]);
      expect(reacted.status, await reacted.clone().text()).toBe(200);
      for (const [threadId, messageId] of [
        ["t-general", "msg-general"],
        ["t-dm", "msg-dm"],
        ["t-agent", "msg-agent"],
      ] as const) {
        for (const ops of [
          [chatMessageAppend(`m-${level}-${threadId}`, threadId, "hello", { authorUserId: "ana" })],
          [reply(`m-${level}-${threadId}-reply`, threadId, messageId)],
          [react(threadId, messageId)],
        ]) {
          const refused = await append(ops);
          expect(refused.status, `${level} ${threadId} ${ops[0]!.opKind}`).toBe(403);
          expect(await code(refused)).toBe("share_op_rejected");
        }
      }
    }
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level: "view" })).status,
    ).toBe(200);
    for (const ops of [
      [chatMessageAppend("m-view", "t-team", "hello", { authorUserId: "ana" })],
      [reply("m-view-reply", "t-team", "msg-team")],
      [react("t-team", "msg-team")],
    ]) {
      const refused = await append(ops);
      expect(refused.status).toBe(403);
      expect(await code(refused)).toBe("share_read_only");
    }
  });

  it("lists and withdraws only a member's own proposals, though every member holds the same share", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    await invited(h, "ben");
    const shareId = await shareIdOf(h, "ana");
    expect(await shareIdOf(h, "ben")).toBe(shareId);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, { level: "edit" })).status,
    ).toBe(200);
    expect((await uploadBlob(h, "ana", shareId, "ana's edit")).status).toBe(200);
    const submit = (userId: string) =>
      post(h, userId, `/sync/shares/${shareId}/proposals`, {
        submitId: "submit-ana",
        ops: [
          {
            basedOnPath: "docs/plan.md",
            basedOnBlobSha256: sha256("the plan"),
            operation: "write",
            afterPath: "docs/plan.md",
            afterBlobSha256: sha256("ana's edit"),
            afterContentKind: "text",
            afterByteLength: "ana's edit".length,
            recordedAtMs: 9000,
          },
        ],
      });
    const submitted = await submit("ana");
    expect(submitted.status, await submitted.clone().text()).toBe(200);
    const { proposalId } = (await json(submitted)) as { proposalId: string };

    const listed = async (userId: string) =>
      (
        (await json(await h(request(userId, `/sync/shares/${shareId}/proposals`))))
          .proposals as Array<{
          proposalId: string;
        }>
      ).map((proposal) => proposal.proposalId);
    expect(await listed("ana")).toEqual([proposalId]);
    expect(await listed("ben")).toEqual([]);
    // Ana's submit id from Ben is not a resend of Ana's proposal.
    expect((await submit("ben")).status).toBe(409);

    const withdrawn = (userId: string) =>
      post(h, userId, `/sync/shares/${shareId}/proposals/${proposalId}/withdraw`);
    expect((await withdrawn("ben")).status).toBe(404);
    expect(await listed("ana")).toEqual([proposalId]);
    expect((await withdrawn("ana")).status).toBe(200);
  });

  it("refuses the share's generic owner controls; membership changes on the Members page", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    const revoke = await post(h, OWNER, `/sync/shares/${shareId}/revoke`);
    expect(revoke.status).toBe(409);
    expect(await code(revoke)).toBe("workspace_share_managed");
    const link = await post(h, OWNER, `/sync/${WORKSPACE}/shares/${shareId}/links`, {
      access: "view",
    });
    expect(link.status).toBe(409);
    // Anyone else learns nothing about the share.
    for (const as of ["ana", "stranger"])
      expect((await post(h, as, `/sync/shares/${shareId}/revoke`)).status).toBe(404);
    expect(await pulledText(h, "ana", shareId)).toContain("docs/plan.md");
  });
});

describe("who may change members", () => {
  it("gives admins Edit and the member controls, and keeps roles and ending with the owner", async () => {
    const { h } = await seed();
    const ana = await invited(h, "ana");
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "admin" })).status,
    ).toBe(200);
    expect(await workspaceShare(h, "ana")).toMatchObject({ access: "edit" });

    const ben = await invited(h, "ben", "ana");
    const admin = await membersView(h, "ana");
    expect(admin.viewer).toEqual({ memberId: ana, role: "admin" });
    expect(admin.people.find((person) => person.memberId === ben)?.email).toBe("ben@dohc.test");
    expect(
      (await post(h, "ana", `/sync/${WORKSPACE}/members/level`, { level: "view" })).status,
    ).toBe(200);
    expect(await inviteLink(h, "ana", "turn-on")).not.toBeNull();

    for (const [path, body] of [
      [`/sync/${WORKSPACE}/members/${ben}/role`, { role: "admin" }],
      [`/sync/${WORKSPACE}/members/end`, {}],
    ] as const) {
      const refused = await post(h, "ana", path, body);
      expect(refused.status, path).toBe(403);
      expect(await code(refused)).toBe("members_forbidden");
    }
    expect((await post(h, "ana", `/sync/${WORKSPACE}/members/owner/remove`)).status).toBe(404);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ben}/role`, { role: "admin" })).status,
    ).toBe(200);
    expect((await post(h, "ana", `/sync/${WORKSPACE}/members/${ben}/remove`)).status).toBe(403);
    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${ben}/remove`)).status).toBe(200);
    expect(await workspaceShare(h, "ben")).toBeUndefined();

    // Back to member: the grant follows the level, not Edit.
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "member" })).status,
    ).toBe(200);
    expect(await workspaceShare(h, "ana")).toMatchObject({ access: "view" });
  });

  it("gives no authority through a revoked grant, even while its entry is still active", async () => {
    const { h, storage } = await seed();
    const ana = await invited(h, "ana");
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "admin" })).status,
    ).toBe(200);
    expect((await h(request("ana", `/sync/${WORKSPACE}/members`))).status).toBe(200);
    (storage as unknown as StorageContext).db
      .prepare(
        `UPDATE sync_relay_share_grants SET status = 'revoked', generation = generation + 1, revoked_at_ms = 1
       WHERE grant_id = (SELECT grant_id FROM sync_relay_workspace_members WHERE member_id = ?)`,
      )
      .run(ana);
    expect((await h(request("ana", `/sync/${WORKSPACE}/members`))).status).toBe(404);
    expect(
      (await post(h, "ana", `/sync/${WORKSPACE}/members/level`, { level: "edit" })).status,
    ).toBe(404);
  });

  // No trigger keeps grants and entries in step, so this check is the only
  // guard: an active grant its entry does not back gives no access.
  it.each([
    ["its entry is gone", `DELETE FROM sync_relay_workspace_members WHERE member_id = :member`],
    [
      "its entry was removed",
      `UPDATE sync_relay_workspace_members SET state = 'removed', ended_at_ms = 1 WHERE member_id = :member`,
    ],
    [
      "its access is above the role's",
      `UPDATE sync_relay_share_grants SET access = 'edit' WHERE grant_id = :grant`,
    ],
    [
      "it is a child grant",
      `UPDATE sync_relay_share_grants SET parent_grant_id = grant_id WHERE grant_id = :grant`,
    ],
    [
      "it names another account",
      `UPDATE sync_relay_share_grants SET principal_user_id = 'ben' WHERE grant_id = :grant`,
    ],
  ])("gives no authority through an active grant when %s", async (_case, sql) => {
    const { h, storage } = await seed();
    const ana = await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    expect((await pull(h, "ana", shareId)).status).toBe(200);
    const db = (storage as unknown as StorageContext).db;
    const grant = (
      db
        .prepare(`SELECT grant_id FROM sync_relay_workspace_members WHERE member_id = ?`)
        .get(ana) as { grant_id: string }
    ).grant_id;
    db.prepare(sql).run(sql.includes(":member") ? { member: ana } : { grant });
    expect((await pull(h, "ana", shareId)).status).not.toBe(200);
    expect((await h(request("ana", `/sync/${WORKSPACE}/members`))).status).toBe(404);
  });

  it("refuses browser cookies from any origin but the share site", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const foreign = await h(
      request("ana", `/sync/${WORKSPACE}/members`, {
        headers: { cookie: "session=x", origin: "https://evil.example" },
      }),
    );
    expect(foreign.status).toBe(404);
    const share = await h(
      request("ana", `/sync/${WORKSPACE}/members`, {
        headers: { cookie: "session=x", origin: SHARE_WEB_ORIGIN },
      }),
    );
    expect(share.status).toBe(200);
  });
});

describe("an admin's new Group", () => {
  function createGroup(
    h: SyncRelayHandler,
    as: string,
    shareId: string,
    body: Record<string, unknown> = { name: "Events" },
  ) {
    return post(h, as, "/sync/members/groups", { shareId, ...body });
  }
  async function admin(h: SyncRelayHandler, userId: string) {
    const memberId = await invited(h, userId);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${memberId}/role`, { role: "admin" }))
        .status,
    ).toBe(200);
    return { memberId, shareId: await shareIdOf(h, userId) };
  }

  it("writes the Group into the owner's log from a relay origin, and every member reaches it", async () => {
    const { h } = await seed();
    const ana = await admin(h, "ana");
    await invited(h, "ben");
    const created = await createGroup(h, "ana", ana.shareId, {
      name: "Events",
      type: "chat",
      purpose: "Plan the fair",
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const { channelWireId, name } = (await json(created)) as {
      channelWireId: string;
      name: string;
    };
    expect(name).toBe("Events");
    const ownerLog = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0`)));
    const op = (
      ownerLog.ops as Array<{ opKind: string; originId: string; payload: Record<string, unknown> }>
    ).find(
      (entry) => entry.opKind === "chat.channel.create" && entry.payload.wireId === channelWireId,
    );
    expect(op).toBeDefined();
    expect(op!.originId).toBe(`relay:workspace-admin:${ana.memberId}`);
    expect(op!.payload).toEqual({
      channelId: channelWireId,
      wireId: channelWireId,
      name: "Events",
      slug: "events",
      kind: "channel",
      type: "chat",
      purpose: "Plan the fair",
      createdAtMs: expect.any(Number),
    });
    // An ordinary Group: no invite, and a member posts in it.
    expect(await pulledText(h, "ben", await shareIdOf(h, "ben"))).toContain(channelWireId);
  });

  it("refuses a member, a removed admin, and an admin whose owner's account is fenced", async () => {
    const { h, storage } = await seed();
    const ana = await admin(h, "ana");
    const cara = await admin(h, "cara");
    await invited(h, "ben");
    const refusedMember = await createGroup(h, "ben", await shareIdOf(h, "ben"));
    expect(refusedMember.status).toBe(403);
    expect(await code(refusedMember)).toBe("members_forbidden");
    // Another person's share names no workspace of theirs.
    expect((await createGroup(h, "ben", ana.shareId)).status).toBe(403);

    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${cara.memberId}/remove`)).status,
    ).toBe(200);
    expect((await createGroup(h, "cara", cara.shareId)).status).toBe(404);
    const ownerLog = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0`)));
    expect(JSON.stringify(ownerLog)).not.toContain("relay:workspace-admin:");

    const key = "account-deletion-key-at-least-32-bytes";
    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, key);
    fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    expect((await createGroup(h, "ana", ana.shareId)).status).toBe(404);
  });
});

describe("a Group's rule", () => {
  function setRule(h: SyncRelayHandler, as: string, wireId: string, body: unknown) {
    return h(
      request(as, `/sync/${WORKSPACE}/members/groups/${wireId}/rule`, {
        ...jsonBody(body),
        method: "PUT",
      }),
    );
  }
  async function ruled(h: SyncRelayHandler, as: string, wireId: string, level: unknown) {
    const response = await setRule(h, as, wireId, { level });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as WorkspaceMembersView;
  }
  async function admin(h: SyncRelayHandler, userId: string) {
    const memberId = await invited(h, userId);
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${memberId}/role`, { role: "admin" }))
        .status,
    ).toBe(200);
    return memberId;
  }

  it("is set by the owner and an admin, never a member, and only on an ordinary Group", async () => {
    const { h } = await seed();
    await admin(h, "ben");
    await invited(h, "ana");
    expect((await ruled(h, OWNER, GROUP, "view")).groupRules).toEqual([
      { channelWireId: GROUP, level: "view" },
    ]);
    expect((await ruled(h, "ben", GROUP, "none")).groupRules).toEqual([
      { channelWireId: GROUP, level: "none" },
    ]);
    // A member is refused as every managers-only change refuses them, before
    // the Group is looked up, so a real Group and a made-up id answer alike.
    for (const wireId of [GROUP, UNKNOWN]) {
      const refused = await setRule(h, "ana", wireId, { level: "comment" });
      expect(refused.status, wireId).toBe(403);
      expect(await code(refused), wireId).toBe("members_forbidden");
    }
    for (const wireId of [GENERAL_CHANNEL_WIRE_ID, DM, AGENT, UNKNOWN]) {
      expect((await setRule(h, OWNER, wireId, { level: "view" })).status, wireId).toBe(404);
    }
    // A rule names one level for every member, never a person.
    for (const body of [
      { level: "edit" },
      { level: "ana@dohc.test" },
      { level: "view", people: { "ana@dohc.test": "edit" } },
      { rule: "members: view\npeople:\n  ana@dohc.test: edit\n" },
    ]) {
      expect((await setRule(h, OWNER, GROUP, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await membersView(h, OWNER)).groupRules).toEqual([
      { channelWireId: GROUP, level: "none" },
    ]);
    // It names hidden Groups, so a member never reads it.
    expect((await membersView(h, "ana")).groupRules).toBeNull();
    // Clearing keeps the row, and the Group takes the member level again.
    expect((await ruled(h, OWNER, GROUP, null)).groupRules).toEqual([]);
  });

  it("withholds a hidden Group from a member's pull, posts, and presence, and View refuses only that Group's posts", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    await ownerAppend(h, [
      channel(LATER_GROUP, "later"),
      thread("t-later", LATER_GROUP, "later"),
      message("msg-later", "t-later", "another group"),
    ]);
    await ruled(h, OWNER, GROUP, "view");
    const viewOnly = await postInGroup(h, "ana", shareId, "m-view");
    // The member posts elsewhere, so the filter refuses this Group's op.
    expect(viewOnly.status).toBe(403);
    expect(await code(viewOnly)).toBe("share_op_rejected");
    const elsewhere = await post(h, "ana", `/sync/shares/${shareId}/log`, {
      originId: "origin-ana-later",
      ops: [
        {
          ...logOp(
            "chat.message.append",
            chatMessageAppend("m-later", "t-later", "hello", { authorUserId: "ana" }).payload,
          ),
          originSeq: 0,
        },
      ],
    });
    expect(elsewhere.status, await elsewhere.clone().text()).toBe(200);

    await ruled(h, OWNER, GROUP, "none");
    const all = await pulledText(h, "ana", shareId);
    expect(all).not.toContain(GROUP);
    expect(all).not.toContain("t-team");
    expect(all).not.toContain("welcome to the team");
    expect(all).toContain("another group");
    expect((await pull(h, "ana", shareId, GROUP)).status).toBe(404);
    expect((await postInGroup(h, "ana", shareId, "m-none", 1)).status).toBe(403);
    for (const topic of [GROUP, "chat:thread:t-team"]) {
      const presence = await h(
        request(
          "ana",
          `/sync/shares/${shareId}/presence?topic=${encodeURIComponent(topic)}&hold=0`,
        ),
      );
      expect(presence.status, topic).toBe(404);
    }
  });
});

describe("the invite link", () => {
  it("lets people join, and resetting or turning it off keeps everyone who joined", async () => {
    const { h, storage } = await seed();
    const first = await inviteLink(h, OWNER, "turn-on");
    expect(first).not.toBeNull();

    const preview = await post(h, "cara", "/sync/members/join-preview", { token: first });
    expect(await json(preview)).toEqual({
      workspaceName: "Community",
      ownerName: "Name owner",
      alreadyMember: false,
      grantId: null,
    });
    const joined = await join(h, "cara", first!);
    expect(joined.status).toBe(200);
    const caraShare = await shareIdOf(h, "cara");
    // The answer names the person's own grant, which opens the workspace in a browser.
    const caraGrant = storage.listActiveShareGrantsForRecipient(caraShare, "cara")[0]!.grantId;
    expect(await json(joined)).toEqual({
      workspaceId: WORKSPACE,
      shareId: caraShare,
      workspaceName: "Community",
      grantId: caraGrant,
    });
    expect(await json(await join(h, "cara", first!))).toMatchObject({ grantId: caraGrant });
    expect(
      await json(await post(h, "cara", "/sync/members/join-preview", { token: first })),
    ).toEqual({
      workspaceName: "Community",
      ownerName: "Name owner",
      alreadyMember: true,
      grantId: caraGrant,
    });
    expect(
      await json(await post(h, OWNER, "/sync/members/join-preview", { token: first })),
    ).toMatchObject({ alreadyMember: true, grantId: null });

    const second = await inviteLink(h, OWNER, "reset");
    expect(second).not.toBe(first);
    expect((await join(h, "dan", first!)).status).toBe(404);
    expect(await pulledText(h, "cara", caraShare)).toContain("docs/plan.md");

    expect(await inviteLink(h, OWNER, "turn-off")).toBeNull();
    expect((await join(h, "dan", second!)).status).toBe(404);
    expect(await pulledText(h, "cara", caraShare)).toContain("docs/plan.md");

    // Turning it back on brings back the same link.
    expect(await inviteLink(h, OWNER, "turn-on")).toBe(second);
    expect((await join(h, "dan", second!)).status).toBe(200);
    const owns = await join(h, OWNER, second!);
    expect(await code(owns)).toBe("member_exists");
    expect((await join(h, "erin", "not-a-real-token-at-all")).status).toBe(404);
  });

  it("keeps a removed account out until someone lets it back in; another account still joins", async () => {
    const { h } = await seed();
    const token = await inviteLink(h, OWNER, "turn-on");
    expect((await join(h, "cara", token!)).status).toBe(200);
    const cara = (await membersView(h, OWNER)).people.find(
      (person) => person.name === "Name cara",
    )!.memberId;
    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${cara}/remove`)).status).toBe(200);

    const again = await join(h, "cara", token!);
    expect(again.status).toBe(409);
    expect(await code(again)).toBe("member_removed");
    expect(await workspaceShare(h, "cara")).toBeUndefined();
    expect((await join(h, "dan", token!)).status).toBe(200);

    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${cara}/let-back-in`)).status).toBe(
      200,
    );
    expect(await workspaceShare(h, "cara")).toMatchObject({ access: "comment" });
  });
});

describe("ending access", () => {
  async function heldRead(
    end: (h: SyncRelayHandler, memberId: string) => Promise<Response>,
    afterwards = 404,
  ) {
    const activity = new DiscussionActivityHub();
    const { h } = await seed({ activity });
    const ana = await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    const first = await json(await pull(h, "ana", shareId));
    const controller = new AbortController();
    const held = h(
      request("ana", `/sync/shares/${shareId}/log?limit=500&since=${first.nextCursor}&hold=30000`, {
        signal: controller.signal,
      }),
    );
    try {
      await expect.poll(() => activity.stats().waiters).toBe(1);
      expect((await end(h, ana)).status).toBe(200);
      expect((await held).status).toBe(404);
      expect((await pull(h, "ana", shareId)).status).toBe(afterwards);
    } finally {
      controller.abort();
      await held.catch(() => undefined);
    }
  }

  it("ends a held read when the member is removed", async () => {
    await heldRead((h, memberId) =>
      post(h, OWNER, `/sync/${WORKSPACE}/members/${memberId}/remove`),
    );
  });

  it("names who changed the level from its own record, never from the request", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const kai = await invited(h, "kai");
    const shareId = await shareIdOf(h, "ana");
    const access = async () => json(await h(request("ana", `/sync/shares/${shareId}/access`)));
    // No one has changed the level yet.
    expect(await access()).toEqual({ status: "current", access: "comment", role: "member" });
    expect(
      (
        await post(h, OWNER, `/sync/${WORKSPACE}/members/level`, {
          level: "view",
          levelChangedBy: "Mallory",
          actorUserId: "kai",
        })
      ).status,
    ).toBe(200);
    expect(await access()).toEqual({
      status: "current",
      access: "view",
      role: "member",
      levelChangedBy: `Name ${OWNER}`,
    });
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${kai}/role`, { role: "admin" })).status,
    ).toBe(200);
    await shareIdOf(h, "kai");
    expect(
      (await post(h, "kai", `/sync/${WORKSPACE}/members/level`, { level: "edit" })).status,
    ).toBe(200);
    expect(await access()).toEqual({
      status: "current",
      access: "edit",
      role: "member",
      levelChangedBy: "Name kai",
    });
  });

  it("ends everyone's access when the owner ends the membership", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    const token = await inviteLink(h, OWNER, "turn-on");
    const ended = await post(h, OWNER, `/sync/${WORKSPACE}/members/end`);
    expect(ended.status).toBe(200);
    expect(
      ((await ended.json()) as WorkspaceMembersView).people.map((person) => person.memberId),
    ).toEqual(["owner"]);
    expect((await pull(h, "ana", shareId)).status).toBe(404);
    expect(await workspaceShare(h, "ana")).toBeUndefined();
    expect((await h(request("ana", `/sync/${WORKSPACE}/members`))).status).toBe(404);
    expect((await join(h, "cara", token!)).status).toBe(404);
    expect((await membersView(h, OWNER)).people).toHaveLength(1);
  });
});

describe("folder rules", () => {
  it("lets the owner and admins set a folder's rule, and lists it for them only", async () => {
    const { h } = await seed();
    const ana = await invited(h, "ana");
    const first = await post(h, OWNER, FOLDER_RULES, {
      folder: "/docs/",
      members: "view",
      people: [{ email: "Ben@Dohc.test", level: "edit" }],
    });
    expect(first.status, await first.clone().text()).toBe(200);
    const [rule] = ((await first.json()) as WorkspaceMembersView).folderRules!;
    expect(rule).toEqual({
      ruleId: expect.stringMatching(/^fr_[0-9a-f]{32}$/u),
      revision: 1,
      members: "view",
      people: [{ email: "ben@dohc.test", level: "edit" }],
      folders: [{ path: "docs", state: "covered" }],
    });

    expect((await membersView(h, "ana")).folderRules).toBeNull();
    const refused = await post(h, "ana", FOLDER_RULES, {
      folder: "else",
      members: null,
      people: [],
    });
    expect(refused.status).toBe(403);
    expect(await code(refused)).toBe("members_forbidden");

    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "admin" })).status,
    ).toBe(200);
    const change = { ruleId: rule!.ruleId, revision: 1, members: "comment", people: [] };
    const changed = await post(h, "ana", FOLDER_RULES, change);
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(((await changed.json()) as WorkspaceMembersView).folderRules).toMatchObject([
      { revision: 2, members: "comment", people: [] },
    ]);

    // A change made from an older read would drop what the admin just set.
    const stale = await post(h, OWNER, FOLDER_RULES, change);
    expect(stale.status).toBe(409);
    expect(await json(stale)).toMatchObject({
      code: "conflict",
      error: expect.stringMatching(/changed/),
    });
    const twin = await post(h, OWNER, FOLDER_RULES, { folder: "DOCS", members: null, people: [] });
    expect(twin.status).toBe(409);
    expect(await json(twin)).toMatchObject({
      code: "conflict",
      error: expect.stringMatching(/already/),
    });
    for (const bad of [
      { folder: "../docs", members: null, people: [] },
      { folder: "docs", members: "owner", people: [] },
      { folder: "docs", members: null, people: [{ email: "nobody", level: "view" }] },
      { ruleId: "fr_1", revision: 2, clear: true },
    ]) {
      expect((await post(h, OWNER, FOLDER_RULES, bad)).status, JSON.stringify(bad)).toBe(400);
    }

    const cleared = await post(h, OWNER, FOLDER_RULES, {
      ruleId: rule!.ruleId,
      revision: 2,
      clear: true,
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(((await cleared.json()) as WorkspaceMembersView).folderRules).toEqual([]);
    expect((await post(h, OWNER, FOLDER_RULES, { ...change, revision: 3 })).status).toBe(404);
  });

  it("surfaces brokenMarkers for opted-in owners and admins only, keeping older clients compatible", async () => {
    const { h } = await seed();
    await invited(h, "ana");
    const optIn = { headers: { "x-dohc-members-include": "brokenMarkers" } };
    const healthy = (await (
      await h(request(OWNER, `/sync/${WORKSPACE}/members`, optIn))
    ).json()) as WorkspaceMembersView;
    expect(healthy.brokenMarkers).toBeUndefined();

    // Corrupt marker + unknown-rule marker hide both folders.
    await ownerWrite(h, "bad/.dohc-access", "not-a-valid-marker");
    await ownerWrite(h, "ghost/.dohc-access", folderMarkerText(`fr_${"9".repeat(32)}`, 1));
    await ownerWrite(h, "bad/a.md", "hidden");
    await ownerWrite(h, "ghost/b.md", "hidden");

    // Older clients that do not opt in never receive brokenMarkers (strict schema stays compatible).
    const legacyOwnerView = (await (
      await h(request(OWNER, `/sync/${WORKSPACE}/members`))
    ).json()) as WorkspaceMembersView;
    expect(legacyOwnerView.brokenMarkers).toBeUndefined();

    // Opted-in managers receive brokenMarkers via header or query param.
    const ownerView = (await (
      await h(request(OWNER, `/sync/${WORKSPACE}/members`, optIn))
    ).json()) as WorkspaceMembersView;
    expect(ownerView.brokenMarkers).toEqual([
      { path: "bad", reason: "unreadable-marker" },
      { path: "ghost", reason: "unknown-rule" },
    ]);
    const ownerQueryView = (await (
      await h(request(OWNER, `/sync/${WORKSPACE}/members?include=brokenMarkers`))
    ).json()) as WorkspaceMembersView;
    expect(ownerQueryView.brokenMarkers).toEqual(ownerView.brokenMarkers);

    // Non-manager member never sees brokenMarkers even when opting in.
    const memberView = (await (
      await h(request("ana", `/sync/${WORKSPACE}/members`, optIn))
    ).json()) as WorkspaceMembersView;
    expect(memberView.brokenMarkers).toBeUndefined();
  });
});

describe("account deletion", () => {
  const KEY = "account-deletion-key-at-least-32-bytes";

  it("ends a member's access as soon as their account is fenced, through the check on their entry", async () => {
    const { h, storage } = await seed();
    await invited(h, "ana");
    const shareId = await shareIdOf(h, "ana");
    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, KEY);
    fenceAccount(context, KEY, "ana", "ana@dohc.test");
    // Her entry still reads active until the purge; her grant authorizes nothing.
    expect(
      context.db
        .prepare("SELECT state FROM sync_relay_workspace_members WHERE user_id = 'ana'")
        .get(),
    ).toEqual({ state: "active" });
    expect((await pull(h, "ana", shareId)).status).toBe(404);
    expect((await h(request("ana", `/sync/${WORKSPACE}/members`))).status).toBe(404);
    expect(
      storage.members.grantIsCurrent(
        shareId,
        String(
          context.db
            .prepare("SELECT grant_id FROM sync_relay_workspace_members WHERE user_id = 'ana'")
            .get()!.grant_id,
        ),
      ),
    ).toBe(false);
  });

  it("ends admin and member authority as soon as the owner's account is fenced, before any purge", async () => {
    const { h, storage } = await seed();
    const ana = await invited(h, "ana");
    expect(
      (await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/role`, { role: "admin" })).status,
    ).toBe(200);
    const ben = await invited(h, "ben");
    expect(await inviteLink(h, "ana", "turn-on")).not.toBeNull();

    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, KEY);
    fenceAccount(context, KEY, OWNER, `${OWNER}@dohc.test`);

    for (const as of ["ana", "ben"]) {
      expect((await h(request(as, `/sync/${WORKSPACE}/members`))).status, as).toBe(404);
      for (const [path, body] of [
        [`/sync/${WORKSPACE}/members/invites`, { email: "carl@dohc.test" }],
        [`/sync/${WORKSPACE}/members/level`, { level: "edit" }],
        [`/sync/${WORKSPACE}/members/invite-link`, { action: "reset" }],
        [`/sync/${WORKSPACE}/members/${ben}/remove`, {}],
        [`/sync/${WORKSPACE}/members/${ana}/let-back-in`, {}],
      ] as const) {
        expect((await post(h, as, path, body)).status, `${as} ${path}`).toBe(404);
      }
    }
  });

  it("gives a new account at a deleted account's address no level a rule gave that address, above or below the member level", async () => {
    const SAM = "sam@elsewhere.example";
    const { h, storage } = await seed({
      overrides: {
        lookupVerifiedUserEmail: async (userId) =>
          userId.startsWith("sam-") ? SAM : `${userId}@dohc.test`,
      },
    });
    await ownerRule(h, "docs", `members: view\npeople:\n  ${SAM}: edit\n`);
    await ownerRule(h, "notes", `members: edit\npeople:\n  ${SAM}: view\n`);
    await ownerWrite(h, "notes/todo.md", "the todo");
    const token = (await inviteLink(h, OWNER, "turn-on"))!;
    const levels = async (userId: string) => {
      // A pull stores the account's verified email.
      await pulledText(h, userId, await shareIdOf(h, userId));
      const reach = storage.memberReach(WORKSPACE, userId, "member", "comment");
      return [reach.folderLevel("docs"), reach.folderLevel("notes")];
    };
    expect((await join(h, "sam-old", token)).status).toBe(200);
    expect(await levels("sam-old")).toEqual(["edit", "view"]);

    const context = storage as unknown as StorageContext;
    initializeAccountDeletion(context, KEY);
    const { manifest } = fenceAccount(context, KEY, "sam-old", SAM);
    purgeAccountRows(context, "sam-old", SAM, manifest!);

    expect((await join(h, "sam-new", token)).status).toBe(200);
    // Not matching would leave the member level, Edit in notes, so each rule hides.
    expect(await levels("sam-new")).toEqual([null, null]);
    const pulled = await pulledText(h, "sam-new", await shareIdOf(h, "sam-new"));
    expect(pulled).not.toContain("docs/plan.md");
    expect(pulled).not.toContain("notes/todo.md");
    // Another account keeps the level the rules give everyone they don't name.
    expect((await join(h, "ana", token)).status).toBe(200);
    expect(await levels("ana")).toEqual(["view", "edit"]);
  });
});
