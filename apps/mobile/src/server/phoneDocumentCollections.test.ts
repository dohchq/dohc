import { describe, expect, it } from "vitest";
import { createServerClient } from "./client";
import {
  coerceDocumentFieldValue,
  documentCollectionWrites,
  readDocumentRecordLinks,
  readDocumentCollectionRecords,
  readDocumentCollections,
  validateCollectionFolderName,
} from "./phoneDocumentCollections";
import { testServer } from "./testServer";

const ops = (result: unknown, cursor = "0.1.1") => ({
  status: 200,
  body: { ok: true, result, cursor },
});
const clientOf = (server: ReturnType<typeof testServer>) =>
  createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: new AbortController().signal,
  });

describe("phoneDocumentCollections client & validation", () => {
  it("refuses to silently clear unlisted choices when saving a property", () => {
    const field = { name: "Tags", type: "multi-select" as const, options: ["A", "B"] };
    expect(coerceDocumentFieldValue(field, ["Archived", "A", "B"]).ok).toBe(false);
    expect(coerceDocumentFieldValue({ ...field, type: "select" }, ["Archived"]).ok).toBe(false);
    expect(coerceDocumentFieldValue(field, ["A", "B"])).toEqual({ ok: true, value: ["A", "B"] });
  });

  it("follows SQLite's path order across supplementary characters", async () => {
    const server = testServer();
    const paths = ["Ａ/collection.yaml", "🏝/collection.yaml", null];
    server.on("POST", "/sync/ws-1/ops/documentCollections", () =>
      ops({ ok: true, collections: [], nextPath: paths.shift() }),
    );
    await readDocumentCollections(clientOf(server), "ws-1", new AbortController().signal);
    expect(paths).toEqual([]);
  });

  it("keeps the refusal when the explanation includes a long path", async () => {
    const server = testServer();
    const path = "long/".repeat(105) + "page.md";
    const refusal = { ok: false, refusal: "edit-refused", reason: "Could not edit " + path };
    server.on("POST", "/sync/ws-1/ops/editDocumentRecordFields", () => ops(refusal));
    const writes = documentCollectionWrites(clientOf(server), "ws-1");
    await expect(
      writes.editRecordFields({ path, expectedObjectId: "a", fields: {}, requestId: "b" }),
    ).resolves.toEqual(refusal);
  });

  it("looks up relations past the first hundred in bounded requests", async () => {
    const server = testServer();
    const batches: number[] = [];
    const ids = Array.from({ length: 201 }, (_, i) => String(i));
    server.on("POST", "/sync/ws-1/ops/documentRecordLinks", (req) => {
      const batch = (req.body as { ids: string[] }).ids;
      batches.push(batch.length);
      return ops({
        ok: true,
        links: Object.fromEntries(batch.map((id) => [id, { path: id + ".md", title: id }])),
      });
    });
    const links = await readDocumentRecordLinks(
      clientOf(server),
      "ws-1",
      ids,
      new AbortController().signal,
    );
    expect(Object.keys(links)).toEqual(ids);
    expect(batches).toEqual([100, 100, 1]);
  });

  it("reads paginated documentCollections and documentCollectionRecords pages", async () => {
    const server = testServer();
    server.on("POST", "/sync/ws-1/ops/documentCollections", (req) => {
      const body = (req.body ?? {}) as { afterPath?: string };
      return body.afterPath
        ? ops(
            {
              ok: true,
              collections: [
                {
                  path: "Trips",
                  name: "Trips",
                  description: null,
                  status: "valid",
                  fields: [{ name: "Name", type: "text" }],
                },
              ],
              nextPath: null,
            },
            "0.2.1",
          )
        : ops(
            {
              ok: true,
              collections: [
                {
                  path: "Tasks",
                  name: "Tasks",
                  description: null,
                  status: "valid",
                  fields: [
                    { name: "Name", type: "text" },
                    { name: "Status", type: "select", options: ["Todo", "Done"] },
                    { name: "Project", type: "relation", collection: "Projects", many: false },
                  ],
                  views: [
                    { name: "Board", kind: "board", groupBy: "Status", dateField: null, sort: [] },
                    {
                      name: "Timeline",
                      kind: "timeline",
                      groupBy: null,
                      dateField: null,
                      sort: [],
                    },
                  ],
                },
              ],
              nextPath: "Tasks/collection.yaml",
            },
            "0.1.1",
          );
    });
    server.on(
      "POST",
      "/sync/ws-1/ops/documentCollectionRecords",
      ops({
        ok: true,
        collection: {
          path: "Tasks",
          name: "Tasks",
          description: null,
          status: "valid",
          fields: [{ name: "Name", type: "text" }],
        },
        records: [
          {
            path: "Tasks/Alpha.md",
            objectId: "obj-1",
            recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            title: "Alpha",
            values: { Name: "Alpha" },
          },
        ],
        relationLabels: { rec_bbbbbbbbbbbbbbbbbbbbbbbbbb: "Beta" },
        nextPath: "Tasks/Alpha.md",
      }),
    );
    const client = clientOf(server);
    const list = await readDocumentCollections(client, "ws-1", new AbortController().signal);
    expect(list.cursor).toBe("0.1.1");
    expect(list.value.map((c) => c.path)).toEqual(["Tasks", "Trips"]);
    expect(list.value[0]?.fields[2]).toEqual({
      name: "Project",
      type: "relation",
      collection: "Projects",
      many: false,
    });
    // A newer server's view kind reads as null beside the views this phone knows; an older server sends no views.
    expect(list.value[0]?.views).toEqual([
      { name: "Board", kind: "board", groupBy: "Status", dateField: null, sort: [] },
      null,
    ]);
    expect(list.value[1]?.views).toBeUndefined();
    const page = await readDocumentCollectionRecords(
      client,
      "ws-1",
      { collectionPath: "Tasks", search: "alp" },
      new AbortController().signal,
    );
    expect(page.value).toMatchObject({
      kind: "ready",
      records: [{ path: "Tasks/Alpha.md", title: "Alpha" }],
      relationLabels: { rec_bbbbbbbbbbbbbbbbbbbbbbbbbb: "Beta" },
      relationPaths: {},
      nextPath: "Tasks/Alpha.md",
      truncated: false,
    });
  });

  it("validates collection folder names and field values against contract rules", () => {
    expect(validateCollectionFolderName("  Trip Tasks  ")).toEqual({
      ok: true,
      folder: "Trip Tasks",
    });
    expect(validateCollectionFolderName("")).toMatchObject({ ok: false });
    expect(validateCollectionFolderName(".hidden")).toMatchObject({ ok: false });
    expect(validateCollectionFolderName("a/b")).toMatchObject({ ok: false });
    expect(validateCollectionFolderName("CON")).toMatchObject({ ok: false });

    expect(coerceDocumentFieldValue({ name: "Count", type: "number" }, "42")).toEqual({
      ok: true,
      value: 42,
    });
    expect(coerceDocumentFieldValue({ name: "Count", type: "number" }, "abc")).toMatchObject({
      ok: false,
    });
    expect(coerceDocumentFieldValue({ name: "Link", type: "url" }, "https://dohc.app")).toEqual({
      ok: true,
      value: "https://dohc.app",
    });
    expect(coerceDocumentFieldValue({ name: "Link", type: "url" }, "not a url")).toMatchObject({
      ok: false,
    });
    expect(coerceDocumentFieldValue({ name: "Owner", type: "person" }, "  Ada  ")).toEqual({
      ok: true,
      value: "Ada",
    });
    expect(coerceDocumentFieldValue({ name: "Done", type: "checkbox" }, true)).toEqual({
      ok: true,
      value: true,
    });
    expect(
      coerceDocumentFieldValue({ name: "Status", type: "select", options: ["Open", "Done"] }, [
        "Done",
      ]),
    ).toEqual({ ok: true, value: "Done" });
    expect(coerceDocumentFieldValue({ name: "Action", type: "button" }, "run")).toMatchObject({
      ok: false,
    });
  });
});
