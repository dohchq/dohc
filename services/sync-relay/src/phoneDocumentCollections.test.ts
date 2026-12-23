import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_INBOX_IMAGE_BYTES } from "@dohc/workspace-contracts/inbox";
import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import * as Y from "yjs";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { patchFrontmatter } from "@dohc/ydoc-projection/frontmatter-map";
import { assertOutsideCollection } from "./accountFileWrites";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  moment,
  putBlob,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

afterEach(() => {
  resetOpSeq();
  return closeTestStorages();
});

const resolveAccountSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  } satisfies AccountSession;
};

const postOp = (
  workspaceId: string,
  operation: string,
  userId: string,
  body: Record<string, unknown>,
) =>
  new Request(`http://relay.test/sync/${encodeURIComponent(workspaceId)}/ops/${operation}`, {
    method: "POST",
    headers: {
      authorization: `Bearer session:${userId}:phone`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

async function seedTextFiles(
  h: ReturnType<typeof testHandler>,
  workspaceId: string,
  entries: ReadonlyArray<{
    readonly path: string;
    readonly text: string;
    readonly objectId?: string;
  }>,
) {
  const ops = [];
  for (const entry of entries) {
    await putBlob(h, "ana", workspaceId, entry.text);
    ops.push(moment(entry.path, entry.text, entry.objectId ? { objectId: entry.objectId } : {}));
  }
  await appendLog(h, "ana", workspaceId, ops);
}

describe("Document Collection relay-table reads (zero ServerCopies)", () => {
  it("lists valid collections, excludes hidden & dataset-nested folders, overlays live frontmatter, resolves relations, and handles >16 KiB body notes", async () => {
    const storage = (await testStorage()) as StorageContext;
    const h = testHandler(storage, { resolvePhoneCapableAccountSession: resolveAccountSession });
    await claimWorkspace(h, "ana", "ws");
    const schema = [
      "name: Tasks",
      "fields:",
      "  Status:",
      "    type: select",
      "    options: [Todo, Done]",
      "  Project:",
      "    type: relation",
      "    collection: Projects",
      "    many: false",
      "  __proto__:",
      "    type: text",
      "views:",
      "  - name: By status",
      "    kind: board",
      "    groupBy: Status",
      "    sort:",
      "      - field: Status",
      "        direction: desc",
    ].join("\n");
    const projectRecId = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const largeBody = "x".repeat(25_000);
    await seedTextFiles(h, "ws", [
      { path: "Tasks/collection.yaml", text: schema },
      {
        path: "Projects/collection.yaml",
        text: `name: "${"P".repeat(600)}"\nfields:\n  Name:\n    type: text\n`,
      },
      { path: ".secret/collection.yaml", text: "name: Secret\nfields:\n  Name:\n    type: text\n" },
      { path: ".dohc/collection.yaml", text: "name: Internal\nfields:\n  Name:\n    type: text\n" },
      { path: "Transactional/dataset.json", text: "{}" },
      {
        path: "Transactional/Sub/collection.yaml",
        text: "name: Nested\nfields:\n  Name:\n    type: text\n",
      },
      {
        path: "Projects/Launch.md",
        text: `---\nid: ${projectRecId}\n---\nLaunch project\n`,
        objectId: "obj-proj",
      },
      {
        path: "Tasks/Alpha.md",
        text: `---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\nTitle: Alpha Record\nStatus: Todo\nProject: ${projectRecId}\n---\n${largeBody}\n`,
        objectId: "obj-alpha",
      },
      {
        path: "Tasks/Beta.md",
        text: `---   \ntitle: "${"LongTitle".repeat(200)}"\nStatus: Done\n__proto__: safe-val\n---  \nBody\n`,
        objectId: "obj-beta",
      },
      { path: "Tasks/.hidden.md", text: "---\nStatus: Secret\n---\n" },
    ]);

    // Accepted live frontmatter cut overrides stale settled Status: Todo -> Done.
    // Seed a real current live-document row for obj-alpha so the batch live-head
    // prefilter identifies it and skips readAcceptedLiveDocument for settled records.
    const liveDoc = markdownToYDoc(
      `---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\nTitle: Alpha Record\nStatus: Todo\nProject: ${projectRecId}\n---\nBody\n`,
    );
    const checkpoint = Y.encodeStateAsUpdate(liveDoc);
    const updates: Uint8Array[] = [];
    liveDoc.on("update", (u: Uint8Array) => updates.push(u));
    patchFrontmatter(liveDoc, new Map<string, unknown>([["Status", "Done"]]));
    const claimId = "a".repeat(64);
    storage.db
      .prepare(
        `INSERT INTO sync_relay_live_documents (
          workspace_id, main_version_id, object_id, lineage_claim_id, replaces_lineage_claim_id,
          current_path, baseline_moment_relay_seq, baseline_projected_sha256, baseline_projected_byte_length,
          baseline_digest, baseline_bytes, lineage_state, admission_state, restore_fence_generation,
          registered_at_ms, retired_at_ms
        ) VALUES ('ws', 'main', 'obj-alpha', ?, NULL, 'Tasks/Alpha.md', 1, ?, 10, ?, ?, 'current', 'open', 0, 1, NULL)`,
      )
      .run(claimId, claimId, claimId, checkpoint);
    const liveSpy = vi.spyOn(storage, "readAcceptedLiveDocument").mockImplementation((wsId, path) =>
      wsId === "ws" && path === "Tasks/Alpha.md"
        ? ({
            kind: "cut",
            cut: {
              document: {
                workspaceId: "ws",
                mainVersionId: "main",
                objectId: "obj-alpha",
                lineageClaimId: claimId,
              },
              restoreFenceGeneration: 0,
              checkpoint: { cursor: null, digest: claimId, bytes: checkpoint },
              suffix: [{ cursor: 1, digest: "b".repeat(64), bytes: updates[0]! }],
            },
          } as never)
        : { kind: "none" },
    );

    const prepared = vi.spyOn(storage.db, "prepare");
    const listResp = await h(postOp("ws", "documentCollections", "ana", {}));
    const query = prepared.mock.calls.find(([sql]) =>
      sql.includes("path GLOB '*/collection.yaml'"),
    )![0];
    prepared.mockRestore();
    expect(storage.db.prepare("EXPLAIN QUERY PLAN " + query).all("ws", "", 101)).toContainEqual(
      expect.objectContaining({ detail: expect.stringContaining("idx_collection_manifests") }),
    );
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      ok: true;
      result: { ok: true; collections: Array<{ path: string; name: string }> };
    };
    PHONE_READS.documentCollections.parse(listBody.result);
    expect(listBody.result.collections.map((c) => c.path)).toEqual(["Projects", "Tasks"]);
    expect(listBody.result.collections[0]?.name.length).toBeLessThanOrEqual(256);
    expect(PHONE_READS.documentCollections.parse(listBody.result).collections[1]?.views).toEqual([
      {
        name: "By status",
        kind: "board",
        groupBy: "Status",
        dateField: null,
        sort: [{ field: "Status", direction: "desc" }],
      },
    ]);

    const recResp = await h(
      postOp("ws", "documentCollectionRecords", "ana", { collectionPath: "Tasks" }),
    );
    expect(recResp.status).toBe(200);
    // Batch live-head identification skips readAcceptedLiveDocument for settled records without a live lineage.
    expect(liveSpy).toHaveBeenCalledTimes(1);
    expect(liveSpy).toHaveBeenCalledWith("ws", "Tasks/Alpha.md");
    const recBody = (await recResp.json()) as {
      ok: true;
      result: {
        ok: true;
        records: Array<{ path: string; title: string; values: Record<string, unknown> }>;
        relationLabels: Record<string, string>;
      };
    };
    expect(recBody.result.records.map((r) => r.path)).toEqual(["Tasks/Alpha.md", "Tasks/Beta.md"]);
    expect(recBody.result.records[0]?.title).toBe("Alpha Record");
    expect(recBody.result.records[0]?.values).toEqual({
      Status: "Done",
      Project: projectRecId,
    });
    expect(recBody.result.records[1]?.values).toMatchObject({ Status: "Done" });
    expect(Object.hasOwn(recBody.result.records[1]!.values, "__proto__")).toBe(true);
    expect(recBody.result.records[1]?.values["__proto__"]).toBe("safe-val");
    expect(recBody.result.records[1]?.title.length).toBeLessThanOrEqual(256);
    expect(recBody.result.relationLabels).toEqual({ [projectRecId]: "Launch" });
    expect(recBody.result).toMatchObject({
      relationPaths: { [projectRecId]: "Projects/Launch.md" },
    });
    expect(recBody.result).not.toHaveProperty("truncated");

    const linksResp = await h(
      postOp("ws", "documentRecordLinks", "ana", {
        ids: [projectRecId, "rec_zzzzzzzzzzzzzzzzzzzzzzzzzz", "Acme"],
      }),
    );
    expect(linksResp.status).toBe(200);
    expect(
      PHONE_READS.documentRecordLinks.parse(
        ((await linksResp.json()) as { result: unknown }).result,
      ),
    ).toEqual({
      ok: true,
      links: { [projectRecId]: { path: "Projects/Launch.md", title: "Launch" } },
    });
    for (const ids of [[7], "rec_x", Array.from({ length: 101 }, () => projectRecId)])
      expect((await h(postOp("ws", "documentRecordLinks", "ana", { ids }))).status).toBe(400);
  });

  it("answers 50 records at first, and up to 200 at once when asked", async () => {
    const storage = (await testStorage()) as StorageContext;
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () => ({ endHold() {} }) as never,
    });
    await claimWorkspace(h, "ana", "many");
    const path = (n: number) => `Tasks/Task ${String(n).padStart(3, "0")}.md`;
    await seedTextFiles(h, "many", [
      { path: "Tasks/collection.yaml", text: "name: Tasks\nfields:\n  Status:\n    type: text\n" },
      ...Array.from({ length: 201 }, (_, n) => ({
        path: path(n),
        text: `---\nStatus: S${n}\n---\n`,
      })),
    ]);
    const read = async (args: object) => {
      const answer = await h(
        postOp("many", "documentCollectionRecords", "ana", { collectionPath: "Tasks", ...args }),
      );
      expect(answer.status).toBe(200);
      return (
        (await answer.json()) as { result: { records: { path: string }[]; nextPath: string } }
      ).result;
    };
    const first = await read({});
    expect([first.records.length, first.nextPath]).toEqual([50, path(49)]);
    const all = await read({ limit: 200 });
    expect(all.records.map((record) => record.path)).toEqual(
      Array.from({ length: 200 }, (_, n) => path(n)),
    );
    expect(all.nextPath).toBe(path(199));
    const last = await read({ limit: 200, afterPath: all.nextPath });
    expect([last.records.map((record) => record.path), last.nextPath]).toEqual([[path(200)], null]);
  });

  it("refuses invalid query arguments and allows deleteFile inside collection.yaml while blocking dataset.json", async () => {
    const storage = (await testStorage()) as StorageContext;
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () => ({ endHold() {} }) as never,
    });
    await claimWorkspace(h, "ana", "v");
    await seedTextFiles(h, "v", [
      {
        path: "Tasks/collection.yaml",
        text: "name: Tasks\nfields:\n  Tags:\n    type: multi-select\n    options: [A, B]\n",
      },
    ]);

    expect(
      (await h(postOp("v", "documentCollectionRecords", "ana", { collectionPath: "../escape" })))
        .status,
    ).toBe(400);
    expect(
      (
        await h(
          postOp("v", "documentCollectionRecords", "ana", { collectionPath: "Tasks", limit: 201 }),
        )
      ).status,
    ).toBe(400);
    // The engine's limit counts characters; an emoji is one character and two UTF-16 units.
    const searching = (search: string) =>
      h(postOp("v", "documentCollectionRecords", "ana", { collectionPath: "Tasks", search }));
    expect((await searching("😀".repeat(200))).status).toBe(200);
    const tooLong = await searching("😀".repeat(201));
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({
      error: "Search is 201 characters; the limit is 200 characters.",
    });
    expect(
      (
        await h(
          postOp("v", "editDocumentRecordFields", "ana", {
            path: "Tasks/Sketch.excalidraw",
            expectedObjectId: "obj-1",
            fields: { Name: "X" },
            requestId: "req-non-md",
          }),
        )
      ).status,
    ).toBe(400);

    const mockAdapter = (existing: ReadonlySet<string>) =>
      ({
        resolveFiles: async ({ targets }: { targets: Array<{ path: string }> }) => ({
          results: targets.map((t) =>
            existing.has(t.path) ? { status: "found", objectId: "obj" } : { status: "not-found" },
          ),
        }),
      }) as never;

    await expect(
      assertOutsideCollection(
        mockAdapter(new Set(["Tasks/collection.yaml"])),
        "v",
        "Tasks/One.md",
        true,
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertOutsideCollection(
        mockAdapter(new Set(["Tasks/collection.yaml"])),
        "v",
        "Tasks/One.md",
        false,
      ),
    ).rejects.toThrow();
    await expect(
      assertOutsideCollection(
        mockAdapter(new Set(["Tasks/dataset.json"])),
        "v",
        "Tasks/One.md",
        true,
      ),
    ).rejects.toThrow();
  });

  it("replays captureInboxItem against current path after rename and original path after delete without SQL error or revival", async () => {
    const storage = (await testStorage()) as StorageContext;
    vi.spyOn(storage, "mainLiveLineageExists").mockReturnValue(true);
    let writeCalls = 0;
    const replica = {
      workspace: "/tmp/unused",
      withRecordWork: async <T>(work: () => Promise<T>) => work(),
      sync: async () => undefined,
      client: {
        sendRequest: async (req: {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        }) => {
          if (req.method === "versions.ensureMain")
            return {
              type: "response",
              id: req.id,
              ok: true,
              result: {
                id: "main",
                workspaceId: "cap",
                kind: "main",
                name: "main",
                createdAtMs: 1,
              },
            };
          if (req.method === "files.resolve") {
            const targets = Array.isArray(req.params?.targets) ? req.params.targets : [];
            return {
              type: "response",
              id: req.id,
              ok: true,
              result: {
                versionId: "main",
                results: targets.map(() => ({ status: "absent" })),
              },
            };
          }
          writeCalls += 1;
          throw new Error(`unexpected write call: ${req.method}`);
        },
        close() {},
      },
    };
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () =>
        ({
          withServerCopy: async (
            _owner: string,
            _ws: string,
            _visitor: unknown,
            work: (r: typeof replica) => Promise<unknown>,
          ) => work(replica),
          hold() {},
          endHold() {},
        }) as never,
    });
    await claimWorkspace(h, "ana", "cap");
    const originalPath = "Incoming/2026-11-28-flight-receipts-abc123.md";
    const renamedPath = "Incoming/renamed.md";
    const text = "---\nTitle: Flight receipts\n---\n\nCheck boarding pass\n";
    await putBlob(h, "ana", "cap", text);
    await appendLog(h, "ana", "cap", [
      moment(originalPath, text, {
        objectId: "obj-cap-1",
        payload: { metadata: { origin: "user", correlationId: "phone-inbox-capture:req-cap-1" } },
      }),
    ]);

    const prepared = vi.spyOn(storage.db, "prepare");
    const replayLive = await h(
      postOp("cap", "captureInboxItem", "ana", {
        title: "Flight receipts",
        body: "Check boarding pass",
        requestId: "req-cap-1",
      }),
    );
    const query = prepared.mock.calls.find(([sql]) => sql.includes("$.metadata.correlationId"))![0];
    prepared.mockRestore();
    expect(
      storage.db.prepare("EXPLAIN QUERY PLAN " + query).all("cap", "phone-inbox-capture:req-cap-1"),
    ).toContainEqual(
      expect.objectContaining({ detail: expect.stringContaining("idx_capture_correlation") }),
    );
    expect(replayLive.status).toBe(200);
    expect((await replayLive.json()).result).toMatchObject({
      ok: true,
      path: originalPath,
      objectId: "obj-cap-1",
    });

    await appendLog(h, "ana", "cap", [
      moment(renamedPath, text, {
        objectId: "obj-cap-1",
        operation: "rename",
        beforePath: originalPath,
        beforeContent: text,
      }),
    ]);
    const replayRenamed = await h(
      postOp("cap", "captureInboxItem", "ana", {
        title: "Flight receipts",
        body: "Check boarding pass",
        requestId: "req-cap-1",
      }),
    );
    expect(replayRenamed.status).toBe(200);
    expect((await replayRenamed.json()).result).toMatchObject({
      ok: true,
      path: renamedPath,
      objectId: "obj-cap-1",
    });

    await appendLog(h, "ana", "cap", [
      moment(renamedPath, text, {
        objectId: "obj-cap-1",
        operation: "delete",
        beforePath: renamedPath,
        beforeContent: text,
        afterContent: null,
      }),
    ]);
    const replayDeleted = await h(
      postOp("cap", "captureInboxItem", "ana", {
        title: "Flight receipts",
        body: "Check boarding pass",
        requestId: "req-cap-1",
      }),
    );
    expect(replayDeleted.status).toBe(200);
    expect((await replayDeleted.json()).result).toMatchObject({
      ok: true,
      path: originalPath,
      objectId: "obj-cap-1",
    });
    expect(writeCalls).toBe(0);
  });

  it("takes only a JPEG within Incoming's limit, and a few photos at once", async () => {
    const storage = (await testStorage()) as StorageContext;
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    let started = 0;
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () =>
        ({
          withServerCopy: async () => {
            started += 1;
            await waiting;
            return { ok: true };
          },
          hold() {},
          endHold() {},
        }) as never,
    });
    await claimWorkspace(h, "ana", "cap");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    const send = (bytes: Uint8Array, requestId = "photo-1") =>
      h(
        postOp("cap", "captureInboxPhoto", "ana", {
          requestId,
          photo: { bytesBase64: Buffer.from(bytes).toString("base64") },
        }),
      );
    expect((await send(Buffer.from([137, 80, 78, 71]))).status).toBe(400);
    const large = await send(Buffer.concat([jpeg, Buffer.alloc(MAX_INBOX_IMAGE_BYTES)]));
    expect(large.status).toBe(413);
    expect(JSON.stringify(await large.json())).toContain("5 MiB");
    // The largest photo and the largest text a phone sends fit together.
    const full = Buffer.concat([jpeg, Buffer.alloc(MAX_INBOX_IMAGE_BYTES - jpeg.byteLength)]);
    const most = { requestId: "x".repeat(36), kind: "note", body: "" };
    const room = 256 * 1024 - JSON.stringify(most).length;
    const photo = { bytesBase64: full.toString("base64") };
    void h(
      postOp("cap", "captureInboxPhoto", "ana", { ...most, body: "w".repeat(room), photo }),
    ).then((answer) => expect(answer.status).toBe(200));
    await vi.waitFor(() => expect(started).toBe(1));

    const second = send(jpeg, "b");
    await vi.waitFor(() => expect(started).toBe(2));
    const third = await send(jpeg, "c");
    expect(third.status).toBe(503);
    // Text captures aren't held up by photos.
    const text = h(postOp("cap", "captureInboxItem", "ana", { body: "Words", requestId: "d" }));
    await vi.waitFor(() => expect(started).toBe(3));
    finish();
    expect((await Promise.all([second, text])).map((answer) => answer.status)).toEqual([200, 200]);
    expect((await send(jpeg, "c")).status).toBe(200);
  });

  it("asks a phone to try again when its request arrives too slowly", async () => {
    const storage = (await testStorage()) as StorageContext;
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () => ({ hold() {}, endHold() {} }) as never,
    });
    await claimWorkspace(h, "ana", "cap");
    const late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(late.signal);
    onTestFinished(() => timeout.mockRestore());
    const slow = h(
      new Request("http://relay.test/sync/cap/ops/captureInboxPhoto", {
        method: "POST",
        headers: { authorization: "Bearer session:ana:phone" },
        body: new ReadableStream({
          start: (body) => body.enqueue(new TextEncoder().encode('{"requestId":')),
        }),
        duplex: "half",
      } as RequestInit),
    );
    await vi.waitFor(() => expect(timeout).toHaveBeenCalled());
    late.abort();
    expect((await slow).status).toBe(503);
  });

  it("refuses a phone capture when a person's own folder is named Incoming", async () => {
    const storage = (await testStorage()) as StorageContext;
    const writes: string[] = [];
    const respond = (id: number, result: unknown) => ({ type: "response", id, ok: true, result });
    const replica = {
      workspace: "/tmp/unused",
      withRecordWork: async <T>(work: () => Promise<T>) => work(),
      sync: async () => undefined,
      client: {
        sendRequest: async (req: {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        }) => {
          if (req.method === "versions.ensureMain")
            return respond(req.id, {
              id: "main",
              workspaceId: "own",
              kind: "main",
              name: "main",
              createdAtMs: 1,
            });
          if (req.method === "files.resolve") {
            const targets = Array.isArray(req.params?.targets) ? req.params.targets : [];
            return respond(req.id, {
              versionId: "main",
              results: targets.map(() => ({ status: "absent" })),
            });
          }
          if (req.method === "versionedText.read") return respond(req.id, null);
          if (req.method === "versionedText.list")
            return respond(req.id, {
              files: [
                {
                  path: "Incoming/scan.txt",
                  objectId: "obj-scan",
                  contentKind: "text",
                  sha256: "0".repeat(64),
                  byteLength: 4,
                  binarySha256: null,
                  updatedAtMs: 1,
                  latestMomentId: "mom-scan",
                  metadataOrigin: "user",
                  hasYdocMarker: false,
                },
              ],
              nextAfterPath: null,
            });
          writes.push(req.method);
          throw new Error(`unexpected write call: ${req.method}`);
        },
        close() {},
      },
    };
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () =>
        ({
          withServerCopy: async (
            _owner: string,
            _ws: string,
            _visitor: unknown,
            work: (r: typeof replica) => Promise<unknown>,
          ) => work(replica),
          hold() {},
          endHold() {},
        }) as never,
    });
    await claimWorkspace(h, "ana", "own");
    const refused = await h(
      postOp("own", "captureInboxItem", "ana", { body: "Quick note", requestId: "req-own-1" }),
    );
    expect(refused.status).toBe(200);
    expect((await refused.json()).result).toEqual({
      ok: false,
      refusal: "folder-occupied",
      reason:
        "A folder named Incoming already exists and is not a Collection. Rename it, then try again.",
    });
    expect(writes).toEqual([]);
  });
});
