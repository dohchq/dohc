import { expect, it, vi } from "vitest";
import type { LargeFileSync } from "../ipc/bridgeContract";
import { largeFileNote, missingFileNote } from "../renderer/canvas/largeFileSyncWords";
import type { LargeFilesSent } from "./engineRelayClient";
import { readLargeFileSync } from "./largeFileSync";

const MB = 1024 * 1024;
const nothingSent: LargeFilesSent = {
  accepted: true,
  hasChanges: false,
  hasMore: false,
  refused: [],
};
const refused = (code: string): LargeFilesSent => ({
  ...nothingSent,
  refused: [{ versionId: "main", objectId: "film", sha256: "a".repeat(64), code }],
});
const file = { objectId: "film", versionId: "main", sha256: "a".repeat(64), byteLength: 48 * MB };
const upload = { ...file, storedBytes: 20 * MB };
const server =
  (answer: { accepted?: boolean; uploads?: unknown[]; sent?: string[]; pending?: string[] }) =>
  () =>
    Response.json({
      ok: true,
      accepted: true,
      pending: ["film"],
      uploads: [],
      sent: [],
      usage: { usedBytes: 1012 * MB, limitBytes: 1024 * MB },
      ...answer,
    });

async function read(answer: () => Response, lastSent?: LargeFilesSent) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const result = await readLargeFileSync({
    workspaceId: "home",
    files: {
      unsent: [{ path: "film.mov", ...file }],
      missing: [{ reference: "widget", objectId: "film", versionId: "main" }],
    },
    lastSent,
    relay: { baseUrl: "https://server.test/", token: "token", fetch },
  });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://server.test/sync/home/files?version=main&object=film",
  ]);
  expect(result.files.map(({ path }) => path)).toEqual(["film.mov"]);
  expect(result.missing.map(({ reference }) => reference)).toEqual(["widget"]);
  return [largeFileNote(result.files[0]!.sync), missingFileNote(result.missing[0]!.sync)];
}

const notHere = "This file hasn’t been sent from the computer that added it yet.";

it.each<{
  when: string;
  answer: () => Response;
  lastSent?: LargeFilesSent;
  here: string;
  there: string;
}>([
  { when: "nothing was sent yet", answer: server({}), here: "Waiting to sync", there: notHere },
  {
    when: "part of it was sent",
    answer: server({ uploads: [upload] }),
    lastSent: nothingSent,
    here: "Syncing… 41%",
    there: "This file is on its way. The other computer has sent 41%.",
  },
  {
    // An edit is on its way while the other computer still waits for the file.
    when: "the server has it",
    answer: server({ uploads: [upload], sent: ["film"] }),
    here: "Syncing… 41%",
    there: "This file is on its way to this computer.",
  },
  {
    when: "the server takes no large files",
    answer: () => Response.json({ ok: false, code: "not_found" }, { status: 404 }),
    lastSent: { accepted: false },
    here: "Only on this computer. This server doesn’t take files over 10 MB.",
    there:
      "This file isn’t on this computer. This server doesn’t take files over 10 MB, so they stay on the computer they were added on.",
  },
  {
    when: "the server has no room for it",
    answer: server({}),
    lastSent: refused("QUOTA_EXCEEDED"),
    here: "Not enough storage to sync this 48 MB file. 1012 MB of 1 GB used.",
    there: notHere,
  },
  {
    when: "the server had no room and is out of reach now",
    answer: () => new Response(null, { status: 503 }),
    lastSent: refused("QUOTA_EXCEEDED"),
    here: "Can’t check sync right now.",
    there: "This file isn’t on this computer. Try again to check whether it’s on its way.",
  },
  {
    when: "the server refused it for another reason",
    answer: server({}),
    lastSent: refused("INVALID_PARAMS"),
    here: "Not synced. The server didn’t take this file. dohc will try again.",
    there: notHere,
  },
])("says on both computers where a large file is when $when", async (at) => {
  expect(await read(at.answer, at.lastSent)).toEqual([at.here, at.there]);
});

it("keeps old content readable when the relay stops accepting uploads", async () => {
  expect(await read(server({ accepted: false, sent: ["film"] }))).toEqual([
    "Only on this computer. This server doesn’t take files over 10 MB.",
    "This file is on its way to this computer.",
  ]);
});

it("doesn’t call a missing item an unsent file without a matching reference", async () => {
  const [, there] = await read(server({ pending: [] }));
  expect(there).toBe(
    "This file isn’t on this computer. Try again to check whether it’s on its way.",
  );
});

it.each([{ versionId: "draft" }, { sha256: "b".repeat(64) }])(
  "ignores a refusal for different bytes or a different version %o",
  async (earlier) => {
    const last = { ...nothingSent, refused: [{ ...file, ...earlier, code: "QUOTA_EXCEEDED" }] };
    expect((await read(server({ uploads: [upload] }), last))[0]).toBe("Syncing… 41%");
  },
);

