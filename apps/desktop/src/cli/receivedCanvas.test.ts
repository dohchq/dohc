import { DatasetResult } from "@dohc/cli/dataset";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createTestScratch } from "../workspaces/testTemp";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { relayApiFetch } from "../workspaces/sharedChannels";
import { fetchShareViewInfo } from "../workspaces/shareViewInfo";
import { receivedRevision } from "./canvas";
import { readReceivedCanvas } from "./receivedCanvas";

it.each(["view", "edit"] as const)("rechecks the received canvas grant at %s", async (access) => {
  const rootPath = await createTestScratch("dohc-received-");
  const id = randomUUID();
  const folder = "canvas-" + id;
  const pin = {
    receivedSource: "share-source:v1:" + "b".repeat(64),
    grantId: "grant",
    generation: 2,
  };
  const selector = { paths: [folder], versionId: null, access };
  const info = {
    shareId: "share",
    receivedIdentity: pin,
    selector,
    granterUserId: "owner",
    granterEmail: null,
    genericChatWritable: false,
  };
  const page = folder + "/Plan.md";
  const paths = [page, "Private.md", folder + "/Missing.md", folder + "/.env"];
  const references = paths.map((_path, i) => String.fromCharCode(65 + i).repeat(43));
  const bounds = { x: 0, y: 0, width: 540, height: 560 };
  // The owner's saved search and filters stay with the owner.
  const view = {
    kind: "table",
    search: "supplier owes",
    filters: [{ fieldId: randomUUID(), value: "overdue" }],
  };
  const cards = ["room", ...references].map((reference, z) => ({
    id: randomUUID(),
    reference,
    bounds,
    z,
    ...(reference === "room" ? {} : { view }),
  }));
  await mkdir(join(rootPath, folder));
  await writeFile(
    join(rootPath, folder, "canvas.dohc.json"),
    JSON.stringify({
      id,
      title: "Market",
      channelName: "Market",
      version: 1,
      roomId: "private",
      cards,
    }),
  );
  for (const path of [page, "Private.md", folder + "/.env"])
    await writeFile(join(rootPath, path), "text");
  const session = {
    shareId: info.shareId,
    rootPath,
    scope: { workspace: {}, pin, selector, assertCurrent: vi.fn() },
    fetchInfo: vi.fn(async () => info),
    describe: async (refs: string[]) => ({
      links: refs.map((reference) => {
        const path = paths[references.indexOf(reference)]!;
        return {
          reference,
          kind: "file" as const,
          label: path,
          open: { to: "file" as const, path },
        };
      }),
    }),
    describeList: vi.fn(),
  };
  const result = await readReceivedCanvas(session, [...references, "X".repeat(43)]);
  expect(result.grant).toEqual({ grantId: pin.grantId, generation: pin.generation, access });
  expect(result.canvas.references).toEqual([references[0]]);
  expect(result.canvas).toEqual({
    title: "Market",
    folder,
    references: [references[0]],
    widgets: [
      {
        id: cards[1]!.id,
        bounds,
        reference: references[0],
        ...(access === "edit" ? { revision: receivedRevision(bounds) } : {}),
      },
    ],
  });
  expect(result.links.map((link) => link.open)).toEqual([
    { to: "file", path: page },
    null,
    null,
    null,
    null,
  ]);
  const datasetId = randomUUID();
  const ids = references.map(() => ({ tableId: randomUUID(), fieldId: randomUUID() }));
  const relation = { datasetId, ...ids[1]!, many: false };
  const tables = ids.map(({ tableId, fieldId }, i) => ({
    tableId,
    name: "Table " + i,
    fields: [
      i === 0
        ? {
            fieldId,
            name: "Related",
            type: "relation",
            required: false,
            unique: false,
            relation,
          }
        : { fieldId, name: "ID", type: "text", required: true, unique: true },
    ],
  }));
  const list = {
    datasetId,
    name: "Stock",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tables,
    operations: ids.flatMap(({ tableId, fieldId }, i) =>
      ["read", "edit"].map((kind) => ({
        tableId,
        kind,
        name: kind + i,
        label: kind,
        access: "helper",
        operationId: randomUUID(),
        readOnly: kind === "read",
        fieldIds: [fieldId],
      })),
    ),
  };
  const lists = {
    ...session,
    describe: async (refs: string[]) => ({
      links: refs.map((reference) => ({
        reference,
        kind: "collection" as const,
        label: "Stock",
        open: {
          to: "data" as const,
          datasetId,
          tableId: tables[references.indexOf(reference)]!.tableId,
        },
      })),
    }),
  };
  session.describeList.mockResolvedValue(list);
  // Even with Edit and a readable list, a record widget isn't a list grant or a move target.
  const records = await readReceivedCanvas({
    ...session,
    describe: async (refs) => ({
      links: refs.map((reference, i) => ({
        reference,
        kind: "data",
        label: "Stock",
        open: {
          to: "data",
          datasetId,
          tableId: tables[0]!.tableId,
          recordId: i === 0 ? 0 : "1",
          ...(i === 0 && { datasetPath: "Stock/dataset.json" }),
        },
      })),
    }),
  });
  expect(records.canvas.widgets).toEqual([]);
  expect(records.canvas.references).toEqual([]);
  expect(records.links.every((link) => link.open === null)).toBe(true);
  expect(records.lists.size).toBe(0);
  expect(session.describeList).not.toHaveBeenCalled();
  const selected = await readReceivedCanvas(lists, references.slice(0, 2));
  expect(selected.canvas.widgets).toEqual(
    [1, 2].map((i) => ({
      id: cards[i]!.id,
      bounds,
      reference: references[i - 1],
      ...(access === "edit" ? { revision: receivedRevision(bounds) } : {}),
    })),
  );
  expect(session.describeList).toHaveBeenCalledTimes(1);
  expect(selected.lists.get(datasetId)).toEqual({
    ...list,
    tables: tables.slice(0, 2),
    operations: list.operations.slice(0, 4).filter((op) => op.readOnly || access === "edit"),
  });
  for (const count of [1, 2]) {
    const { lists: visible } = await readReceivedCanvas(lists, references.slice(0, count));
    const dataset = { ...visible.get(datasetId), datasetPath: null };
    DatasetResult.parse({ kind: "description", dataset });
    const field = dataset.tables![0]!.fields[0]!;
    if (count === 1) expect(field).not.toHaveProperty("relation");
    else expect(field).toMatchObject({ relation });
  }
  for (const rejected of [
    { ...list, archived: true },
    { ...list, operations: list.operations.filter((op) => !op.readOnly) },
    { ...list, operations: list.operations.slice(2) },
    null,
  ]) {
    session.describeList.mockResolvedValueOnce(rejected);
    expect((await readReceivedCanvas(lists, references.slice(0, 1))).lists.size).toBe(0);
  }
  session.fetchInfo
    .mockResolvedValueOnce(info)
    .mockResolvedValueOnce({ ...info, receivedIdentity: { ...pin, generation: 3 } });
  await expect(readReceivedCanvas(session)).rejects.toThrow(/check your access/);
  session.scope.assertCurrent.mockImplementation(() => {
    throw new Error("Signed out");
  });
  await expect(readReceivedCanvas(session)).rejects.toThrow(/Signed out/);
});

