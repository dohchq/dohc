import { describe, expect, it } from "vitest";
import type { ServerClient } from "./client";
import { listDeletedFiles, readDeletedFiles } from "./deletedFiles";

const row = (path: string, more: object = {}) => ({
  path,
  objectId: `object-${path}`,
  deleteMomentId: `moment-${path}`,
  deletedAtMs: 1,
  ...more,
});
const answer = (files: unknown, nextBefore: unknown = null) => ({
  ok: true,
  result: { ok: true, files, nextBefore },
});

describe("deleted pages from the server", () => {
  it("keeps why a page can't be restored, and blocks one for a reason this build doesn't know", () => {
    expect(
      readDeletedFiles(
        answer([
          row("a.md"),
          row("b.md", { blocked: "path-exists" }),
          row("c.md", { blocked: "something-new" }),
        ]),
      )?.files.map((file) => file.blocked),
    ).toEqual([undefined, "path-exists", "restore-unavailable"]);
    expect(readDeletedFiles(answer([{ path: "a.md" }]))).toBeNull();
    expect(readDeletedFiles(answer([], "later"))).toBeNull();
  });

  it("reads past a part of the history with nothing to show", async () => {
    const pages = [answer([], 40), answer([], 20), answer([row("old.md")], 5)];
    const asked: unknown[] = [];
    const client = {
      send: async (
        _method: string,
        _path: string,
        read: typeof readDeletedFiles,
        body: unknown,
      ) => {
        asked.push(body);
        return read(pages.shift());
      },
    } as unknown as ServerClient;
    expect(await listDeletedFiles(client, "trip", null, new AbortController().signal)).toEqual({
      files: [row("old.md")],
      nextBefore: 5,
    });
    expect(asked).toEqual([{}, { before: 40 }, { before: 20 }]);
  });
});