it("shows the copy a draft needs first, then forgets its refusal once that copy is sent", async () => {
  const requiredCopy = { versionId: "draft", sha256: "b".repeat(64), byteLength: 60 * MB };
  const original = { ...file, ...requiredCopy };
  const current = { ...file, versionId: "draft", path: "film.mov", byteLength: 12 * MB };
  const check = async (blocked: boolean, hasRoom: boolean) => {
    const result = await readLargeFileSync({
      workspaceId: "home",
      files: { unsent: [blocked ? { ...current, requiredCopy } : current], missing: [] },
      lastSent: {
        ...nothingSent,
        refused: [
          ...(blocked ? [{ ...current, code: "INVALID_PARAMS" }] : []),
          { ...original, versionId: "main", code: "INVALID_PARAMS" },
          ...(!hasRoom ? [{ ...original, code: "QUOTA_EXCEEDED" }] : []),
        ],
      },
      relay: {
        baseUrl: "https://server.test/",
        token: "token",
        fetch: async () => server({ uploads: [{ ...original, storedBytes: 15 * MB }] })(),
      },
    });
    return largeFileNote(result.files[0]!.sync);
  };
  expect(await check(true, false)).toBe(
    "Not enough storage for the 60 MB copy this draft started with. 1012 MB of 1 GB used.",
  );
  expect(await check(true, true)).toBe("Syncing the copy this draft started with… 25%");
  expect(await check(false, false)).toBe("Waiting to sync");
});

it("shows why a smaller replacement waits, including a copy needed by another version", async () => {
  const smaller = { ...file, path: "film.mov", byteLength: 2 * MB };
  const other = { ...file, versionId: "draft", sha256: "b".repeat(64) };
  const check = async (blocked: boolean, accepted: boolean, code?: string) => {
    const copy = blocked ? other : smaller;
    const refused = code ? [{ ...copy, code }] : [];
    const result = await readLargeFileSync({
      workspaceId: "home",
      files: { unsent: [blocked ? { ...smaller, requiredCopy: other } : smaller], missing: [] },
      lastSent: accepted ? { ...nothingSent, refused } : { accepted: false, refused },
      relay: {
        baseUrl: "https://server.test/",
        token: "token",
        fetch: async (url) => {
          expect(new URL(String(url)).searchParams.get("version")).toBe(copy.versionId);
          return server({ accepted, uploads: [{ ...other, storedBytes: 12 * MB }] })();
        },
      },
    });
    return largeFileNote(result.files[0]!.sync);
  };
  expect(await check(true, false)).toContain("another version");
  expect(await check(true, true, "QUOTA_EXCEEDED")).toBe(
    "Not enough storage for a 48 MB copy in another version. 1012 MB of 1 GB used.",
  );
  expect(await check(true, true)).toBe("Syncing a copy in another version… 25%");
  expect(await check(true, true, "INVALID_PARAMS")).toContain("copy in another version");
  for (const accepted of [true, false]) {
    expect(await check(false, accepted, "QUOTA_EXCEEDED")).toBe(
      "Not enough storage to sync this 2 MB file. 1012 MB of 1 GB used.",
    );
    expect(await check(false, accepted)).toBe("Waiting to sync");
  }
});

it("ignores partial uploads from other versions and earlier edits", async () => {
  expect(await read(server({ uploads: [{ ...upload, versionId: "draft" }] }))).toEqual([
    "Waiting to sync",
    notHere,
  ]);
  for (const previous of [
    { sha256: "b".repeat(64) },
    { byteLength: 1 },
    { storedBytes: file.byteLength + 1 },
  ]) {
    expect((await read(server({ uploads: [{ ...upload, ...previous }] })))[0]).toBe(
      "Waiting to sync",
    );
  }
});

it("keeps sign-in failures distinct from an unavailable relay", async () => {
  const { RelayUnauthorizedError } = await import("@dohc/workspace-contracts/relay");
  await expect(read(() => new Response(null, { status: 401 }))).rejects.toBeInstanceOf(
    RelayUnauthorizedError,
  );
});

it("asks about every visible file, in batches confined to one version", async () => {
  const missing = Array.from({ length: 51 }, (_, i) => ({
    objectId: "file" + i,
    versionId: "main",
    reference: "widget" + i,
  }));
  missing.push({ ...missing[0]!, versionId: "draft", reference: "draft" });
  const calls: URLSearchParams[] = [];
  const fetch = vi.fn(async (url: string | URL | Request) => {
    const query = new URL(String(url)).searchParams;
    calls.push(query);
    if (query.get("version") === "draft") return new Response(null, { status: 503 });
    return server({ sent: query.getAll("object") })();
  });
  const result = await readLargeFileSync({
    workspaceId: "home",
    files: { unsent: [], missing },
    lastSent: nothingSent,
    relay: { baseUrl: "https://server.test", token: "token", fetch },
  });
  expect(calls.map((q) => [q.get("version"), q.getAll("object").length])).toEqual([
    ["main", 50],
    ["main", 1],
    ["draft", 1],
  ]);
  expect(result.missing[50]?.sync.state).toBe("sent");
  expect(result.missing[51]?.sync.state).toBe("unknown");
});

it("drops the old account’s answer and stops requesting further batches", async () => {
  let active = true;
  const fetch = vi.fn(async () => {
    active = false;
    return server({ sent: ["film"] })();
  });
  const result = await readLargeFileSync({
    workspaceId: "home",
    files: {
      unsent: [],
      missing: ["main", "draft"].map((versionId) => ({
        objectId: "film",
        reference: versionId,
        versionId,
      })),
    },
    isCurrent: () => active,
    lastSent: nothingSent,
    relay: { baseUrl: "https://server.test", token: "token", fetch },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.missing.map((row) => row.sync.state)).toEqual(["unknown", "unknown"]);
});

it("asks the server nothing when every file is everywhere", async () => {
  const fetch = vi.fn();
  const none: { files: { sync: LargeFileSync }[]; missing: { sync: LargeFileSync }[] } =
    await readLargeFileSync({
      workspaceId: "home",
      files: { unsent: [], missing: [] },
      lastSent: nothingSent,
      relay: { baseUrl: "https://server.test", token: "token", fetch },
    });
  expect(none).toEqual({ files: [], missing: [] });
  expect(fetch).not.toHaveBeenCalled();
});