describe("a received canvas the server didn't confirm", () => {
  const pin = {
    receivedSource: "share-source:v1:" + "b".repeat(64),
    grantId: "grant",
    generation: 2,
  };
  const bounds = { x: 0, y: 0, width: 540, height: 560 };

  async function withCanvas(
    work: (received: {
      session: Parameters<typeof readReceivedCanvas>[0];
      info: Awaited<ReturnType<typeof fetchShareViewInfo>>;
      lists: [string, string];
    }) => Promise<void>,
  ) {
    const rootPath = await createTestScratch("dohc-received-");
    const id = randomUUID();
    const folder = "canvas-" + id;
    const references = ["A".repeat(43), "B".repeat(43)];
    const lists: [string, string] = [randomUUID(), randomUUID()];
    const tableId = randomUUID();
    const fieldId = randomUUID();
    await mkdir(join(rootPath, folder));
    await writeFile(
      join(rootPath, folder, "canvas.dohc.json"),
      JSON.stringify({
        id,
        title: "Market",
        channelName: "Market",
        version: 1,
        roomId: "private",
        cards: references.map((reference, z) => ({ id: randomUUID(), reference, bounds, z })),
      }),
    );
    const selector = { paths: [folder], versionId: null, access: "view" as const };
    const info = {
      shareId: "share",
      receivedIdentity: pin,
      selector,
      granterUserId: "owner",
      granterEmail: null,
      genericChatWritable: false,
    };
    await work({
      info,
      lists,
      session: {
        shareId: "share",
        rootPath,
        scope: { workspace: {}, pin, selector, assertCurrent: vi.fn() },
        fetchInfo: async () => info,
        describe: async (refs) => ({
          links: refs.map((reference) => ({
            reference,
            kind: "collection" as const,
            label: "Stock",
            open: {
              to: "data" as const,
              datasetId: lists[references.indexOf(reference)]!,
              tableId,
            },
          })),
        }),
        describeList: async (datasetId) => ({
          datasetId,
          name: "Stock",
          revision: 1,
          revisionSha256: "a".repeat(64),
          tables: [
            {
              tableId,
              name: "Stock",
              fields: [{ fieldId, name: "ID", type: "text", required: true, unique: true }],
            },
          ],
          operations: [
            {
              tableId,
              kind: "read",
              name: "read",
              label: "read",
              access: "helper",
              operationId: randomUUID(),
              readOnly: true,
              fieldIds: [fieldId],
            },
          ],
        }),
      },
    });
  }

  const answers = (fetchAnswer: () => Promise<Response>) => (shareId: string) =>
    fetchShareViewInfo({
      relay: { baseUrl: "https://relay.test", token: "token", fetch: relayApiFetch(fetchAnswer) },
      shareId,
    });

  it.each([
    ["offline", () => Promise.reject(new TypeError("fetch failed")), /Check your connection/],
    ["ended", async () => new Response("{}", { status: 404 }), /check your access/],
  ])("returns nothing and names the cause when the server is %s", (_name, answer, words) =>
    withCanvas(async ({ session, info }) => {
      const failing = answers(answer);
      await expect(readReceivedCanvas({ ...session, fetchInfo: failing })).rejects.toThrow(words);
      // The check after the read refuses the same way.
      const fetchInfo = vi.fn(failing).mockResolvedValueOnce(info);
      await expect(readReceivedCanvas({ ...session, fetchInfo })).rejects.toThrow(words);
      expect(fetchInfo).toHaveBeenCalledTimes(2);
    }),
  );

  it("says a list didn't load when the network fails", () =>
    withCanvas(async ({ session, lists }) => {
      const describeList = vi.fn(async (id: string) => {
        if (id === lists[1]) throw new TypeError("fetch failed");
        return await session.describeList(id);
      });
      const read = readReceivedCanvas({ ...session, describeList });
      await expect(read).rejects.toThrow(/could not load a list on this canvas/);
      await expect(read).rejects.toThrow(/Check your connection/);
      // Work on one list doesn't wait for another.
      const one = await readReceivedCanvas({ ...session, describeList }, undefined, lists[0]);
      expect([...one.lists.keys()]).toEqual([lists[0]]);
    }));

  it("leaves out a list the server refuses", () =>
    withCanvas(async ({ session, lists }) => {
      const describeList = async (id: string) => {
        if (id === lists[1]) throw Object.assign(new Error("no"), { status: 403 });
        return await session.describeList(id);
      };
      const result = await readReceivedCanvas({ ...session, describeList });
      expect([...result.lists.keys()]).toEqual([lists[0]]);
      expect(result.canvas.widgets).toHaveLength(1);
    }));
});
